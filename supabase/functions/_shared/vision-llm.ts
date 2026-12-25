import type { SupabaseClient } from 'https://esm.sh/@supabase/supabase-js@2.38.4';
import { callGemini, GEMINI_DEFAULT_MODEL, type GeminiGenerateResult, type GeminiThinkingLevel } from './gemini.ts';
import { parseJsonFromLlmText } from './llm-json-parse.ts';
import { callOpenRouterChat, inlineImageToDataUrl, type OpenRouterThinkingLevel } from './openrouter.ts';

const CLAUDE_API_URL = 'https://api.anthropic.com/v1/messages';
const CLAUDE_MODEL = 'claude-haiku-4-5';
const VISION_TIMEOUT_MS = 45_000;
/** Gemini 3.5 thinking tokens share the output budget — keep headroom for JSON payloads. */
const GEMINI_MAX_OUTPUT_TOKENS = 4096;

export type VisionLlmProvider = 'openrouter' | 'haiku' | 'gemini';

const OPENROUTER_VISION_MODEL = 'google/gemini-3.8-flash';

export type LlmConfig = {
  /** OpenRouter slug (e.g. 'google/gemini-3.8-flash') or direct transport ('direct:gemini-3.8-flash'). */
  vision_model: string;
  /** Override for Call 1 store identification; defaults to vision_model when unset. */
  store_model?: string;
  /** Override for Call 2 is_futurepark; defaults to vision_model when unset. */
  identity_model?: string;
  /** Override for Call 3 net_amount_extraction; defaults to vision_model when unset. */
  amount_model?: string;
  /** Override for Call 4 benchmark verification; defaults to vision_model when unset. */
  benchmark_model?: string;
  thinking_level?: OpenRouterThinkingLevel;
  store_thinking_level?: OpenRouterThinkingLevel;
  identity_thinking_level?: OpenRouterThinkingLevel;
  amount_thinking_level?: OpenRouterThinkingLevel;
  benchmark_thinking_level?: OpenRouterThinkingLevel;
  store_timeout_ms?: number;
  identity_timeout_ms?: number;
  amount_timeout_ms?: number;
  benchmark_timeout_ms?: number;
  max_output_tokens?: number;
  /** Fallback model spec — supports OpenRouter slug OR 'direct:gemini-3.8-flash' for cross-transport fallback. */
  fallback_model?: string;
  /** Primary timeout in ms before switching to fallback_model (defaults to 15_000 when fallback_model is set). */
  primary_timeout_ms?: number;
  /** Optional OpenRouter provider routing preferences (e.g. { sort: 'latency' }, { ignore: [...] }). */
  provider?: Record<string, unknown>;
};

export type VisionLlmUsage = {
  prompt_tokens?: number;
  completion_tokens?: number;
  total_tokens?: number;
  cost?: number;
  cached_tokens?: number;
  cache_write_tokens?: number;
  prompt_tokens_details?: {
    cached_tokens?: number;
    cache_write_tokens?: number;
  };
  completion_tokens_details?: {
    reasoning_tokens?: number;
  };
};

export type VisionCallExtras = {
  contextSuffix?: string;
  sessionId?: string;
};

function parseVisionLlmProvider(value: string): VisionLlmProvider {
  const v = value.toLowerCase().trim();
  if (v === 'haiku') return 'haiku';
  if (v === 'gemini') return 'gemini';
  return 'openrouter';
}

/** All receipt vision LLM calls — RECEIPT_VISION_LLM=gemini (direct) or haiku to override. Default: openrouter. */
export function getVisionLlmProvider(): VisionLlmProvider {
  const primary = Deno.env.get('RECEIPT_VISION_LLM');
  if (primary) return parseVisionLlmProvider(primary);
  const legacy = Deno.env.get('RECEIPT_STORE_ID_LLM');
  if (legacy) return parseVisionLlmProvider(legacy);
  return 'openrouter';
}

const OPENROUTER_PRIMARY_TIMEOUT_MS = 15_000;

