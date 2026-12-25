import type { SupabaseClient } from 'https://esm.sh/@supabase/supabase-js@2.38.4';
import {
  executeWithOpenRouterKeys,
  getPreferredOpenRouterApiKey,
  redactOpenRouterSecrets,
  resolveOpenRouterKeys,
} from '../../_shared/openrouter-keys.ts';

export const OPENROUTER_API_BASE = 'https://openrouter.ai/api/v1';
const OPENROUTER_CHAT_URL = `${OPENROUTER_API_BASE}/chat/completions`;
const OPENROUTER_DECISIONS_URL = 'https://openrouter.ai/api/alpha/decisions';
const VISION_TIMEOUT_MS = 45_000;
const DECISION_TIMEOUT_MS = 30_000;
const DEFAULT_JEV_MODEL = '~typesafe/jev-latest';
const DEFAULT_MAX_TOKENS = 4096;

export type OpenRouterThinkingLevel = 'minimal' | 'low' | 'medium' | 'high';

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
};

export type OpenRouterChatResult = {
  text: string;
  model: string;
  finishReason?: string | null;
  usage: {
    prompt_tokens?: number;
    completion_tokens?: number;
    total_tokens?: number;
  };
  raw: unknown;
};

/** OpenRouter / provider message shapes (string, parts array, refusal). */
export function extractOpenRouterMessageText(message: unknown): string {
  if (!message || typeof message !== 'object') return '';
  const msg = message as Record<string, unknown>;
  if (typeof msg.refusal === 'string' && msg.refusal.trim()) {
    return msg.refusal.trim();
  }
  if (typeof msg.reasoning === 'string' && msg.reasoning.trim()) {
    return msg.reasoning.trim();
  }
  const content = msg.content;
  if (typeof content === 'string') return content.trim();
  if (Array.isArray(content)) {
    const parts: string[] = [];
    for (const part of content) {
      if (!part || typeof part !== 'object') continue;
      const row = part as Record<string, unknown>;
      if (typeof row.text === 'string' && row.text.trim()) parts.push(row.text.trim());
    }
    return parts.join('\n').trim();
  }
  return '';
}

export function openRouterChatMeta(result: OpenRouterChatResult): string {
  const parts = [
    result.finishReason ? `finish=${result.finishReason}` : null,
    result.usage?.completion_tokens != null ? `completion_tokens=${result.usage.completion_tokens}` : null,
    result.text ? `text_len=${result.text.length}` : 'text_len=0',
  ].filter(Boolean);
  return parts.length ? parts.join(', ') : 'no meta';
}

export async function getOpenRouterApiKey(supabase: SupabaseClient): Promise<string> {
  return await getPreferredOpenRouterApiKey(supabase);
}

function coerceThinkingLevel(model: string, level: OpenRouterThinkingLevel): OpenRouterThinkingLevel {
  if (/gemini-3\.[7-9]/i.test(model) && level === 'minimal') return 'low';
  return level;
}

function reasoningPayload(model: string, level: OpenRouterThinkingLevel | undefined): Record<string, unknown> | null {
  const requested = level ?? (/gemini-3\.[7-9]/i.test(model) ? 'low' : undefined);
  if (!requested) return null;
  const effort = coerceThinkingLevel(model, requested);
  if (effort === 'minimal') return null;
  return { effort };
}

