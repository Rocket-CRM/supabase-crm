import type { SupabaseClient } from 'https://esm.sh/@supabase/supabase-js@2.38.4';
import type { ImageInput, UploadRequest } from './types.ts';

export const corsHeaders = {
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Headers':
    'authorization, x-client-info, apikey, content-type, x-merchant-code, x-ocr-eval-secret',
};

export function log(msg: string) {
  console.log(`[${new Date().toISOString()}] [channel-product-receipt] ${msg}`);
}

export function jsonResponse(body: unknown, status = 200) {
  return new Response(JSON.stringify(body), {
    status,
    headers: { ...corsHeaders, 'Content-Type': 'application/json' },
  });
}

export function stripBase64Prefix(base64: string): string {
  return base64.replace(/^data:image\/\w+;base64,/, '');
}

export function parseJsonFromText(text: string): Record<string, unknown> | null {
  const start = text.indexOf('{');
  const end = text.lastIndexOf('}');
  if (start === -1 || end === -1) return null;
  try {
    const parsed = JSON.parse(text.substring(start, end + 1));
    return Array.isArray(parsed) ? (parsed[0] as Record<string, unknown>) : parsed;
  } catch {
    return null;
  }
}

/** Heuristic: pull likely product name lines from Roboflow sale OCR block */
export function parseLineNamesFromOcr(ocrText: string): string[] {
  if (!ocrText?.trim()) return [];
  const seen = new Set<string>();
  const names: string[] = [];
  for (const raw of ocrText.split(/\n+/)) {
    const line = raw.trim();
    if (line.length < 2) continue;
    if (/^[\d\s.,\-+฿$€£¥%]+$/.test(line)) continue;
    if (/^(total|subtotal|vat|tax|discount|ส่วนลด|รวม|ยอด|เงินสด|change)/i.test(line)) continue;
    const key = line.toLowerCase();
    if (!seen.has(key)) {
      seen.add(key);
      names.push(line);
    }
  }
  return names.slice(0, 50);
}

export function buildCandidateBlock(retrieveLines: Array<{
  line_name: string;
  exact_match: { id: string; name: string } | null;
  candidates: Array<{ id: string; name: string; similarity: number }>;
}>): string {
  const all: Array<{ product_id: string; name: string; for_line?: string }> = [];
  const seen = new Set<string>();
  for (const row of retrieveLines) {
    const push = (id: string, name: string, forLine?: string) => {
      if (seen.has(id)) return;
      seen.add(id);
      all.push({ product_id: id, name, ...(forLine ? { for_line: forLine } : {}) });
    };
    if (row.exact_match) push(row.exact_match.id, row.exact_match.name, row.line_name);
    for (const c of row.candidates ?? []) push(c.id, c.name, row.line_name);
  }
  return JSON.stringify(all, null, 2);
}

export function isHttpUrl(value: string): boolean {
  return /^https?:\/\//i.test(value.trim());
}

export function normalizeImageInputs(body: UploadRequest): ImageInput[] {
  const out: ImageInput[] = [];
  for (const url of body.image_urls ?? []) {
    const trimmed = url?.trim();
    if (trimmed) out.push({ url: trimmed });
  }
  return out;
}

export async function resolveImageUrl(
  supabase: SupabaseClient,
  input: ImageInput,
  merchantId: string,
  batchId: string,
  index: number,
): Promise<{ url: string | null; error: string | null }> {
  if (input.url && isHttpUrl(input.url)) {
    return { url: input.url.trim(), error: null };
  }
  if (input.base64) {
    try {
      const base64Data = stripBase64Prefix(input.base64);
      const binaryStr = atob(base64Data);
      const bytes = new Uint8Array(binaryStr.length);
      for (let i = 0; i < binaryStr.length; i++) bytes[i] = binaryStr.charCodeAt(i);
      const path = `receipts/${merchantId}/${batchId}/${index}.jpg`;
      const { error } = await supabase.storage.from('images').upload(path, bytes, {
        contentType: 'image/jpeg',
        upsert: true,
      });
      if (error) return { url: null, error: error.message };
      const { data: urlData } = supabase.storage.from('images').getPublicUrl(path);
      return { url: urlData.publicUrl, error: null };
    } catch (e) {
      return { url: null, error: String(e) };
    }
  }
  return { url: null, error: 'image input must be http(s) url or base64' };
}