/**
 * Production OpenRouter config (member upload + Front Line autofill):
 *   - All 4 calls (Call 1 store ID + substore, Call 2 identity, Call 3 net amount, Call 4 benchmark):
 *     google/gemini-3.8-flash (low thinking, latency-sorted OpenRouter routing).
 * Rolled back Dec 15, 2026 from the Nov 27 Haiku 5.5 + GPT-6-Luna split, which dropped
 * production Auto Approve from ~67% to ~53% (confirmed by clean 100-receipt shootout).
 * Env kill switches: RECEIPT_OPENROUTER_VISION_MODEL forces a single OpenRouter model;
 * RECEIPT_VISION_LLM=gemini|haiku switches off OpenRouter (returns null).
 */
export function getProductionLlmConfig(): LlmConfig | null {
  if (getVisionLlmProvider() !== 'openrouter') return null;
  const singleModelOverride = Deno.env.get('RECEIPT_OPENROUTER_VISION_MODEL')?.trim();
  return {
    vision_model: singleModelOverride || OPENROUTER_VISION_MODEL,
    thinking_level: 'low',
    provider: { sort: 'latency' },
  };
}

export function getGeminiVisionModel(): string {
  return Deno.env.get('GEMINI_VISION_MODEL')
    || Deno.env.get('GEMINI_STORE_ID_MODEL')
    || GEMINI_DEFAULT_MODEL;
}

function bytesToBase64(bytes: Uint8Array): string {
  let binary = '';
  const chunk = 0x8000;
  for (let i = 0; i < bytes.length; i += chunk) {
    binary += String.fromCharCode(...bytes.subarray(i, i + chunk));
  }
  return btoa(binary);
}

export type VisionInlineImage = { mimeType: string; data: string };

type GeminiVisionPart = {
  text?: string;
  inlineData?: { mimeType: string; data: string };
  fileData?: { mimeType: string; fileUri: string };
};

function guessImageMimeType(url: string): string {
  const path = url.split('?')[0].toLowerCase();
  if (path.endsWith('.png')) return 'image/png';
  if (path.endsWith('.webp')) return 'image/webp';
  return 'image/jpeg';
}

/** Provider rejected the request because it could not retrieve the image URL itself. */
function isImageUrlFetchError(err: string | null | undefined): boolean {
  if (!err) return false;
  return /(Gemini|OpenRouter) 4\d\d/i.test(err) && /url|uri|fetch|download|retriev|access|image/i.test(err);
}

/**
 * Vision providers fetch image URLs themselves, so the Edge worker never decodes or base64-encodes
 * image bytes (that work was the HTTP 546 CPU driver). Only when the provider reports it could not
 * fetch a URL do we download + inline the images and retry once.
 */
async function callWithImageUrls(
  imageUrls: string[],
  preloaded: Record<string, VisionInlineImage | null | undefined>,
  call: (inlines: Array<VisionInlineImage | null>) => Promise<VisionLlmResult>,
): Promise<VisionLlmResult> {
  const first = await call(imageUrls.map((url) => preloaded[url] ?? null));
  if (!isImageUrlFetchError(first.error) || imageUrls.every((url) => preloaded[url])) return first;
  const inlines: VisionInlineImage[] = [];
  for (const url of imageUrls) {
    const inline = preloaded[url] ?? await fetchImageInlineData(url);
    if (!inline) return first;
    inlines.push(inline);
  }
  return call(inlines);
}

function geminiImagePart(url: string, inline: VisionInlineImage | null): GeminiVisionPart {
  return inline
    ? { inlineData: inline }
    : { fileData: { mimeType: guessImageMimeType(url), fileUri: url } };
}

/**
 * Download + base64-encode an image. Fallback only (see callWithImageUrls) — doing this for every
 * receipt was the main Edge Function CPU/memory driver (HTTP 546).
 */
export async function fetchImageInlineData(url: string): Promise<VisionInlineImage | null> {
  try {
    const controller = new AbortController();
    const timeoutId = setTimeout(() => controller.abort(), 30_000);
    const resp = await fetch(url, { signal: controller.signal });
    clearTimeout(timeoutId);
    if (!resp.ok) return null;
    const buf = new Uint8Array(await resp.arrayBuffer());
    const mimeType = (resp.headers.get('content-type') || 'image/jpeg').split(';')[0].trim();
    return { mimeType, data: bytesToBase64(buf) };
  } catch {
    return null;
  }
}

