// syngenta-id-card-ocr: Structured Thai ID extraction with multi-provider failover
// Keeps ParsedIdCardData contract identical for drop-in FE autofill.

import { createClient } from "https://esm.sh/@supabase/supabase-js@2.45.0";
import { callGemini } from "./lib/gemini.ts";
import { callOpenRouterVision } from "./lib/openrouter.ts";
import {
  parseThaiIdCardResponse,
  type ParsedIdCardData,
} from "./lib/parse-thai-id-card.ts";

const corsHeaders = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Headers":
    "authorization, x-client-info, apikey, content-type",
};

const TIMEOUT_MS = 45_000;

const THAI_ID_JSON_PROMPT = `Extract the Thai national ID card fields from this photo and return ONLY a single valid JSON object (no markdown fences, no commentary).

Required JSON keys:
{
  "idNumber": "13 digits without spaces or dashes",
  "thaiPrefix": "Thai title prefix e.g. นาย, นาง, นางสาว, น.ส., ด.ช., ด.ญ.",
  "thaiFirstName": "Thai first name WITHOUT title prefix",
  "thaiLastName": "Thai last name",
  "houseNo": "House number, moo/หมู่ที่, trok, soi, road before ต./ตำบล/แขวง/อ./อำเภอ/เขต/จ./จังหวัด",
  "subdistrict": "Subdistrict name WITHOUT ต., ตำบล, or แขวง prefix",
  "district": "District name WITHOUT อ., อำเภอ, or เขต prefix",
  "province": "Province name WITHOUT จ. or จังหวัด prefix (use กรุงเทพมหานคร for Bangkok)",
  "birthDate": "Buddhist Era YYYYMMDD (8 digits; if only AD year is shown, add 543; use 00 if day or month is missing)"
}

Rules:
- Read the Thai name ("ชื่อตัวและชื่อสกุล") carefully even if the blue field label is faint, blurred, or partly covered.
- NEVER include นาย, นาง, นางสาว, น.ส., ด.ช., or ด.ญ. inside "thaiFirstName".
- NEVER split "นางสาว" into "นาง" + "สาว" inside "thaiFirstName".
- Put street, house number, หมู่ที่, ซอย, ถนน into "houseNo" (e.g. "40 หมู่ที่ 8").
- Use "" for any unreadable or missing field; never invent or guess data.`;

interface ActionResult<T = unknown> {
  success: boolean;
  error?: string;
  data?: T;
}

interface RequestBody {
  fileBase64?: string;
}

function jsonResponse(
  body: ActionResult<ParsedIdCardData>,
  status = 200,
): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { ...corsHeaders, "Content-Type": "application/json" },
  });
}

function normalizeImageInput(fileBase64: string): {
  mimeType: string;
  data: string;
} | { error: string } {
  if (fileBase64.length > 3.5 * 1024 * 1024) {
    return {
      error:
        "Image payload is too large for OCR. Please use a smaller or clearer photo.",
    };
  }

  if (fileBase64.startsWith("data:")) {
    const match = fileBase64.match(
      /^data:([^;]+);base64,([\s\S]+)$/,
    );
    if (!match || match[2].trim().length < 100) {
      return { error: "Image data is empty or too small." };
    }
    return { mimeType: match[1] || "image/jpeg", data: match[2].trim() };
  }

  const stripped = fileBase64.trim();
  if (stripped.length < 100) {
    return { error: "Image data is empty or too small." };
  }
  return { mimeType: "image/jpeg", data: stripped };
}

const GEMINI_VISION_MODELS = [
  "gemini-2.5-flash",
  "gemini-2.0-flash",
];

