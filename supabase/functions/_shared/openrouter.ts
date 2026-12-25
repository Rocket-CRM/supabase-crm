import type { SupabaseClient } from 'https://esm.sh/@supabase/supabase-js@2.38.4';
import {
  executeWithOpenRouterKeys,
  getPreferredOpenRouterApiKey,
  redactOpenRouterSecrets,
  resolveOpenRouterKeys,
  type OpenRouterKeyRecord,
} from './openrouter-keys.ts';

export const OPENROUTER_API_BASE = 'https://openrouter.ai/api/v1';
const OPENROUTER_CHAT_URL = `${OPENROUTER_API_BASE}/chat/completions`;
const VISION_TIMEOUT_MS = 45_000;
const DEFAULT_MAX_TOKENS = 4096;
/** Reasoning models bill thinking into the output budget; high effort needs headroom for JSON after reasoning. */
const MAX_TOKENS_BY_THINKING: Record<OpenRouterThinkingLevel, number> = {
  none: DEFAULT_MAX_TOKENS,
  minimal: DEFAULT_MAX_TOKENS,
  low: DEFAULT_MAX_TOKENS,
  medium: 8192,
  high: 16_384,
};

function defaultMaxTokens(thinkingLevel: OpenRouterThinkingLevel | undefined): number {
  if (!thinkingLevel) return DEFAULT_MAX_TOKENS;
  return MAX_TOKENS_BY_THINKING[thinkingLevel] ?? DEFAULT_MAX_TOKENS;
}

export type OpenRouterThinkingLevel = 'none' | 'minimal' | 'low' | 'medium' | 'high';

export type OpenRouterChatOptions = {
  model: string;
  messages: Array<{
    role: 'system' | 'user' | 'assistant';
    content: string | Array<Record<string, unknown>>;
  }>;
  max_tokens?: number;
  temperature?: number;
  thinking_level?: OpenRouterThinkingLevel;
  json?: boolean;
  session_id?: string;
  /** Optional OpenRouter provider routing preferences (e.g. { sort: 'latency' }, { ignore: [...] }). */
  provider?: Record<string, unknown>;
  /** When set, the primary gets one attempt capped at primary_timeout_ms; on error, 429 or timeout
   *  the call goes straight to this model instead of the 429 backoff ladder. */
  fallback_model?: string;
  primary_timeout_ms?: number;
};

export type OpenRouterChatResult = {
  text: string;
  model: string;
  upstream_provider?: string | null;
  duration_ms: number;
  fallback_used?: boolean;
  usage: {
    prompt_tokens?: number;
    completion_tokens?: number;
    total_tokens?: number;
    cost?: number;
    prompt_tokens_details?: {
      cached_tokens?: number;
      cache_write_tokens?: number;
    };
    completion_tokens_details?: {
      reasoning_tokens?: number;
    };
  };
  raw: unknown;
};

export async function getOpenRouterApiKey(supabase: SupabaseClient): Promise<string> {
  return await getPreferredOpenRouterApiKey(supabase);
}

function coerceThinkingLevel(model: string, level: OpenRouterThinkingLevel): OpenRouterThinkingLevel {
  if (/gemini-3\.[7-9]/i.test(model) && (level === 'minimal' || level === 'none')) return 'low';
  return level;
}

function reasoningPayload(model: string, level: OpenRouterThinkingLevel | undefined): Record<string, unknown> | null {
  const requested = level ?? (/gemini-3\.[7-9]/i.test(model) ? 'low' : undefined);
  if (!requested) return null;
  const effort = coerceThinkingLevel(model, requested);
  if (effort === 'none') return { enabled: false };
  if (effort === 'minimal') return null;
  return { effort };
}

function log(msg: string) {
  console.log(`[${new Date().toISOString()}] ${msg}`);
}