function geminiJsonErrorDetail(geminiResult: GeminiGenerateResult): string {
  const parts = [
    geminiResult.finishReason ? `finish=${geminiResult.finishReason}` : null,
    geminiResult.thoughtsTokenCount != null ? `thoughts=${geminiResult.thoughtsTokenCount}` : null,
    geminiResult.blockReason ? `block=${geminiResult.blockReason}` : null,
    geminiResult.text ? `text_len=${geminiResult.text.length}` : 'text_len=0',
  ].filter(Boolean);
  return parts.join(', ');
}

function parseDirectGeminiModel(spec: string | null | undefined): string | null {
  if (!spec) return null;
  const s = spec.trim();
  if (!s.toLowerCase().startsWith('direct:')) return null;
  const rest = s.slice('direct:'.length).trim();
  if (!rest || rest.toLowerCase() === 'gemini') return getGeminiVisionModel();
  if (rest.toLowerCase().startsWith('gemini:')) return rest.slice('gemini:'.length).trim() || getGeminiVisionModel();
  if (/^gemini-/i.test(rest)) return rest;
  return null;
}

function toGeminiThinkingLevel(level: OpenRouterThinkingLevel | undefined): GeminiThinkingLevel {
  if (level === 'low' || level === 'medium' || level === 'high') return level;
  return 'minimal';
}

function geminiUsageToVisionUsage(geminiResult: GeminiGenerateResult): VisionLlmUsage {
  const u = geminiResult.usage ?? {};
  const prompt_tokens = u.promptTokenCount;
  const completion_tokens = u.candidatesTokenCount;
  const total_tokens = u.totalTokenCount;
  return {
    ...(prompt_tokens != null ? { prompt_tokens } : {}),
    ...(completion_tokens != null ? { completion_tokens } : {}),
    ...(total_tokens != null ? { total_tokens } : {}),
    ...(geminiResult.thoughtsTokenCount != null
      ? { completion_tokens_details: { reasoning_tokens: geminiResult.thoughtsTokenCount } }
      : {}),
  };
}

function parseGeminiVisionResult(geminiResult: GeminiGenerateResult, durationMs: number): VisionLlmResult {
  const usage = geminiUsageToVisionUsage(geminiResult);
  if (!geminiResult.text) {
    return {
      result: null,
      error: `Gemini empty response (${geminiJsonErrorDetail(geminiResult)})`,
      raw: null,
      provider: 'gemini',
      upstream_provider: 'direct-gemini',
      model: geminiResult.model,
      duration_ms: durationMs,
      usage,
    };
  }
  const json = parseJsonFromLlmText(geminiResult.text);
  if (json.error) {
    return {
      ...json,
      error: `${json.error} (${geminiJsonErrorDetail(geminiResult)})`,
      provider: 'gemini',
      upstream_provider: 'direct-gemini',
      model: geminiResult.model,
      duration_ms: durationMs,
      usage,
    };
  }
  return {
    ...json,
    provider: 'gemini',
    upstream_provider: 'direct-gemini',
    model: geminiResult.model,
    duration_ms: durationMs,
    usage,
  };
}

