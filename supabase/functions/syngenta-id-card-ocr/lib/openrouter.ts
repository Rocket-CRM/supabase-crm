import type { SupabaseClient } from "https://esm.sh/@supabase/supabase-js@2.45.0";

// Same OpenRouter account/key as FuturePark receipt OCR (_shared/openrouter.ts).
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

let cachedKey: string | null = null;

export async function getOpenRouterApiKey(
  supabase: SupabaseClient,
): Promise<string> {
  if (cachedKey) return cachedKey;

  const envKey = Deno.env.get("OPENROUTER_API_KEY");
  if (envKey) {
    cachedKey = envKey;
    return cachedKey;
  }

  const { data, error } = await supabase.rpc("internal_knowledge_runtime_secret", {
    p_name: "openrouter_api_key",
  });
  if (error || !data) {
    throw new Error(
      `Failed to fetch openrouter_api_key: ${error?.message ?? "empty"}`,
    );
  }

  cachedKey = data as string;
  return cachedKey;
}

export async function callOpenRouterVision(
  supabase: SupabaseClient,
  options: OpenRouterVisionOptions,
): Promise<OpenRouterResult> {
  const model = options.model ?? OPENROUTER_DEFAULT_MODEL;
  const apiKey = options.apiKey ?? await getOpenRouterApiKey(supabase);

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

  const controller = new AbortController();
  const timeoutId = setTimeout(() => controller.abort(), TIMEOUT_MS);
  let response: Response;
  try {
    response = await fetch(OPENROUTER_CHAT_URL, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Authorization: `Bearer ${apiKey}`,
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

  const raw = await response.json().catch(() => ({})) as {
    model?: string;
    choices?: Array<{ message?: { content?: string } }>;
    error?: { message?: string };
  };

  if (!response.ok) {
    throw new Error(
      `OpenRouter ${response.status}: ${raw.error?.message ?? JSON.stringify(raw)}`,
    );
  }

  return {
    text: String(raw.choices?.[0]?.message?.content ?? "").trim(),
    model: raw.model ?? model,
  };
}