async function postChat(
  apiKey: string,
  body: Record<string, unknown>,
): Promise<{ ok: boolean; status: number; json: any; text: string }> {
  const controller = new AbortController();
  const timeoutId = setTimeout(() => controller.abort(), VISION_TIMEOUT_MS);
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
      throw new Error(`OpenRouter timeout after ${VISION_TIMEOUT_MS / 1000}s`);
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

export async function callOpenRouterChat(
  supabase: SupabaseClient,
  options: OpenRouterChatOptions,
): Promise<OpenRouterChatResult> {
  const keys = await resolveOpenRouterKeys(supabase);
  const body: Record<string, unknown> = {
    model: options.model,
    messages: options.messages,
    max_tokens: options.max_tokens ?? DEFAULT_MAX_TOKENS,
  };
  if (options.temperature !== undefined) body.temperature = options.temperature;
  if (options.json) body.response_format = { type: 'json_object' };

  const reasoning = reasoningPayload(options.model, options.thinking_level);
  if (reasoning) body.reasoning = reasoning;

  const posted = await executeWithOpenRouterKeys(keys, async (row) => {
    const attemptBody = { ...body };
    const maxAttempts = 5;
    let attemptPosted = await postChat(row.key, attemptBody);
    for (let attempt = 1; attempt < maxAttempts; attempt++) {
      if (
        !attemptPosted.ok &&
        attemptPosted.status === 400 &&
        attemptBody.reasoning &&
        /reason|thinking|effort|minimal/i.test(attemptPosted.text)
      ) {
        delete attemptBody.reasoning;
        attemptPosted = await postChat(row.key, attemptBody);
      }
      if (attemptPosted.ok || attemptPosted.status !== 429) break;
      const delayMs = Math.min(15_000, 2_000 * 2 ** (attempt - 1));
      await new Promise((resolve) => setTimeout(resolve, delayMs));
      attemptPosted = await postChat(row.key, attemptBody);
    }
    return attemptPosted;
  });

  if (!posted.ok) {
    const msg = redactOpenRouterSecrets(
      String(posted.json?.error?.message || posted.text.substring(0, 400)),
      keys,
    );
    throw new Error(`OpenRouter ${posted.status}: ${msg}`);
  }

  const choice = posted.json?.choices?.[0];
  const text = extractOpenRouterMessageText(choice?.message);
  return {
    text,
    model: posted.json?.model || options.model,
    finishReason: choice?.finish_reason ?? choice?.native_finish_reason ?? null,
    usage: posted.json?.usage ?? {},
    raw: posted.json,
  };
}

export function inlineImageToDataUrl(mimeType: string, data: string): string {
  return `data:${mimeType};base64,${data}`;
}

export function decisionModel(): string {
  return (Deno.env.get('RECEIPT_OPENROUTER_DECISION_MODEL') || DEFAULT_JEV_MODEL).trim();
}

export type OpenRouterChoiceQuestion = {
  type: 'choice';
  instructions: string;
  criteria: Record<string, string>;
};

export type OpenRouterDecisionsRequest = {
  model: string;
  state: unknown;
  questions: Record<string, OpenRouterChoiceQuestion>;
};

export type OpenRouterDecisionsResult = {
  answers: Record<string, unknown>;
  model: string;
  usage: { cost?: number; inputTokens?: number; outputTokens?: number };
  raw: unknown;
};

async function postDecisions(
  apiKey: string,
  body: Record<string, unknown>,
): Promise<{ ok: boolean; status: number; json: any; text: string }> {
  const controller = new AbortController();
  const timeoutId = setTimeout(() => controller.abort(), DECISION_TIMEOUT_MS);
  let response: Response;
  try {
    response = await fetch(OPENROUTER_DECISIONS_URL, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${apiKey}`,
        'HTTP-Referer': 'https://futurepark-upload-receipt.onrender.com',
        'X-Title': 'Channel OCR Jev decisions',
      },
      body: JSON.stringify(body),
      signal: controller.signal,
    });
  } catch (fetchErr: unknown) {
    clearTimeout(timeoutId);
    const err = fetchErr as { name?: string };
    if (err?.name === 'AbortError') {
      throw new Error(`OpenRouter decisions timeout after ${DECISION_TIMEOUT_MS / 1000}s`);
    }
    throw fetchErr;
  }
  clearTimeout(timeoutId);
  const text = await response.text();
  let json: unknown = null;
  try {
    json = JSON.parse(text);
  } catch {
    json = null;
  }
  return { ok: response.ok, status: response.status, json, text };
}

export async function callOpenRouterDecisions(
  supabase: SupabaseClient,
  request: OpenRouterDecisionsRequest,
): Promise<OpenRouterDecisionsResult> {
  const keys = await resolveOpenRouterKeys(supabase);
  const body = {
    model: request.model,
    state: request.state,
    questions: request.questions,
  };

  const posted = await executeWithOpenRouterKeys(keys, async (row) => {
    let attemptPosted = await postDecisions(row.key, body);
    for (let attempt = 1; attempt < 4 && !attemptPosted.ok && attemptPosted.status === 429; attempt++) {
      const delayMs = Math.min(10_000, 1_500 * 2 ** (attempt - 1));
      await new Promise((resolve) => setTimeout(resolve, delayMs));
      attemptPosted = await postDecisions(row.key, body);
    }
    return attemptPosted;
  });

  if (!posted.ok) {
    const errJson = posted.json as { error?: { message?: string } } | null;
    const msg = redactOpenRouterSecrets(
      String(errJson?.error?.message || posted.text.substring(0, 400)),
      keys,
    );
    throw new Error(`OpenRouter decisions ${posted.status}: ${msg}`);
  }

  const row = posted.json as Record<string, unknown>;
  return {
    answers: (row.answers as Record<string, unknown>) ?? {},
    model: String(row.model ?? request.model),
    usage: (row.usage as OpenRouterDecisionsResult['usage']) ?? {},
    raw: posted.json,
  };
}