async function callGeminiVisionJson(
  sb: SupabaseClient,
  parts: GeminiVisionPart[],
  opts?: { model?: string; thinkingLevel?: OpenRouterThinkingLevel; maxOutputTokens?: number; timeoutMs?: number },
): Promise<VisionLlmResult> {
  const startedAt = Date.now();
  const model = opts?.model || getGeminiVisionModel();
  const timeoutMs = opts?.timeoutMs ?? VISION_TIMEOUT_MS;
  const controller = new AbortController();
  const timeoutId = setTimeout(() => controller.abort(), timeoutMs);
  let geminiResult: GeminiGenerateResult;
  try {
    geminiResult = await Promise.race([
      callGemini(sb, {
        contents: [{ role: 'user', parts }],
        model,
        maxOutputTokens: opts?.maxOutputTokens ?? GEMINI_MAX_OUTPUT_TOKENS,
        responseMimeType: 'application/json',
        // Prefer the lowest thinking level. gemini.ts maps MINIMAL → LOW on 3.7+ Flash
        // (3.7/3.8 return 400 for MINIMAL; 3.6 still accepts it).
        thinkingLevel: toGeminiThinkingLevel(opts?.thinkingLevel),
      }),
      new Promise<never>((_, reject) => {
        controller.signal.addEventListener('abort', () => {
          reject(new Error(`Gemini timeout after ${timeoutMs / 1000}s`));
        });
      }),
    ]);
  } catch (e: any) {
    return {
      result: null,
      error: `${e?.name || 'Error'}: ${e?.message || String(e)}`,
      raw: null,
      provider: 'gemini',
      upstream_provider: 'direct-gemini',
      model,
      duration_ms: Date.now() - startedAt,
    };
  } finally {
    clearTimeout(timeoutId);
  }
  return parseGeminiVisionResult(geminiResult, Date.now() - startedAt);
}

function visionPromptText(prompt: string, hasImage: boolean, extras?: VisionCallExtras): string {
  const base = prompt.replace('{{receipt_image}}', hasImage ? '[See attached receipt image]' : '[No image available]');
  const suffix = extras?.contextSuffix?.trim();
  return suffix ? `${base}\n\n${suffix}` : base;
}

function anthropicEphemeralCacheMarker(model: string): Record<string, unknown> {
  return model.startsWith('anthropic/') ? { cache_control: { type: 'ephemeral' } } : {};
}

async function callClaudeVision(
  prompt: string,
  claudeKey: string,
  imageUrl?: string | null,
  extras?: VisionCallExtras,
): Promise<VisionLlmResult> {
  try {
    const textContent = visionPromptText(prompt, !!imageUrl, extras);
    const msgContent: any = imageUrl
      ? [{ type: 'image', source: { type: 'url', url: imageUrl } }, { type: 'text', text: textContent }]
      : textContent;
    const controller = new AbortController();
    const timeoutId = setTimeout(() => controller.abort(), VISION_TIMEOUT_MS);
    let response: Response;
    try {
      response = await fetch(CLAUDE_API_URL, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'anthropic-version': '2023-06-01',
          'x-api-key': claudeKey,
        },
        body: JSON.stringify({
          model: CLAUDE_MODEL,
          max_tokens: 1024,
          messages: [{ role: 'user', content: msgContent }],
        }),
        signal: controller.signal,
      });
    } catch (fetchErr: any) {
      clearTimeout(timeoutId);
      const msg = fetchErr.name === 'AbortError'
        ? `Claude timeout after ${VISION_TIMEOUT_MS / 1000}s`
        : String(fetchErr);
      return { result: null, error: msg, raw: null, provider: 'haiku', model: CLAUDE_MODEL };
    }
    clearTimeout(timeoutId);
    const rt = await response.text();
    if (response.status !== 200) {
      let msg = `Claude HTTP ${response.status}`;
      try {
        const e = JSON.parse(rt);
        msg = `Claude ${response.status} ${e?.error?.type || ''}: ${e?.error?.message || rt.substring(0, 300)}`;
      } catch (_) {}
      return { result: null, error: msg, raw: rt.substring(0, 500), provider: 'haiku', model: CLAUDE_MODEL };
    }
    const parsed = JSON.parse(rt);
    const content = parsed?.content?.[0]?.text || '';
    const json = parseJsonFromLlmText(content);
    return { ...json, provider: 'haiku', model: CLAUDE_MODEL };
  } catch (e: any) {
    return {
      result: null,
      error: `${e?.name || 'Error'}: ${e?.message || String(e)}`,
      raw: null,
      provider: 'haiku',
      model: CLAUDE_MODEL,
    };
  }
}