async function postChat(
  apiKey: string,
  body: Record<string, unknown>,
  timeoutMs = VISION_TIMEOUT_MS,
): Promise<{ ok: boolean; status: number; json: any; text: string }> {
  const controller = new AbortController();
  const timeoutId = setTimeout(() => controller.abort(), timeoutMs);
  let response: Response;
  try {
    response = await fetch(OPENROUTER_CHAT_URL, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${apiKey}`,
        'HTTP-Referer': 'https://futurepark-upload-receipt.onrender.com',
        'X-Title': 'FuturePark OCR eval',
      },
      body: JSON.stringify(body),
      signal: controller.signal,
    });
  } catch (fetchErr: any) {
    clearTimeout(timeoutId);
    if (fetchErr?.name === 'AbortError') {
      throw new Error(`OpenRouter timeout after ${timeoutMs / 1000}s`);
    }
    throw fetchErr;
  }
  clearTimeout(timeoutId);
  const text = await response.text();
  let json: any = null;
  try {
    json = JSON.parse(text);
  } catch {
    json = null;
  }
  return { ok: response.ok, status: response.status, json, text };
}

async function postChatWithRetries(
  apiKey: string,
  body: Record<string, unknown>,
  maxAttempts: number,
  timeoutMs = VISION_TIMEOUT_MS,
): Promise<Awaited<ReturnType<typeof postChat>>> {
  let posted = await postChat(apiKey, body, timeoutMs);
  if (
    !posted.ok &&
    posted.status === 400 &&
    body.reasoning &&
    /reason|thinking|effort|minimal|disabled/i.test(posted.text)
  ) {
    delete body.reasoning;
    posted = await postChat(apiKey, body, timeoutMs);
  }
  for (let attempt = 1; attempt < maxAttempts; attempt++) {
    if (posted.ok || posted.status !== 429) break;
    const delayMs = Math.min(15_000, 2_000 * 2 ** (attempt - 1));
    log(`OpenRouter 429 on ${body.model} — retry ${attempt}/${maxAttempts - 1} in ${delayMs}ms`);
    await new Promise((resolve) => setTimeout(resolve, delayMs));
    posted = await postChat(apiKey, body, timeoutMs);
  }
  return posted;
}

async function postChatForKey(
  apiKey: string,
  options: OpenRouterChatOptions,
  body: Record<string, unknown>,
): Promise<{ posted: Awaited<ReturnType<typeof postChat>>; fallbackUsed: boolean }> {
  const fallback = options.fallback_model && options.fallback_model !== options.model
    ? options.fallback_model
    : null;
  let posted: Awaited<ReturnType<typeof postChat>>;
  let fallbackUsed = false;
  if (!fallback) {
    posted = await postChatWithRetries(apiKey, body, 5, options.primary_timeout_ms ?? VISION_TIMEOUT_MS);
  } else {
    const startedAt = Date.now();
    let failure: string | null = null;
    try {
      posted = await postChatWithRetries(
        apiKey,
        { ...body },
        1,
        options.primary_timeout_ms ?? VISION_TIMEOUT_MS,
      );
      if (!posted.ok && (posted.status === 401 || posted.status === 402 || posted.status === 403)) {
        return { posted, fallbackUsed };
      } else if (!posted.ok) {
        failure = `HTTP ${posted.status}`;
      } else if (!String(posted.json?.choices?.[0]?.message?.content ?? '').trim()) {
        failure = 'empty response';
      }
    } catch (e: any) {
      failure = e?.message || String(e);
      posted = { ok: false, status: 0, json: null, text: '' };
    }
    if (failure) {
      fallbackUsed = true;
      log(`OpenRouter ${options.model} failed after ${Date.now() - startedAt}ms (${failure}) — falling back to ${fallback}`);
      const fallbackBody: Record<string, unknown> = { ...body, model: fallback };
      delete fallbackBody.reasoning;
      const fallbackReasoning = reasoningPayload(fallback, options.thinking_level);
      if (fallbackReasoning) fallbackBody.reasoning = fallbackReasoning;
      posted = await postChatWithRetries(apiKey, fallbackBody, 2);
    } else if (posted.json?.model && posted.json.model !== options.model) {
      fallbackUsed = true;
      log(`OpenRouter routed ${options.model} → ${posted.json.model} after ${Date.now() - startedAt}ms`);
    }
  }
  return { posted, fallbackUsed };
}

export async function callOpenRouterChat(
  supabase: SupabaseClient,
  options: OpenRouterChatOptions,
): Promise<OpenRouterChatResult> {
  const callStartedAt = Date.now();
  const keys = await resolveOpenRouterKeys(supabase);
  const body: Record<string, unknown> = {
    model: options.model,
    messages: options.messages,
    max_tokens: options.max_tokens ?? defaultMaxTokens(options.thinking_level),
  };
  if (options.temperature !== undefined) body.temperature = options.temperature;
  if (options.json) body.response_format = { type: 'json_object' };
  if (options.session_id) body.session_id = options.session_id;
  if (options.provider && Object.keys(options.provider).length > 0) body.provider = options.provider;

  const reasoning = reasoningPayload(options.model, options.thinking_level);
  if (reasoning) body.reasoning = reasoning;

  let fallbackUsed = false;
  const posted = await executeWithOpenRouterKeys(keys, async (row: OpenRouterKeyRecord) => {
    const result = await postChatForKey(row.key, options, { ...body });
    fallbackUsed = result.fallbackUsed;
    return result.posted;
  }, { log });

  if (!posted.ok) {
    const msg = redactOpenRouterSecrets(
      String(posted.json?.error?.message || posted.text.substring(0, 400)),
      keys,
    );
    throw new Error(`OpenRouter ${posted.status}: ${msg}`);
  }

  const choice = posted.json?.choices?.[0];
  const text = String(choice?.message?.content ?? '').trim();
  return {
    text,
    model: posted.json?.model || options.model,
    upstream_provider: typeof posted.json?.provider === 'string' ? posted.json.provider : null,
    duration_ms: Date.now() - callStartedAt,
    fallback_used: fallbackUsed,
    usage: posted.json?.usage ?? {},
    raw: posted.json,
  };
}

export function inlineImageToDataUrl(mimeType: string, data: string): string {
  return `data:${mimeType};base64,${data}`;
}
