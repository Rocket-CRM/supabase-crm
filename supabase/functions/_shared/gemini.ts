import type { SupabaseClient } from 'https://esm.sh/@supabase/supabase-js@2.38.4';

export const GEMINI_DEFAULT_MODEL = 'gemini-3.8-flash';
export const GEMINI_API_BASE = 'https://generativelanguage.googleapis.com/v1beta';

export type GeminiRole = 'user' | 'model';

export interface GeminiContentPart {
  text?: string;
  inlineData?: { mimeType: string; data: string };
  thought?: boolean;
}

export interface GeminiMessage {
  role: GeminiRole;
  parts: GeminiContentPart[];
}

export type GeminiThinkingLevel = 'minimal' | 'low' | 'medium' | 'high';

export interface GeminiGenerateOptions {
  contents: string | GeminiMessage[];
  model?: string;
  systemInstruction?: string;
  temperature?: number;
  maxOutputTokens?: number;
  /** Force JSON output — see https://ai.google.dev/gemini-api/docs/generate-content/structured-output */
  responseMimeType?: string;
  responseSchema?: Record<string, unknown>;
  /**
   * Legacy numeric budget (Gemini 2.5). Prefer `thinkingLevel` for Gemini 3.x —
   * `thinkingBudget: 0` returns 400 on Gemini 3.6/3.7/3.8 Flash.
   */
  thinkingBudget?: number;
  /** Gemini 3.x thinking control. Use `minimal` for short JSON OCR. */
  thinkingLevel?: GeminiThinkingLevel;
  apiKey?: string;
}

export interface GeminiGenerateResult {
  text: string;
  model: string;
  finishReason: string | null;
  thoughtsTokenCount: number | null;
  blockReason: string | null;
  usage: {
    promptTokenCount?: number;
    candidatesTokenCount?: number;
    totalTokenCount?: number;
  };
  raw: unknown;
}

let cachedKey: string | null = null;

function normalizeContents(contents: string | GeminiMessage[]): GeminiMessage[] {
  if (typeof contents === 'string') {
    return [{ role: 'user', parts: [{ text: contents }] }];
  }
  return contents;
}

/** Extract visible (non-thought) text from a Gemini generateContent response. */
export function extractGeminiText(raw: unknown): string {
  const response = raw as {
    candidates?: Array<{
      content?: { parts?: Array<{ text?: string; thought?: boolean }> };
    }>;
  };
  const parts = response?.candidates?.[0]?.content?.parts ?? [];
  const visible = parts.filter((p) => !p.thought).map((p) => p.text ?? '').join('').trim();
  if (visible) return visible;
  // Fallback: some responses omit thought flag on the only text part
  return parts.map((p) => p.text ?? '').join('').trim();
}

function defaultThinkingBudget(): number {
  const env = Deno.env.get('GEMINI_THINKING_BUDGET');
  if (env === undefined || env === '') return 0;
  const n = parseInt(env, 10);
  return Number.isFinite(n) ? n : 0;
}

function defaultThinkingLevel(): GeminiThinkingLevel {
  const env = (Deno.env.get('GEMINI_THINKING_LEVEL') || '').toLowerCase().trim();
  if (env === 'minimal' || env === 'low' || env === 'medium' || env === 'high') return env;
  return 'minimal';
}

/** Gemini 3.x prefers thinking_level; numeric thinking_budget: 0 is invalid on 3.x Flash. */
function usesThinkingLevel(model: string): boolean {
  return /gemini-3/i.test(model);
}

/** 3.7+ Flash rejects MINIMAL (400). Lowest valid OCR setting is LOW. */
function coerceThinkingLevel(model: string, level: GeminiThinkingLevel): GeminiThinkingLevel {
  if (/gemini-3\.[7-9]/i.test(model) && level === 'minimal') return 'low';
  return level;
}

function buildThinkingConfig(
  model: string,
  options: Pick<GeminiGenerateOptions, 'thinkingBudget' | 'thinkingLevel'>,
): Record<string, unknown> {
  if (usesThinkingLevel(model)) {
    const requested = options.thinkingLevel ?? defaultThinkingLevel();
    return { thinkingLevel: coerceThinkingLevel(model, requested) };
  }
  return { thinkingBudget: options.thinkingBudget ?? defaultThinkingBudget() };
}

export async function getGeminiApiKey(supabase: SupabaseClient): Promise<string> {
  if (cachedKey) return cachedKey;

  const envKey = Deno.env.get('GEMINI_API_KEY');
  if (envKey) {
    cachedKey = envKey;
    return cachedKey;
  }

  const { data, error } = await supabase.rpc('internal_knowledge_runtime_secret', {
    p_name: 'gemini_api_key',
  });
  if (error || !data) {
    throw new Error(`Failed to fetch gemini_api_key: ${error?.message ?? 'empty'}`);
  }

  cachedKey = data as string;
  return cachedKey;
}

export async function callGemini(
  supabase: SupabaseClient,
  options: GeminiGenerateOptions,
): Promise<GeminiGenerateResult> {
  const model = options.model ?? GEMINI_DEFAULT_MODEL;
  const apiKey = options.apiKey ?? await getGeminiApiKey(supabase);

  const body: Record<string, unknown> = {
    contents: normalizeContents(options.contents),
  };

  if (options.systemInstruction) {
    body.systemInstruction = {
      parts: [{ text: options.systemInstruction }],
    };
  }

  const generationConfig: Record<string, unknown> = {};
  if (options.temperature !== undefined) {
    generationConfig.temperature = options.temperature;
  }
  if (options.maxOutputTokens !== undefined) {
    generationConfig.maxOutputTokens = options.maxOutputTokens;
  }
  if (options.responseMimeType) {
    generationConfig.responseMimeType = options.responseMimeType;
  }
  if (options.responseSchema) {
    generationConfig.responseSchema = options.responseSchema;
  }

  generationConfig.thinkingConfig = buildThinkingConfig(model, options);

  body.generationConfig = generationConfig;

  const url = `${GEMINI_API_BASE}/models/${model}:generateContent`;

  const response = await fetch(url, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      'x-goog-api-key': apiKey,
    },
    body: JSON.stringify(body),
  });

  const raw = await response.json().catch(() => ({}));

  if (!response.ok) {
    const message = (raw as { error?: { message?: string } })?.error?.message ??
      JSON.stringify(raw);
    throw new Error(`Gemini ${response.status}: ${message}`);
  }

  const typed = raw as {
    candidates?: Array<{ finishReason?: string }>;
    promptFeedback?: { blockReason?: string };
    usageMetadata?: {
      promptTokenCount?: number;
      candidatesTokenCount?: number;
      totalTokenCount?: number;
      thoughtsTokenCount?: number;
    };
  };

  return {
    text: extractGeminiText(raw),
    model,
    finishReason: typed.candidates?.[0]?.finishReason ?? null,
    thoughtsTokenCount: typed.usageMetadata?.thoughtsTokenCount ?? null,
    blockReason: typed.promptFeedback?.blockReason ?? null,
    usage: typed.usageMetadata ?? {},
    raw,
  };
}