async function callClaudeVisionMultiImage(
  prompt: string,
  claudeKey: string,
  imageUrls: string[],
): Promise<VisionLlmResult> {
  try {
    const content: any[] = imageUrls.map((url) => ({ type: 'image', source: { type: 'url', url } }));
    content.push({ type: 'text', text: prompt });
    const controller = new AbortController();
    const timeoutId = setTimeout(() => controller.abort(), VISION_TIMEOUT_MS);
    let response: Response;
    try {
      response = await fetch(CLAUDE_API_URL, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'anthropic-version': '2023-06-01',
          'x-api-key': claudeKey,
        },
        body: JSON.stringify({
          model: CLAUDE_MODEL,
          max_tokens: 1024,
          messages: [{ role: 'user', content }],
        }),
        signal: controller.signal,
      });
    } catch (fetchErr: any) {
      clearTimeout(timeoutId);
      const msg = fetchErr.name === 'AbortError'
        ? `Claude timeout after ${VISION_TIMEOUT_MS / 1000}s`
        : String(fetchErr);
      return { result: null, error: msg, raw: null, provider: 'haiku', model: CLAUDE_MODEL };
    }
    clearTimeout(timeoutId);
    const rt = await response.text();
    if (response.status !== 200) {
      let msg = `Claude HTTP ${response.status}`;
      try {
        const e = JSON.parse(rt);
        msg = `Claude ${response.status} ${e?.error?.type || ''}: ${e?.error?.message || rt.substring(0, 300)}`;
      } catch (_) {}
      return { result: null, error: msg, raw: rt.substring(0, 500), provider: 'haiku', model: CLAUDE_MODEL };
    }
    const parsed = JSON.parse(rt);
    const text = parsed?.content?.[0]?.text || '';
    const json = parseJsonFromLlmText(text);
    return { ...json, provider: 'haiku', model: CLAUDE_MODEL };
  } catch (e: any) {
    return {
      result: null,
      error: `${e?.name || 'Error'}: ${e?.message || String(e)}`,
      raw: null,
      provider: 'haiku',
      model: CLAUDE_MODEL,
    };
  }
}

async function callGeminiVision(
  sb: SupabaseClient,
  prompt: string,
  imageUrl?: string | null,
  inlineImage?: VisionInlineImage | null,
  extras?: VisionCallExtras,
  opts?: { model?: string; thinkingLevel?: OpenRouterThinkingLevel; maxOutputTokens?: number; timeoutMs?: number },
): Promise<VisionLlmResult> {
  const model = opts?.model || getGeminiVisionModel();
  try {
    const textContent = visionPromptText(prompt, !!imageUrl, extras);
    if (!imageUrl) return await callGeminiVisionJson(sb, [{ text: textContent }], opts);
    return await callWithImageUrls([imageUrl], { [imageUrl]: inlineImage }, ([inline]) =>
      callGeminiVisionJson(sb, [geminiImagePart(imageUrl, inline), { text: textContent }], opts));
  } catch (e: any) {
    return {
      result: null,
      error: `${e?.name || 'Error'}: ${e?.message || String(e)}`,
      raw: null,
      provider: 'gemini',
      upstream_provider: 'direct-gemini',
      model,
    };
  }
}

async function callGeminiVisionMultiImage(
  sb: SupabaseClient,
  prompt: string,
  imageUrls: string[],
  preloaded?: Record<string, VisionInlineImage>,
  opts?: { model?: string; thinkingLevel?: OpenRouterThinkingLevel; maxOutputTokens?: number; timeoutMs?: number },
): Promise<VisionLlmResult> {
  const model = opts?.model || getGeminiVisionModel();
  try {
    return await callWithImageUrls(imageUrls, preloaded ?? {}, (inlines) =>
      callGeminiVisionJson(sb, [
        ...imageUrls.map((url, i) => geminiImagePart(url, inlines[i])),
        { text: prompt },
      ], opts));
  } catch (e: any) {
    return {
      result: null,
      error: `${e?.name || 'Error'}: ${e?.message || String(e)}`,
      raw: null,
      provider: 'gemini',
      upstream_provider: 'direct-gemini',
      model,
    };
  }
}

export type VisionLlmResult = {
  result: any;
  error: string | null;
  raw: string | null;
  provider: string;
  upstream_provider?: string | null;
  model: string;
  duration_ms?: number;
  fallback_used?: boolean;
  usage?: VisionLlmUsage;
};

