/** Parse JSON object/array from LLM text (Claude prose, Gemini JSON mode, markdown fences). */
export function parseJsonFromLlmText(content: string): {
  result: any | null;
  error: string | null;
  raw: string;
} {
  const trimmed = (content ?? '').trim();
  if (!trimmed) {
    return { result: null, error: 'Empty LLM response', raw: '' };
  }

  const tryParse = (text: string): { result: any | null; error: string | null } => {
    try {
      let extracted = JSON.parse(text);
      if (Array.isArray(extracted)) extracted = extracted[0];
      return { result: extracted, error: null };
    } catch (err: any) {
      return { result: null, error: `JSON parse error: ${err?.message || String(err)}` };
    }
  };

  // Markdown code fence: ```json ... ```
  const fence = trimmed.match(/```(?:json)?\s*([\s\S]*?)```/i);
  if (fence?.[1]) {
    const parsed = tryParse(fence[1].trim());
    if (parsed.result !== null) {
      return { ...parsed, raw: fence[1].trim().substring(0, 500) };
    }
  }

  // Whole string is JSON
  if (trimmed.startsWith('{') || trimmed.startsWith('[')) {
    const parsed = tryParse(trimmed);
    if (parsed.result !== null) {
      return { ...parsed, raw: trimmed.substring(0, 500) };
    }
  }

  // First { ... last } slice (legacy Claude-style prose wrapper)
  const s = trimmed.indexOf('{');
  const e = trimmed.lastIndexOf('}');
  if (s !== -1 && e !== -1 && e > s) {
    const slice = trimmed.substring(s, e + 1);
    const parsed = tryParse(slice);
    if (parsed.result !== null) {
      return { ...parsed, raw: slice.substring(0, 500) };
    }
    return { result: null, error: parsed.error ?? 'No JSON in response', raw: slice.substring(0, 500) };
  }

  return { result: null, error: 'No JSON in response', raw: trimmed.substring(0, 500) };
}
