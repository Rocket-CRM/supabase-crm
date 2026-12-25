import type { SupabaseClient } from 'https://esm.sh/@supabase/supabase-js@2.38.4';
import { parseJsonFromLlmText } from './llm-json-parse.ts';
import {
  callOpenRouterChat,
  inlineImageToDataUrl,
  openRouterChatMeta,
  type OpenRouterChatResult,
} from './openrouter.ts';

/** Same default as FuturePark `getProductionLlmConfig` in `_shared/vision-llm.ts`. */
const OPENROUTER_DEFAULT_VISION_MODEL = 'google/gemini-3.8-flash';
const DEFAULT_OCR_LLM_ATTEMPTS = 3;
/** Long receipts + full sale_section_ocr JSON can exceed 4k completion tokens. */
const RECEIPT_VISION_MAX_TOKENS = 12_288;

function visionModel(): string {
  return Deno.env.get('RECEIPT_OPENROUTER_VISION_MODEL') || OPENROUTER_DEFAULT_VISION_MODEL;
}

function visionFallbackModel(): string | null {
  const fb = Deno.env.get('RECEIPT_OPENROUTER_VISION_MODEL_FALLBACK')?.trim();
  return fb || null;
}

function ocrLlmMaxAttempts(): number {
  const raw = Deno.env.get('RECEIPT_OCR_LLM_MAX_ATTEMPTS');
  const n = raw ? Number(raw) : DEFAULT_OCR_LLM_ATTEMPTS;
  return Number.isFinite(n) && n >= 1 && n <= 5 ? Math.floor(n) : DEFAULT_OCR_LLM_ATTEMPTS;
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function bytesToBase64(bytes: Uint8Array): string {
  let binary = '';
  const chunk = 0x8000;
  for (let i = 0; i < bytes.length; i += chunk) {
    binary += String.fromCharCode(...bytes.subarray(i, i + chunk));
  }
  return btoa(binary);
}

/** Same inline-image step as FuturePark `fetchImageInlineData` — OpenRouter does not fetch the URL itself. */
async function fetchImageInlineData(url: string): Promise<{ mimeType: string; data: string } | null> {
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

function parseReceiptLlmObject(
  or: OpenRouterChatResult,
): { result: Record<string, unknown> | null; error: string | null } {
  if (!or.text) {
    return { result: null, error: `OpenRouter empty response (${openRouterChatMeta(or)})` };
  }
  const json = parseJsonFromLlmText(or.text);
  if (!json.result || typeof json.result !== 'object' || Array.isArray(json.result)) {
    const detail = json.error ?? 'No JSON object in OpenRouter response';
    return { result: null, error: `${detail} (${openRouterChatMeta(or)})` };
  }
  return { result: json.result as Record<string, unknown>, error: null };
}

function modelForAttempt(attempt: number, _lastWasParseError: boolean): string {
  const fallback = visionFallbackModel();
  if (attempt >= 2 && fallback) return fallback;
  return visionModel();
}

export type CallReceiptLlmOptions = {
  maxAttempts?: number;
  /** Stop starting new attempts at or after this timestamp (ms). */
  deadlineMs?: number;
};

export async function callReceiptLlm(
  supabase: SupabaseClient,
  prompt: string,
  imageUrl?: string | null,
  options?: CallReceiptLlmOptions,
): Promise<{ result: Record<string, unknown> | null; error: string | null }> {
  let messageContent: string | Array<Record<string, unknown>> = prompt;
  if (imageUrl) {
    const inline = await fetchImageInlineData(imageUrl);
    if (!inline) {
      return { result: null, error: 'OpenRouter: failed to fetch image from URL' };
    }
    messageContent = [
      { type: 'text', text: prompt },
      { type: 'image_url', image_url: { url: inlineImageToDataUrl(inline.mimeType, inline.data) } },
    ];
  }

  const maxAttempts = options?.maxAttempts ?? ocrLlmMaxAttempts();
  let lastError: string | null = null;
  let lastWasParseError = false;

  for (let attempt = 0; attempt < maxAttempts; attempt++) {
    if (options?.deadlineMs != null && Date.now() >= options.deadlineMs) {
      lastError = lastError ?? 'LLM receipt OCR skipped: request time budget exhausted';
      break;
    }
    if (attempt > 0) {
      await sleep(Math.min(4_000, 600 * attempt));
    }

    const model = modelForAttempt(attempt, lastWasParseError);
    const useJsonMode = !(attempt === maxAttempts - 1 && lastWasParseError);
    try {
      const or = await callOpenRouterChat(supabase, {
        model,
        messages: [
          {
            role: 'system',
            content: 'You are a receipt OCR API. Reply with a single valid JSON object only.',
          },
          { role: 'user', content: messageContent },
        ],
        max_tokens: RECEIPT_VISION_MAX_TOKENS,
        temperature: 0,
        thinking_level: 'minimal',
        json: useJsonMode,
      });
      const parsed = parseReceiptLlmObject(or);
      if (parsed.result) {
        return parsed;
      }
      lastError = parsed.error;
      lastWasParseError = Boolean(
        parsed.error &&
          (parsed.error.includes('JSON parse') || parsed.error.includes('No JSON')),
      );
    } catch (e) {
      const err = e as { message?: string };
      lastError = err?.message || String(e);
      lastWasParseError = false;
    }
  }

  return { result: null, error: lastError ?? 'LLM receipt OCR failed after retries' };
}

export function buildLlmPrompt(
  basePrompt: string,
  saleSectionOcr: string,
  candidateBlock: string,
): string {
  return [
    basePrompt,
    '\n# RUNTIME CONTEXT\n',
    '## RECEIPT OCR TEXT (from image OCR — primary evidence)\n',
    saleSectionOcr || '(empty)',
    '\n## CANDIDATE_PRODUCTS (allow-list subset — use ONLY these product_id values)\n',
    candidateBlock || '[]',
    '\nReturn STRICT JSON matching the schema above. No markdown fences.',
  ].join('\n');
}