function resolveProvider(providerOverride?: VisionLlmProvider): VisionLlmProvider {
  return providerOverride ?? getVisionLlmProvider();
}

function buildOpenRouterVisionContent(
  prompt: string,
  model: string,
  images: Array<{ url: string; inline: VisionInlineImage | null }>,
  extras?: VisionCallExtras,
): Array<Record<string, unknown>> {
  const textContent = prompt.replace('{{receipt_image}}', images.length ? '[See attached receipt image]' : '[No image available]');
  const contextSuffix = extras?.contextSuffix?.trim() ?? '';
  const sessionId = extras?.sessionId;
  const content: Array<Record<string, unknown>> = [];
  if (contextSuffix) {
    content.push({ type: 'text', text: textContent, ...anthropicEphemeralCacheMarker(model) });
    content.push({ type: 'text', text: contextSuffix });
  } else {
    const textPart: Record<string, unknown> = { type: 'text', text: textContent };
    if (sessionId) Object.assign(textPart, anthropicEphemeralCacheMarker(model));
    content.push(textPart);
  }
  for (const img of images) {
    content.push({
      type: 'image_url',
      image_url: { url: img.inline ? inlineImageToDataUrl(img.inline.mimeType, img.inline.data) : img.url },
    });
  }
  return content;
}

async function callOpenRouterVisionJson(
  sb: SupabaseClient,
  prompt: string,
  model: string,
  thinkingLevel: OpenRouterThinkingLevel | undefined,
  maxOutputTokens: number | undefined,
  images: Array<{ url: string; inline: VisionInlineImage | null }>,
  extras?: VisionCallExtras,
  fallbackModel?: string,
  primaryTimeoutMs?: number,
  providerPrefs?: Record<string, unknown>,
): Promise<VisionLlmResult> {
  const startedAt = Date.now();
  const content = buildOpenRouterVisionContent(prompt, model, images, extras);
  const directFallbackGemini = parseDirectGeminiModel(fallbackModel);
  const openRouterFallback = directFallbackGemini ? undefined : fallbackModel;
  const effectiveTimeout = primaryTimeoutMs ?? ((openRouterFallback || directFallbackGemini) ? OPENROUTER_PRIMARY_TIMEOUT_MS : undefined);
  try {
    const or = await callOpenRouterChat(sb, {
      model,
      messages: [{ role: 'user', content }],
      max_tokens: maxOutputTokens,
      thinking_level: thinkingLevel,
      json: true,
      ...(extras?.sessionId ? { session_id: extras.sessionId } : {}),
      ...(providerPrefs ? { provider: providerPrefs } : {}),
      ...(openRouterFallback ? { fallback_model: openRouterFallback } : {}),
      ...(effectiveTimeout ? { primary_timeout_ms: effectiveTimeout } : {}),
    });
    if (!or.text) {
      return {
        result: null,
        error: 'OpenRouter empty response',
        raw: null,
        provider: 'openrouter',
        upstream_provider: or.upstream_provider ?? null,
        model: or.model,
        duration_ms: or.duration_ms,
        fallback_used: or.fallback_used,
        usage: or.usage,
      };
    }
    const json = parseJsonFromLlmText(or.text);
    return {
      ...json,
      provider: 'openrouter',
      upstream_provider: or.upstream_provider ?? null,
      model: or.model,
      duration_ms: or.duration_ms,
      fallback_used: or.fallback_used,
      usage: or.usage,
    };
  } catch (e: any) {
    return {
      result: null,
      error: `${e?.name || 'Error'}: ${e?.message || String(e)}`,
      raw: null,
      provider: 'openrouter',
      upstream_provider: null,
      model,
      duration_ms: Date.now() - startedAt,
    };
  }
}

/** Single-image receipt vision call (store ID, identity fields, amount).
 *  The provider fetches `imageUrl` itself; `inlineImage` is only for callers that already hold bytes.
 *  `llmConfig` (eval override) wins; otherwise the production provider from getVisionLlmProvider(). */
