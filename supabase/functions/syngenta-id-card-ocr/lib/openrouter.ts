import type { SupabaseClient } from "https://esm.sh/@supabase/supabase-js@2.45.0";
import {
  executeWithOpenRouterKeys,
  getPreferredOpenRouterApiKey,
  redactOpenRouterSecrets,
  resolveOpenRouterKeys,
} from "../../_shared/openrouter-keys.ts";

// Same OpenRouter account/key pool as FuturePark receipt OCR (_shared/openrouter.ts).
export const OPENROUTER_DEFAULT_MODEL = "google/gemini-2.5-flash-lite";
const OPENROUTER_CHAT_URL = "https://openrouter.ai/api/v1/chat/completions";
const TIMEOUT_MS = 45_000;

export interface OpenRouterVisionOptions {
  prompt: string;
  image: { mimeType: string; data: string };
  model?: string;
  temperature?: number;
  maxTokens?: number;
  apiKey?: string;
}

export interface OpenRouterResult {
  text: string;
  model: string;
}

export async function getOpenRouterApiKey(
  supabase: SupabaseClient,
): Promise<string> {
  return await getPreferredOpenRouterApiKey(supabase as never);
}

export async function callOpenRouterVision(
  supabase: SupabaseClient,
  options: OpenRouterVisionOptions,
): Promise<OpenRouterResult> {
  const model = options.model ?? OPENROUTER_DEFAULT_MODEL;
  const extraKeys = options.apiKey
    ? [{ source: "explicit", key: options.apiKey }]
    : [];
  const keys = await resolveOpenRouterKeys(supabase as never, {
    extraKeys,
    useCache: extraKeys.length === 0,
  });

  const body: Record<string, unknown> = {
    model,
    messages: [
      {
        role: "user",
        content: [
          { type: "text", text: options.prompt },
          {
            type: "image_url",
            image_url: {
              url: `data:${options.image.mimeType};base64,${options.image.data}`,
            },
          },
        ],
      },
    ],
  };
  if (options.temperature !== undefined) body.temperature = options.temperature;
  if (options.maxTokens !== undefined) body.max_tokens = options.maxTokens;

  const posted = await executeWithOpenRouterKeys(keys, async (row) => {
    const controller = new AbortController();
    const timeoutId = setTimeout(() => controller.abort(), TIMEOUT_MS);
    let response: Response;
    try {
      response = await fetch(OPENROUTER_CHAT_URL, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Authorization: `Bearer ${row.key}`,
          "X-Title": "Syngenta ID card OCR",
        },
        body: JSON.stringify(body),
        signal: controller.signal,
      });
    } catch (err) {
      if (err instanceof Error && err.name === "AbortError") {
        throw new Error(`OpenRouter timeout after ${TIMEOUT_MS / 1000}s`);
      }
      throw err;
    } finally {
      clearTimeout(timeoutId);
    }

    const text = await response.text();
    let json: unknown = null;
    try {
      json = JSON.parse(text);
    } catch {
      json = null;
    }
    return { ok: response.ok, status: response.status, json, text };
  });

  const raw = (posted.json ?? {}) as {
    model?: string;
    choices?: Array<{ message?: { content?: string } }>;
    error?: { message?: string };
  };

  if (!posted.ok) {
    throw new Error(
      `OpenRouter ${posted.status}: ${
        redactOpenRouterSecrets(raw.error?.message ?? posted.text, keys)
      }`,
    );
  }

  return {
    text: String(raw.choices?.[0]?.message?.content ?? "").trim(),
    model: raw.model ?? model,
  };
}