async function callOpenAIVision(
  supabase: ReturnType<typeof createClient>,
  image: { mimeType: string; data: string },
): Promise<string> {
  const { data, error } = await supabase.rpc("internal_knowledge_runtime_secret", {
    p_name: "openai_api_key",
  });
  if (error || !data) {
    throw new Error(`Failed to fetch openai_api_key: ${error?.message ?? "empty"}`);
  }

  const models = ["gpt-4o-mini", "gpt-4.1-mini"];
  let lastError = "OpenAI OCR failed";
  for (const model of models) {
    const controller = new AbortController();
    const timeoutId = setTimeout(() => controller.abort(), TIMEOUT_MS);
    let response: Response;
    try {
      response = await fetch("https://api.openai.com/v1/chat/completions", {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Authorization: `Bearer ${data as string}`,
        },
        body: JSON.stringify({
          model,
          temperature: 0.1,
          max_tokens: 1500,
          messages: [
            {
              role: "user",
              content: [
                { type: "text", text: THAI_ID_JSON_PROMPT },
                {
                  type: "image_url",
                  image_url: {
                    url: `data:${image.mimeType};base64,${image.data}`,
                  },
                },
              ],
            },
          ],
        }),
        signal: controller.signal,
      });
    } catch (err) {
      if (err instanceof Error && err.name === "AbortError") {
        lastError = `OpenAI timeout after ${TIMEOUT_MS / 1000}s`;
        continue;
      }
      throw err;
    } finally {
      clearTimeout(timeoutId);
    }

    const raw = await response.json().catch(() => ({})) as {
      choices?: Array<{ message?: { content?: string } }>;
      error?: { message?: string };
    };
    if (response.ok) {
      return String(raw.choices?.[0]?.message?.content ?? "").trim();
    }
    lastError = `OpenAI ${response.status}: ${raw.error?.message ?? JSON.stringify(raw)}`;
    if (/model|not found|does not exist/i.test(lastError)) continue;
    throw new Error(lastError);
  }
  throw new Error(lastError);
}

const CLAUDE_HAIKU_MODEL = "claude-haiku-4-5";

async function callClaudeHaikuVision(
  image: { mimeType: string; data: string },
  apiKey: string,
): Promise<string> {
  const controller = new AbortController();
  const timeoutId = setTimeout(() => controller.abort(), TIMEOUT_MS);
  let response: Response;
  try {
    response = await fetch("https://api.anthropic.com/v1/messages", {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "anthropic-version": "2023-06-01",
        "x-api-key": apiKey,
      },
      body: JSON.stringify({
        model: CLAUDE_HAIKU_MODEL,
        max_tokens: 1500,
        messages: [
          {
            role: "user",
            content: [
              {
                type: "image",
                source: {
                  type: "base64",
                  media_type: image.mimeType,
                  data: image.data,
                },
              },
              { type: "text", text: THAI_ID_JSON_PROMPT },
            ],
          },
        ],
      }),
      signal: controller.signal,
    });
  } catch (err) {
    if (err instanceof Error && err.name === "AbortError") {
      throw new Error(`Claude timeout after ${TIMEOUT_MS / 1000}s`);
    }
    throw err;
  } finally {
    clearTimeout(timeoutId);
  }

  const raw = await response.json().catch(() => ({})) as {
    content?: Array<{ text?: string }>;
    error?: { message?: string; type?: string };
  };
  if (!response.ok) {
    throw new Error(
      `Claude ${response.status} ${raw.error?.type ?? ""}: ${raw.error?.message ?? JSON.stringify(raw)}`.trim(),
    );
  }
  return String(raw.content?.[0]?.text ?? "").trim();
}