export async function callVisionLlm(
  sb: SupabaseClient | null | undefined,
  prompt: string,
  claudeKey: string,
  imageUrl?: string | null,
  providerOverride?: VisionLlmProvider,
  inlineImage?: VisionInlineImage | null,
  llmConfig?: LlmConfig | null,
  extras?: VisionCallExtras,
): Promise<VisionLlmResult> {
  llmConfig = llmConfig ?? (providerOverride ? null : getProductionLlmConfig());
  if (llmConfig?.vision_model) {
    if (!sb) {
      return {
        result: null,
        error: 'OpenRouter/Gemini vision requires Supabase client for API key lookup',
        raw: null,
        provider: 'openrouter',
        model: llmConfig.vision_model,
      };
    }
    const config = llmConfig;
    const directPrimary = parseDirectGeminiModel(config.vision_model);
    if (directPrimary) {
      const primaryRes = await callGeminiVision(sb, prompt, imageUrl, inlineImage, extras, {
        model: directPrimary,
        thinkingLevel: config.thinking_level,
        maxOutputTokens: config.max_output_tokens,
        timeoutMs: config.primary_timeout_ms ?? (config.fallback_model ? OPENROUTER_PRIMARY_TIMEOUT_MS : undefined),
      });
      if ((!primaryRes.error && primaryRes.result) || !config.fallback_model) return primaryRes;
      const directFb = parseDirectGeminiModel(config.fallback_model);
      if (directFb) {
        const fbRes = await callGeminiVision(sb, prompt, imageUrl, inlineImage, extras, {
          model: directFb,
          thinkingLevel: config.thinking_level,
          maxOutputTokens: config.max_output_tokens,
        });
        return { ...fbRes, fallback_used: true };
      }
      const fbRes = !imageUrl
        ? await callOpenRouterVisionJson(sb, prompt, config.fallback_model, config.thinking_level, config.max_output_tokens, [], extras, undefined, undefined, config.provider)
        : await callWithImageUrls([imageUrl], { [imageUrl]: inlineImage }, ([inline]) =>
            callOpenRouterVisionJson(sb, prompt, config.fallback_model!, config.thinking_level, config.max_output_tokens, [{ url: imageUrl, inline }], extras, undefined, undefined, config.provider));
      return { ...fbRes, fallback_used: true };
    }

    const runOpenRouter = () => !imageUrl
      ? callOpenRouterVisionJson(sb, prompt, config.vision_model, config.thinking_level, config.max_output_tokens, [], extras, config.fallback_model, config.primary_timeout_ms, config.provider)
      : callWithImageUrls([imageUrl], { [imageUrl]: inlineImage }, ([inline]) =>
          callOpenRouterVisionJson(
            sb,
            prompt,
            config.vision_model,
            config.thinking_level,
            config.max_output_tokens,
            [{ url: imageUrl, inline }],
            extras,
            config.fallback_model,
            config.primary_timeout_ms,
            config.provider,
          ));
    const res = await runOpenRouter();
    const directFb = parseDirectGeminiModel(config.fallback_model);
    if ((res.error || !res.result) && directFb) {
      const fbRes = await callGeminiVision(sb, prompt, imageUrl, inlineImage, extras, {
        model: directFb,
        thinkingLevel: config.thinking_level,
        maxOutputTokens: config.max_output_tokens,
      });
      return { ...fbRes, fallback_used: true, duration_ms: (res.duration_ms ?? 0) + (fbRes.duration_ms ?? 0) };
    }
    return res;
  }
  const provider = resolveProvider(providerOverride);
  if (provider === 'gemini') {
    if (!sb) {
      return {
        result: null,
        error: 'Gemini vision requires Supabase client for API key lookup',
        raw: null,
        provider: 'gemini',
        model: getGeminiVisionModel(),
      };
    }
    return callGeminiVision(sb, prompt, imageUrl, inlineImage, extras);
  }
  return callClaudeVision(prompt, claudeKey, imageUrl, extras);
}

/** Multi-image receipt vision call (benchmark verification).
 *  `preloaded` maps image URL → already-encoded inline data to avoid re-downloading. */
export async function callVisionLlmMultiImage(
  sb: SupabaseClient | null | undefined,
  prompt: string,
  claudeKey: string,
  imageUrls: string[],
  providerOverride?: VisionLlmProvider,
  preloaded?: Record<string, VisionInlineImage>,
  llmConfig?: LlmConfig | null,
): Promise<VisionLlmResult> {
  llmConfig = llmConfig ?? (providerOverride ? null : getProductionLlmConfig());
  if (llmConfig?.vision_model || llmConfig?.benchmark_model) {
    const model = llmConfig.benchmark_model || llmConfig.vision_model;
    if (!sb) {
      return {
        result: null,
        error: 'OpenRouter/Gemini vision requires Supabase client for API key lookup',
        raw: null,
        provider: 'openrouter',
        model,
      };
    }
    const config = llmConfig;
    const directPrimary = parseDirectGeminiModel(model);
    if (directPrimary) {
      const primaryRes = await callGeminiVisionMultiImage(sb, prompt, imageUrls, preloaded, {
        model: directPrimary,
        thinkingLevel: config.thinking_level,
        maxOutputTokens: config.max_output_tokens,
        timeoutMs: config.primary_timeout_ms ?? (config.fallback_model ? OPENROUTER_PRIMARY_TIMEOUT_MS : undefined),
      });
      if ((!primaryRes.error && primaryRes.result) || !config.fallback_model) return primaryRes;
      const directFb = parseDirectGeminiModel(config.fallback_model);
      if (directFb) {
        const fbRes = await callGeminiVisionMultiImage(sb, prompt, imageUrls, preloaded, {
          model: directFb,
          thinkingLevel: config.thinking_level,
          maxOutputTokens: config.max_output_tokens,
        });
        return { ...fbRes, fallback_used: true };
      }
      const fbRes = await callWithImageUrls(imageUrls, preloaded ?? {}, (inlines) =>
        callOpenRouterVisionJson(
          sb,
          prompt,
          config.fallback_model!,
          config.thinking_level,
          config.max_output_tokens,
          imageUrls.map((url, i) => ({ url, inline: inlines[i] })),
          undefined,
          undefined,
          undefined,
          config.provider,
        ));
      return { ...fbRes, fallback_used: true };
    }

    const res = await callWithImageUrls(imageUrls, preloaded ?? {}, (inlines) =>
      callOpenRouterVisionJson(
        sb,
        prompt,
        model,
        config.thinking_level,
        config.max_output_tokens,
        imageUrls.map((url, i) => ({ url, inline: inlines[i] })),
        undefined,
        config.fallback_model,
        config.primary_timeout_ms,
        config.provider,
      ));
    const directFb = parseDirectGeminiModel(config.fallback_model);
    if ((res.error || !res.result) && directFb) {
      const fbRes = await callGeminiVisionMultiImage(sb, prompt, imageUrls, preloaded, {
        model: directFb,
        thinkingLevel: config.thinking_level,
        maxOutputTokens: config.max_output_tokens,
      });
      return { ...fbRes, fallback_used: true, duration_ms: (res.duration_ms ?? 0) + (fbRes.duration_ms ?? 0) };
    }
    return res;
  }
  const provider = resolveProvider(providerOverride);
  if (provider === 'gemini') {
    if (!sb) {
      return {
        result: null,
        error: 'Gemini vision requires Supabase client for API key lookup',
        raw: null,
        provider: 'gemini',
        model: getGeminiVisionModel(),
      };
    }
    return callGeminiVisionMultiImage(sb, prompt, imageUrls, preloaded);
  }
  return callClaudeVisionMultiImage(prompt, claudeKey, imageUrls);
}

/** @deprecated Use callVisionLlm — kept for call-site compatibility. */
export const callStoreIdentificationVision = callVisionLlm;

export function isVisionImageError(err: string | null | undefined): boolean {
  if (!err) return false;
  if (err.startsWith('Claude 400') && /image|pixel|dimension/i.test(err)) return true;
  if (/Gemini 400/i.test(err) && /image|pixel|dimension|invalid/i.test(err)) return true;
  if (/OpenRouter 400/i.test(err) && /image|pixel|dimension|invalid/i.test(err)) return true;
  return false;
}