async function readIdCardText(
  supabase: ReturnType<typeof createClient>,
  image: { mimeType: string; data: string },
): Promise<{ text: string; provider: string }> {
  const failures: string[] = [];

  const providers: Array<{ name: string; run: () => Promise<string> }> = [];

  const dedicatedOpenRouterKey = Deno.env.get("SYNGENTA_ID_OCR_OPENROUTER_API_KEY");
  if (dedicatedOpenRouterKey) {
    providers.push({
      name: "openrouter-dedicated",
      run: async () => {
        const result = await callOpenRouterVision(supabase, {
          prompt: THAI_ID_JSON_PROMPT,
          image,
          temperature: 0.1,
          maxTokens: 1500,
          apiKey: dedicatedOpenRouterKey,
        });
        return result.text;
      },
    });
  }

  providers.push({
    name: "openrouter-shared",
    run: async () => {
      const result = await callOpenRouterVision(supabase, {
        prompt: THAI_ID_JSON_PROMPT,
        image,
        temperature: 0.1,
        maxTokens: 1500,
      });
      return result.text;
    },
  });

  for (const model of GEMINI_VISION_MODELS) {
    providers.push({
      name: `gemini:${model}`,
      run: async () => {
        const result = await callGemini(supabase, {
          model,
          temperature: 0.1,
          maxOutputTokens: 1500,
          contents: [
            {
              role: "user",
              parts: [
                { text: THAI_ID_JSON_PROMPT },
                { inlineData: { mimeType: image.mimeType, data: image.data } },
              ],
            },
          ],
        });
        return result.text;
      },
    });
  }

  providers.push({
    name: "openai",
    run: () => callOpenAIVision(supabase, image),
  });

  const anthropicKey = Deno.env.get("ANTHROPIC_X_API_KEY");
  if (anthropicKey) {
    providers.push({
      name: "anthropic",
      run: () => callClaudeHaikuVision(image, anthropicKey),
    });
  }

  for (const provider of providers) {
    try {
      const text = await provider.run();
      if (text) {
        return { text, provider: provider.name };
      }
      failures.push(`${provider.name}: empty response`);
      console.warn("syngenta-id-card-ocr provider failed, trying next", {
        provider: provider.name,
        error: "empty response",
      });
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      failures.push(`${provider.name}: ${msg}`);
      console.warn("syngenta-id-card-ocr provider failed, trying next", {
        provider: provider.name,
        error: msg,
      });
    }
  }

  throw new Error(failures.join(" | ") || "All OCR providers failed");
}

Deno.serve(async (req: Request) => {
  if (req.method === "OPTIONS") {
    return new Response("ok", { headers: corsHeaders });
  }

  if (req.method !== "POST") {
    return jsonResponse({ success: false, error: "POST only" }, 405);
  }

  try {
    const contentType = req.headers.get("content-type") ?? "";
    let fileBase64 = "";

    if (contentType.includes("application/json")) {
      const body = (await req.json().catch(() => null)) as RequestBody | string | null;
      if (typeof body === "string") {
        fileBase64 = body;
      } else if (body && typeof body === "object") {
        fileBase64 = body.fileBase64 ?? "";
      }
    } else {
      // Bare string body (data URI or base64)
      fileBase64 = (await req.text()).trim();
    }

    if (!fileBase64) {
      return jsonResponse(
        { success: false, error: "fileBase64 is required" },
        400,
      );
    }

    const normalized = normalizeImageInput(fileBase64);
    if ("error" in normalized) {
      return jsonResponse({ success: false, error: normalized.error }, 400);
    }

    const supabaseUrl = Deno.env.get("SUPABASE_URL");
    const serviceRoleKey = Deno.env.get("SUPABASE_SERVICE_ROLE_KEY");
    if (!supabaseUrl || !serviceRoleKey) {
      return jsonResponse(
        { success: false, error: "Missing Supabase runtime env" },
        500,
      );
    }

    const supabase = createClient(supabaseUrl, serviceRoleKey, {
      auth: { persistSession: false, autoRefreshToken: false },
    });

    const { text, provider } = await readIdCardText(supabase, normalized);

    if (!text) {
      return jsonResponse({
        success: false,
        error: "OCR returned no text.",
      });
    }

    const { parsed, mode } = parseThaiIdCardResponse(text);
    const flags = {
      provider,
      mode,
      hasId: !!parsed.idNumber,
      hasFirstName: !!parsed.thaiFirstName,
      hasLastName: !!parsed.thaiLastName,
      hasDob: !!parsed.birthDate,
      hasAddress: !!(
        parsed.houseNo ||
        parsed.subdistrict ||
        parsed.district ||
        parsed.province
      ),
    };

    if (!parsed.idNumber && !parsed.thaiFirstName && !parsed.birthDate) {
      console.warn("syngenta-id-card-ocr parse failed", flags);
      return jsonResponse({
        success: false,
        error:
          "Could not extract ID card fields from the photo. Please try a clearer image.",
      });
    }

    if (!parsed.thaiFirstName || !parsed.thaiLastName) {
      console.warn("syngenta-id-card-ocr partial parse (missing name)", flags);
    } else {
      console.info("syngenta-id-card-ocr parsed", flags);
    }

    return jsonResponse({ success: true, data: parsed });
  } catch (err) {
    console.error("syngenta-id-card-ocr error", err);
    return jsonResponse(
      {
        success: false,
        error: err instanceof Error ? err.message : String(err),
      },
      500,
    );
  }
});
