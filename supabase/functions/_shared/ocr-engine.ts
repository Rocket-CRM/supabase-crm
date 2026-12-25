/**
 * Shared FuturePark OCR engine — single pipeline for receipt-preview-v2 and
 * upload-receipts-auto-preview (store ID → resolve → extract → benchmark).
 * Vision calls go through vision-llm.ts (default provider: Gemini).
 */
import { callVisionLlm, callVisionLlmMultiImage, getProductionLlmConfig, getVisionLlmProvider, isVisionImageError, type LlmConfig, type VisionCallExtras, type VisionInlineImage, type VisionLlmUsage } from './vision-llm.ts';
import {
  formatSubstoreCandidatesBlock,
  fmtResolvedStore,
  pickSiblingByStoreCode,
  brandNameConfidence,
  resolveStoreIdentificationResult,
  STORE_SELECT_WITH_HINTS,
  type ResolvedStore,
} from './store-name-resolution.ts';

export const MIN_CONFIDENCE = 0.40;
export const MAX_BENCHMARK_REFERENCE_IMAGES = 2;
const BANGKOK_OFFSET_MS = 7 * 60 * 60 * 1000;

function log(msg: string) { console.log(`[${new Date().toISOString()}] ${msg}`); }

/** Branch names that identify a mall other than Future Park / Zpell. */
function branchLooksLikeNonFpMall(branchName: string | null | undefined): boolean {
  const s = (branchName ?? '').trim();
  if (!s) return false;
  if (/future\s*park|futurepark|zpell|ฟิวเจอร์\s*พาร์ค|ซเปลล์/i.test(s)) return false;
  return /central\s*world|centralworld|เซ็นทรัลเวิลด์|central\s*westgate|westgate|เซ็นทรัล\s*เวสต์เกต|เซ็นทรัลเวสต์เกต/i.test(s);
}

export async function getPrompts(supabase: any) {
  const [fp, amt, sid, bench, sub] = await Promise.all([
    supabase.rpc('assemble_ocr_prompt', { p_key: 'is_futurepark' }),
    supabase.rpc('assemble_ocr_prompt', { p_key: 'net_amount_extraction' }),
    supabase.from('custom_futureparkocrprompts').select('prompt_text').eq('prompt_key', 'store_identification').maybeSingle(),
    supabase.from('custom_futureparkocrprompts').select('prompt_text').eq('prompt_key', 'receipt_benchmark_verify').maybeSingle(),
    supabase.from('custom_futureparkocrprompts').select('prompt_text').eq('prompt_key', 'store_substore_disambiguation').maybeSingle(),
  ]);
  return {
    futurepark_prompt: fp.data || 'Return JSON: store_name, branch_name, receipt_number, receipt_datetime, payment_method, belongs_to_futurepark. Context: {{store_context}}',
    amount_prompt: amt.data || 'Return JSON: net_amount_after_discount, vat_amount, payment_method, items_count. {{amount_context}}',
    store_id_prompt: sid.data?.prompt_text || 'Look at this receipt image. Return ONLY JSON: {"is_clear": boolean, "clarity_reason": string|null, "store_name": string|null, "store_name_candidates": string[], "branch_name": string|null, "multiple_receipts": boolean, "is_reprint_or_copy": boolean, "reprint_markers": string[], "_confidence": {"store_name": number}}',
    benchmark_prompt: bench.data?.prompt_text || null,
    substore_prompt: sub.data?.prompt_text || null,
  };
}

export async function getStoreByCode(sb: any, mid: string, sc: string): Promise<ResolvedStore | null> {
  // Prefer store_code (canonical). external_ref retained only for legacy prediction_class reads.
  const { data: d1 } = await sb.from('store_master').select(STORE_SELECT_WITH_HINTS).eq('merchant_id', mid).eq('store_code', sc).maybeSingle();
  if (d1) return fmtResolvedStore(d1);
  const { data: d2 } = await sb.from('store_master').select(STORE_SELECT_WITH_HINTS).eq('merchant_id', mid).eq('external_ref', sc).maybeSingle();
  if (d2) return fmtResolvedStore(d2);
  return null;
}

export interface StoreOcrHint {
  receipt_number_example: string | null;
  receipt_number_label: string | null;
  receipt_date_raw_example: string | null;
  receipt_date_standardized_example: string | null;
  net_amount_label: string | null;
  futurepark_text_example: string | null;
}

export async function getStoreOcrHint(sb: any, mid: string, storeCode: string): Promise<StoreOcrHint | null> {
  if (!storeCode) return null;
  const { data } = await sb
    .from('custom_futurepark_store_ocr_hints')
    .select('receipt_number_example, receipt_number_label, receipt_date_raw_example, receipt_date_standardized_example, net_amount_label, futurepark_text_example')
    .eq('merchant_id', mid)
    .eq('store_code', storeCode)
    .single();
  return data || null;
}

// Hint rows are keyed by store_code; also try external_ref for legacy hint rows.
export async function getStoreOcrHintForStore(sb: any, mid: string, store: ResolvedStore | null): Promise<StoreOcrHint | null> {
  if (!store) return null;
  const codes = [store.storeCode, store.externalRef].filter(Boolean) as string[];
  for (const code of codes) {
    const hint = await getStoreOcrHint(sb, mid, code);
    if (hint) return hint;
  }
  return null;
}

// Derive day/month token order from the store hint date pair.
// Returns 'month_first' when the standardized example maps the month to the FIRST raw token,
// 'day_first' when it maps to the middle token, null when the pair is absent or ambiguous
// (e.g. example day == example month) — callers default ambiguous/absent to day-first.
export function deriveHintDateOrder(hint: StoreOcrHint | null | undefined): 'day_first' | 'month_first' | null {
  if (!hint?.receipt_date_raw_example || !hint?.receipt_date_standardized_example) return null;
  const rawTokens = hint.receipt_date_raw_example.match(/\d{1,4}/g);
  if (!rawTokens || rawTokens.length < 2) return null;
  const t1 = parseInt(rawTokens[0], 10);
  const t2 = parseInt(rawTokens[1], 10);
  if (isNaN(t1) || isNaN(t2)) return null;
  // Year-first formats (e.g. 2026-05-01) — month is the middle token, treat as day-last/standard.
  if (rawTokens[0].length === 4 || t1 >= 32) return 'day_first';

  const std = hint.receipt_date_standardized_example.toLowerCase();
  const monthFromName = (() => {
    for (const [name, num] of Object.entries(MONTH_NAME_TO_NUMBER)) {
      if (std.includes(name)) return num;
    }
    return null;
  })();
  const dayMatch = std.match(/\b(\d{1,2})\b/);
  const stdDay = dayMatch ? parseInt(dayMatch[1], 10) : null;
  if (monthFromName === null || stdDay === null) return null;
  if (stdDay === monthFromName) return null; // ambiguous pair — cannot tell which position is month
  if (t1 === monthFromName && t2 === stdDay) return 'month_first';
  if (t1 === stdDay && t2 === monthFromName) return 'day_first';
  return null;
}

export function buildStoreFutureparkHintText(hint: StoreOcrHint): string {
  const parts: string[] = [];
  if (hint.futurepark_text_example) {
    parts.push(`FuturePark receipt indicator text for this store: "${hint.futurepark_text_example}". If this exact phrase, a close OCR variant, or the same Thai/English mall/location wording appears in the header or receipt image, treat it as strong positive evidence that belongs_to_futurepark should be "yes". If it is absent, do not automatically return "no"; continue using all visible receipt evidence.`);
  }
  // receipt_number hint restored 2026-07-06 alongside the receipt-ID-primary duplicate policy.
  if (hint.receipt_number_label) {
    parts.push(`receipt_number_label: "${hint.receipt_number_label}". For this store, the official receipt number is printed beside or directly below the label "${hint.receipt_number_label}" — prefer that value over generic labels (such as "No." or "Receipt No.") when both appear.`);
  }
  if (hint.receipt_number_example) {
    const isNumericHint = /^[\d\-\/]+$/.test(hint.receipt_number_example);
    const fallbackNote = isNumericHint
      ? ` The format is numeric only — do NOT return alphanumeric codes, table references (e.g. T54), session IDs, or codes with letters. If no numeric identifier matching the hint digit count is found, return null.`
      : ` If none matches exactly, still extract the most likely receipt or transaction identifier if one is clearly present on the receipt — do not return null just because the format differs. Leading uppercase letters are easy to misread as similar-looking digits (A→4, C→0, O→0, B→8) — re-examine the receipt image to confirm the first character when the hint starts with a letter.`;
    parts.push(`receipt_number_example: ${hint.receipt_number_example}. Prefer a receipt/transaction number that matches this format.${fallbackNote}`);
  }
  if (hint.receipt_date_raw_example && hint.receipt_date_standardized_example) {
    const order = deriveHintDateOrder(hint);
    const orderNote = order === 'month_first'
      ? ' Date order for this store: MONTH-FIRST (MM/DD) — the first token is the month.'
      : order === 'day_first'
        ? ' Date order for this store: DAY-FIRST (DD/MM).'
        : ' Date order for this store: ambiguous from the example — default to DAY-FIRST (DD/MM).';
    parts.push(`Date format example (year shown is a sample only — extract the ACTUAL year from the receipt): "${hint.receipt_date_raw_example}" → interpreted as "${hint.receipt_date_standardized_example}".${orderNote}`);
  }
  if (parts.length === 0) return '';
  return `\n\n--- Store-specific OCR hints ---\n${parts.join('\n')}`;
}

export function buildStoreAmountHintText(hint: StoreOcrHint): string {
  if (!hint.net_amount_label) return '';
  return `\n\n--- Store-specific OCR hints ---\nNet amount label for this store: "${hint.net_amount_label}"`;
}

export {
  getReceiptDateBangkok,
  getTodayBangkok,
  isReceiptDateInFutureBangkok,
} from './futurepark-same-day-policy.ts';

/** Coerce LLM placeholder strings to null. */
export function nullify(v: any): any {
  if (v === null || v === undefined) return null;
  if (typeof v === 'string' && (v.trim() === '' || v.trim().toLowerCase() === 'null' || v.trim().toLowerCase() === 'undefined' || v.trim().toLowerCase() === 'n/a')) return null;
  return v;
}

export function normalizeReceiptNumber(rn: string | null | undefined): string | null {
  if (!rn) return null;
  const n = String(rn).replace(/[^A-Z0-9]/gi, '').toUpperCase().replace(/O/g, '0');
  return n || null;
}

export type BenchmarkVerdict = 'yes' | 'no' | 'uncertain';

export interface BenchmarkResult {
  checked: boolean;
  missing: boolean;
  store_match: BenchmarkVerdict | null;
  template_match: BenchmarkVerdict | null;
  overall_authenticity: BenchmarkVerdict | null;
  store_reasons: string[];
  template_reasons: string[];
  error: string | null;
  usage?: VisionLlmUsage;
  timing?: CallTimingInfo;
}

export interface CallTimingInfo {
  duration_ms: number;
  provider: string;
  upstream_provider?: string | null;
  model: string;
  fallback_used?: boolean;
  reasoning_tokens?: number | null;
  error?: string | null;
}

type OcrCallKey =
  | 'store_identification'
  | 'substore_disambiguation'
  | 'is_futurepark'
  | 'net_amount_extraction'
  | 'benchmark';

type OcrUsageByCall = Partial<Record<OcrCallKey, VisionLlmUsage>>;
type OcrTimingByCall = Partial<Record<OcrCallKey, CallTimingInfo>> & {
  stage1_ms?: number;
  stage2_ms?: number;
  total_ms?: number;
};

function makeCallTiming(res: {
  provider: string;
  upstream_provider?: string | null;
  model: string;
  duration_ms?: number;
  fallback_used?: boolean;
  usage?: VisionLlmUsage;
  error?: string | null;
}, wallMs: number): CallTimingInfo {
  const reasoning = res.usage?.completion_tokens_details?.reasoning_tokens ?? null;
  return {
    duration_ms: res.duration_ms ?? wallMs,
    provider: res.provider,
    ...(res.upstream_provider ? { upstream_provider: res.upstream_provider } : {}),
    model: res.model,
    ...(res.fallback_used ? { fallback_used: true } : {}),
    ...(reasoning !== null ? { reasoning_tokens: reasoning } : {}),
    ...(res.error ? { error: res.error } : {}),
  };
}

function sumVisionUsages(usages: Array<VisionLlmUsage | undefined | null>): VisionLlmUsage {
  return usages.filter((u): u is VisionLlmUsage => !!u).reduce<VisionLlmUsage>((acc, usage) => {
    const details = usage.prompt_tokens_details;
    return {
      prompt_tokens: (acc.prompt_tokens || 0) + (usage.prompt_tokens || 0),
      completion_tokens: (acc.completion_tokens || 0) + (usage.completion_tokens || 0),
      total_tokens: (acc.total_tokens || 0) + (usage.total_tokens || 0),
      cost: (acc.cost || 0) + (usage.cost || 0),
      cached_tokens: (acc.cached_tokens || 0) + (details?.cached_tokens || 0),
      cache_write_tokens: (acc.cache_write_tokens || 0) + (details?.cache_write_tokens || 0),
    };
  }, { prompt_tokens: 0, completion_tokens: 0, total_tokens: 0, cost: 0, cached_tokens: 0, cache_write_tokens: 0 });
}

function collectUsageByCall(parts: Array<[keyof OcrUsageByCall, VisionLlmUsage | undefined]>): OcrUsageByCall {
  const out: OcrUsageByCall = {};
  for (const [key, usage] of parts) {
    if (usage && Object.keys(usage).length > 0) out[key] = usage;
  }
  return out;
}

function normalizeVerdict(v: any): BenchmarkVerdict | null {
  const s = String(v ?? '').toLowerCase().trim();
  if (s === 'yes' || s === 'no' || s === 'uncertain') return s as BenchmarkVerdict;
  return null;
}

// Call 4: verify the candidate upload against the store's benchmark receipt image(s).
export async function runBenchmarkVerification(
  benchmarkPrompt: string | null,
  claudeKey: string,
  store: ResolvedStore | null,
  candidateImageUrl: string | null,
  sb: any,
  candidateInline?: VisionInlineImage | null,
  llmConfig?: LlmConfig | null,
): Promise<BenchmarkResult> {
  const base: BenchmarkResult = { checked: false, missing: false, store_match: null, template_match: null, overall_authenticity: null, store_reasons: [], template_reasons: [], error: null };
  if (!store) return base;
  if (!store.benchmarkReceipts.length) return { ...base, missing: true };
  // Could not run → checked with no verdict, so the review gate fails it (same as a call error).
  if (!benchmarkPrompt || !candidateImageUrl) return { ...base, checked: true, error: !benchmarkPrompt ? 'benchmark prompt not configured' : 'no candidate image url' };

  const refs = store.benchmarkReceipts.slice(0, MAX_BENCHMARK_REFERENCE_IMAGES);
  const refNote = refs.length > 1
    ? `\n\nNote: images 1-${refs.length} are REFERENCE receipts (all known genuine, same store); the LAST image is the CANDIDATE.`
    : '';
  const preloaded = candidateInline ? { [candidateImageUrl]: candidateInline } : undefined;
  const benchT0 = Date.now();
  const benchRes = await callVisionLlmMultiImage(sb, benchmarkPrompt + refNote, claudeKey, [...refs, candidateImageUrl], undefined, preloaded, llmConfig);
  const timing = makeCallTiming(benchRes, Date.now() - benchT0);
  const { result, error, usage } = benchRes;
  if (error || !result) return { ...base, checked: true, error: error || 'no result', ...(usage ? { usage } : {}), timing };

  const storeMatch = normalizeVerdict(result.store_match);
  const templateMatch = normalizeVerdict(result.template_match);
  let overall = normalizeVerdict(result.overall_authenticity);
  if (!overall) {
    overall = storeMatch === 'yes' && templateMatch === 'yes'
      ? 'yes'
      : (storeMatch === 'no' || templateMatch === 'no') ? 'no' : 'uncertain';
  }
  return {
    checked: true,
    missing: false,
    store_match: storeMatch,
    template_match: templateMatch,
    overall_authenticity: overall,
    store_reasons: Array.isArray(result.store_reasons) ? result.store_reasons.map(String) : [],
    template_reasons: Array.isArray(result.template_reasons) ? result.template_reasons.map(String) : [],
    error: null,
    ...(usage ? { usage } : {}),
    timing,
  };
}

// ─── Oversized image fallback ─────────────────────────────────────────────────
// Claude rejects images with any side >8000px (e.g. 9248px phone panoramas) and the
// extraction silently fails. When the image lives on Supabase Storage, retry through
// the storage render endpoint, which serves a downscaled copy of the same object.
export function downscaledStorageUrl(imageUrl: string, width = 2400): string | null {
  if (!/\/storage\/v1\/object\/(sign|public|authenticated)\//.test(imageUrl)) return null;
  const u = imageUrl.replace('/storage/v1/object/', '/storage/v1/render/image/');
  // format=origin: without it Storage may serve WebP, which would not match the MIME type sent to Gemini.
  return `${u}${u.includes('?') ? '&' : '?'}width=${width}&resize=contain&format=origin`;
}


function isAlphaNumReceiptChar(c: string): boolean {
  return /^[A-Z0-9]$/i.test(c);
}

function receiptCharClass(c: string): 'letter' | 'digit' | 'separator' {
  if (/^[A-Z]$/i.test(c)) return 'letter';
  if (/^\d$/.test(c)) return 'digit';
  return 'separator';
}

export function normalizeReceiptNumberWithHint(actual: any, hintExample: string | null | undefined): string | null {
  if (actual === null || actual === undefined || actual === '') return actual ?? null;
  if (!hintExample) return String(actual);

  const out = String(actual).toUpperCase();
  const hint = String(hintExample).toUpperCase();
  if (out.length !== hint.length) return out;

  const digitToLetter: Record<string, string[]> = {
    '0': ['C', 'O'],
    '1': ['I'],
    '4': ['A'],
    '8': ['B'],
  };
  const letterToDigit: Record<string, string[]> = {
    B: ['8'],
    C: ['0'],
    I: ['1'],
    O: ['0'],
    S: ['8'],
  };

  let changes = 0;
  const chars = out.split('');
  for (let i = 0; i < hint.length; i++) {
    const a = chars[i];
    const h = hint[i];
    const aClass = receiptCharClass(a);
    const hClass = receiptCharClass(h);

    if (hClass === 'separator') {
      if (a !== h) return out;
      continue;
    }
    if (!isAlphaNumReceiptChar(a)) return out;
    if (aClass === hClass) continue;

    if (aClass === 'digit' && hClass === 'letter' && digitToLetter[a]?.includes(h)) {
      chars[i] = h;
      changes++;
    } else if (aClass === 'letter' && hClass === 'digit' && letterToDigit[a]?.includes(h)) {
      chars[i] = h;
      changes++;
    } else {
      return out;
    }
  }

  return changes > 0 && changes <= 3 ? chars.join('') : out;
}

const MONTH_NAME_TO_NUMBER: Record<string, number> = {
  january: 1, jan: 1,
  february: 2, feb: 2,
  march: 3, mar: 3,
  april: 4, apr: 4,
  may: 5,
  june: 6, jun: 6,
  july: 7, jul: 7,
  august: 8, aug: 8,
  september: 9, sep: 9, sept: 9,
  october: 10, oct: 10,
  november: 11, nov: 11,
  december: 12, dec: 12,
};

function monthNameToNumber(name: string | null | undefined): number | null {
  if (!name) return null;
  return MONTH_NAME_TO_NUMBER[name.toLowerCase().trim()] ?? null;
}

function convertYearToken(token: string): number | null {
  const digits = token.replace(/\D/g, '');
  if (!digits) return null;
  const n = parseInt(digits, 10);
  if (isNaN(n)) return null;
  if (digits.length >= 4) {
    if (n >= 2020 && n <= 2030) return n;
    if (n >= 2563 && n <= 2573) return n - 543;
    return null;
  }
  if (n >= 20 && n <= 30) return 2000 + n;
  if (n >= 60 && n <= 75) return 1957 + n;
  return null;
}

function extractNumericDateTokens(raw: string): [string, string, string] | null {
  const cleaned = raw.replace(/\([^)]*\)/g, ' ').replace(/\[[^\]]*\]/g, ' ').trim();
  const isoMatch = cleaned.match(/(?:^|[^\d])(20[2-3]\d)[\/\-.](\d{1,2})[\/\-.](\d{1,2})(?:[^\d]|$)/);
  if (isoMatch) return [isoMatch[1], isoMatch[2], isoMatch[3]];
  const dmyMatch = cleaned.match(/(?:^|[^\d])(\d{1,2})[\/\-.](\d{1,2})[\/\-.](\d{2,4})(?:[^\d]|$)/);
  if (dmyMatch) return [dmyMatch[1], dmyMatch[2], dmyMatch[3]];
  return null;
}

function resolveNumericReceiptDate(raw: string): { year: number; month: number; day: number } | null {
  const tokens = extractNumericDateTokens(raw);
  if (!tokens) return null;
  const [t1, t2, t3] = tokens;
  const month = parseInt(t2, 10);
  if (isNaN(month) || month < 1 || month > 12) return null;

  const y1 = convertYearToken(t1);
  const y3 = convertYearToken(t3);
  const t1Digits = t1.replace(/\D/g, '');
  const t3Digits = t3.replace(/\D/g, '');

  let year: number | null = null;
  let day: number | null = null;

  if (y1 !== null && t1Digits.length >= 4) {
    year = y1;
    day = parseInt(t3, 10);
  } else if (y3 !== null && t3Digits.length >= 4) {
    year = y3;
    day = parseInt(t1, 10);
  } else if (y3 !== null) {
    year = y3;
    day = parseInt(t1, 10);
  } else if (y1 !== null && parseInt(t1Digits, 10) >= 24) {
    year = y1;
    day = parseInt(t3, 10);
  } else {
    return null;
  }

  if (!year || day === null || isNaN(day) || day < 1 || day > 31) return null;
  return { year, month, day };
}

function formatIsoDateParts(parts: { year: number; month: number; day: number }): string {
  return `${parts.year}-${String(parts.month).padStart(2, '0')}-${String(parts.day).padStart(2, '0')}`;
}

type DateReconcileResult = { reconciled: boolean; from?: string; to?: string };

export function reconcileReceiptDatetimeFields(fp: any): DateReconcileResult {
  if (!fp?.receipt_datetime || !fp?._raw_date_from_ocr) return { reconciled: false };

  const parsed = resolveNumericReceiptDate(String(fp._raw_date_from_ocr));
  if (!parsed) return { reconciled: false };

  const middleToken = fp._month_token_from_middle != null ? String(fp._month_token_from_middle).replace(/\D/g, '') : '';
  const middleMonth = middleToken ? parseInt(middleToken, 10) : null;
  if (middleMonth !== null && !isNaN(middleMonth) && middleMonth >= 1 && middleMonth <= 12) {
    parsed.month = middleMonth;
  } else {
    const fromName = monthNameToNumber(fp._month_name);
    if (fromName) parsed.month = fromName;
  }

  const computedDate = formatIsoDateParts(parsed);
  const dtMatch = String(fp.receipt_datetime).match(/^(\d{4}-\d{2}-\d{2})(T[\d:.]+(?:Z|[+-]\d{2}:\d{2})?)?$/);
  if (!dtMatch) return { reconciled: false };

  const outputDate = dtMatch[1];
  const timePart = dtMatch[2] || '';
  if (outputDate === computedDate) return { reconciled: false };

  const outputMonth = parseInt(outputDate.split('-')[1], 10);
  const monthNameMonth = monthNameToNumber(fp._month_name);
  const middleAgreesWithComputed = middleMonth !== null && middleMonth === parsed.month;
  const nameAgreesWithComputed = monthNameMonth !== null && monthNameMonth === parsed.month;
  const middleContradictsOutput = middleMonth !== null && middleMonth !== outputMonth;
  const nameContradictsOutput = monthNameMonth !== null && monthNameMonth !== outputMonth;

  const shouldFix =
    (middleAgreesWithComputed && middleContradictsOutput) ||
    (nameAgreesWithComputed && nameContradictsOutput);

  if (!shouldFix) return { reconciled: false };

  const from = fp.receipt_datetime;
  fp.receipt_datetime = computedDate + timePart;
  if (fp._confidence && typeof fp._confidence.receipt_datetime === 'number' && fp._confidence.receipt_datetime > 0.75) {
    fp._confidence.receipt_datetime = 0.75;
  }
  return { reconciled: true, from, to: fp.receipt_datetime };
}

function getReferenceYearBangkok(): number {
  return new Date(Date.now() + BANGKOK_OFFSET_MS).getUTCFullYear();
}

function resolveExpectedReceiptMonth(fp: any): number | null {
  const middleToken = fp._month_token_from_middle != null ? String(fp._month_token_from_middle).replace(/\D/g, '') : '';
  const middleMonth = middleToken ? parseInt(middleToken, 10) : null;
  if (middleMonth !== null && !isNaN(middleMonth) && middleMonth >= 1 && middleMonth <= 12) return middleMonth;
  return monthNameToNumber(fp._month_name);
}

/** Enforce prompt hard caps deterministically (D2): stale year, assembly month mismatch. */
export function applyReceiptDatetimeConfidenceCaps(fp: any, referenceYear?: number): void {
  if (!fp?._confidence || typeof fp._confidence.receipt_datetime !== 'number') return;
  if (!fp.receipt_datetime) return;

  const dtMatch = String(fp.receipt_datetime).match(/^(\d{4})-(\d{2})-/);
  if (!dtMatch) return;

  let cap = 1.0;
  const refYear = referenceYear ?? getReferenceYearBangkok();
  const year = parseInt(dtMatch[1], 10);
  const isoMonth = parseInt(dtMatch[2], 10);

  if (year !== refYear) cap = Math.min(cap, 0.65);

  const expectedMonth = resolveExpectedReceiptMonth(fp);
  if (expectedMonth !== null && isoMonth !== expectedMonth) cap = Math.min(cap, 0.49);

  if (fp._confidence.receipt_datetime > cap) {
    fp._confidence.receipt_datetime = cap;
  }
}

interface PipelineContext {
  fileId: string;
  storeId: any;               // Call 1 result (store identification + clarity)
  store: ResolvedStore | null; // name-resolved store_master row
  storeMatchConfidence: number | null; // how sure the resolver is of `store`
  benchmark: BenchmarkResult;
  classificationSource?: string | null;
}

export function buildItem(ctx: PipelineContext, fp: any, amt: any, hint?: StoreOcrHint | null, dateReconcile?: DateReconcileResult) {
  const net = amt?.net_amount_after_discount ?? null;
  const isClear = ctx.storeId ? ctx.storeId.is_clear !== false : true;
  const storeConf = ctx.storeMatchConfidence;
  const multipleFromEitherCall = fp?.multiple_receipts === true || ctx.storeId?.multiple_receipts === true;
  const reprintMarkers = Array.isArray(ctx.storeId?.reprint_markers)
    ? ctx.storeId.reprint_markers.filter((m: unknown) => typeof m === 'string' && String(m).trim()).map((m: string) => String(m).trim())
    : [];
  const classificationSource = ctx.store
    ? (ctx.classificationSource || 'llm_store_identification')
    : null;
  const rawRn = normalizeReceiptNumberWithHint(nullify(fp?.receipt_number), hint?.receipt_number_example);
  return {
    fileId: ctx.fileId,
    store_name: nullify(fp?.store_name) || ctx.storeId?.store_name || ctx.store?.storeName || null,
    branch_name: nullify(fp?.branch_name) || ctx.storeId?.branch_name || null,
    belongs_to_futurepark: fp?.belongs_to_futurepark || 'uncertain',
    receipt_number: normalizeReceiptNumber(rawRn),
    receipt_datetime: nullify(fp?.receipt_datetime),
    net_amount_after_discount: typeof net === 'number' ? net : (net ? parseFloat(String(net).replace(/,/g, '')) : null),
    vat_amount: amt?.vat_amount ?? null,
    payment_method: nullify(amt?.payment_method) || nullify(fp?.payment_method) || null,
    items_count: amt?.items_count ?? null,
    multiple_receipts: multipleFromEitherCall,
    is_reprint_or_copy: ctx.storeId?.is_reprint_or_copy === true,
    reprint_markers: reprintMarkers,
    is_clear: isClear,
    clarity_reason: isClear ? null : (ctx.storeId?.clarity_reason || 'Image quality insufficient'),
    // prediction_class = store_code (canonical unique id). external_ref is metadata only.
    prediction_class: ctx.store?.storeCode || null,
    prediction_confidence: ctx.store ? (storeConf ?? 0.5) : null,
    classification_source: classificationSource,
    classification_needs_review: !ctx.store || (storeConf !== null && storeConf < MIN_CONFIDENCE),
    store_resolved: !!ctx.store,
    resolved_store_id: ctx.store?.id || null,
    resolved_store_code: ctx.store?.storeCode || null,
    resolved_store_name: ctx.store?.storeName || null,
    store_master_id: ctx.store?.id || null,
    store_mongo_id: ctx.store?.mongoId ?? null,
    store_external_ref: ctx.store?.externalRef || null,
    store_code: ctx.store?.storeCode || null,
    llm_store_name: ctx.storeId?.brand_candidate || ctx.storeId?.store_name || null,
    benchmark_verification: {
      checked: ctx.benchmark.checked,
      missing: ctx.benchmark.missing,
      store_match: ctx.benchmark.store_match,
      template_match: ctx.benchmark.template_match,
      overall_authenticity: ctx.benchmark.overall_authenticity,
      store_reasons: ctx.benchmark.store_reasons,
      template_reasons: ctx.benchmark.template_reasons,
      error: ctx.benchmark.error,
    },
    // Legacy Roboflow fields kept as empty/null so downstream consumers do not break.
    store_header_ocr: '',
    sale_section_ocr: '',
    store_header: null,
    sale_amount_predictions: null,
    _reasoning: { ...(fp?._reasoning || {}), ...(amt?._reasoning || {}) },
    _confidence: { ...(fp?._confidence || {}), ...(amt?._confidence || {}) },
    _date_debug: {
      raw: fp?._raw_date_from_ocr || null,
      month_token: fp?._month_token_from_middle || null,
      month_name: fp?._month_name || null,
      ...(dateReconcile?.reconciled ? { reconciled: true, reconciled_from: dateReconcile.from, reconciled_to: dateReconcile.to } : {}),
    },
  };
}

// todayDate: Bangkok date string (YYYY-MM-DD) injected in quick/full mode for same-day merchants.
// Pass null for eval mode — no today-anchor should influence historical GT receipts.
//
// Image-only pipeline (Roboflow removed 2026-07-06):
//   Call 1  store identification + clarity  (store_identification prompt)
//   resolve store by name against store_master; Call 1b substore_hints when multi-location brand
//   Call 2  identity extraction             (is_futurepark prompt — receipt_number, datetime, belongs)
//   Call 3  amount extraction               (net_amount_extraction prompt — always runs)
//   Call 4  benchmark verification          (receipt_benchmark_verify prompt, when benchmarks exist)
export async function runOcrOnImage(
  imageUrl: string,
  fileId: string,
  claudeKey: string,
  futureparkPrompt: string,
  amountPrompt: string,
  delayMs = 0,
  sb?: any,
  mid?: string,
  todayDate: string | null = null,
  storeIdPrompt?: string,
  benchmarkPrompt?: string | null,
  substorePrompt?: string | null,
  llmConfig?: LlmConfig | null,
): Promise<{ item: any; error: string | null; debug: any }> {
  const pipelineT0 = Date.now();
  const provider = getVisionLlmProvider();
  llmConfig = llmConfig ?? getProductionLlmConfig();
  const prefersDownscaled = provider === 'gemini' || provider === 'openrouter' || !!llmConfig;
  const d: any = { fileId, vision_llm: llmConfig ? (llmConfig.vision_model.startsWith('direct:') ? 'gemini' : 'openrouter') : provider };
  if (llmConfig) {
    d.llm_config = {
      vision_model: llmConfig.vision_model,
      ...(llmConfig.store_model ? { store_model: llmConfig.store_model } : {}),
      ...(llmConfig.identity_model ? { identity_model: llmConfig.identity_model } : {}),
      ...(llmConfig.amount_model ? { amount_model: llmConfig.amount_model } : {}),
      benchmark_model: llmConfig.benchmark_model || llmConfig.vision_model,
      ...(llmConfig.thinking_level ? { thinking_level: llmConfig.thinking_level } : {}),
      ...(llmConfig.store_thinking_level ? { store_thinking_level: llmConfig.store_thinking_level } : {}),
      ...(llmConfig.identity_thinking_level ? { identity_thinking_level: llmConfig.identity_thinking_level } : {}),
      ...(llmConfig.amount_thinking_level ? { amount_thinking_level: llmConfig.amount_thinking_level } : {}),
      ...(llmConfig.benchmark_thinking_level ? { benchmark_thinking_level: llmConfig.benchmark_thinking_level } : {}),
      ...(llmConfig.fallback_model ? { fallback_model: llmConfig.fallback_model } : {}),
      ...(llmConfig.primary_timeout_ms ? { primary_timeout_ms: llmConfig.primary_timeout_ms } : {}),
      ...(llmConfig.provider ? { provider: llmConfig.provider } : {}),
    };
  }
  const partLlmConfig = (
    cfg: LlmConfig | null | undefined,
    modelOverride?: string,
    thinkingOverride?: LlmConfig['thinking_level'],
    timeoutOverride?: number,
    minMaxTokens?: number,
  ): LlmConfig | null | undefined => {
    if (!cfg) return cfg;
    const model = (modelOverride && modelOverride.trim()) || cfg.vision_model;
    const thinking = thinkingOverride ?? cfg.thinking_level;
    const timeoutMs = timeoutOverride ?? cfg.primary_timeout_ms;
    const maxTokens = minMaxTokens && thinking !== 'none'
      ? Math.max(cfg.max_output_tokens ?? 0, minMaxTokens)
      : cfg.max_output_tokens;
    if (
      model === cfg.vision_model &&
      thinking === cfg.thinking_level &&
      timeoutMs === cfg.primary_timeout_ms &&
      maxTokens === cfg.max_output_tokens
    ) {
      return cfg;
    }
    return {
      ...cfg,
      vision_model: model,
      ...(thinking !== undefined ? { thinking_level: thinking } : {}),
      ...(timeoutMs !== undefined ? { primary_timeout_ms: timeoutMs } : {}),
      ...(maxTokens !== undefined ? { max_output_tokens: maxTokens } : {}),
    };
  };
  const storeLlm = partLlmConfig(
    llmConfig,
    llmConfig?.store_model,
    llmConfig?.store_thinking_level,
    llmConfig?.store_timeout_ms,
    llmConfig?.store_model && llmConfig.store_model.trim() !== llmConfig.vision_model ? 8192 : undefined,
  );
  const identityLlm = partLlmConfig(llmConfig, llmConfig?.identity_model, llmConfig?.identity_thinking_level, llmConfig?.identity_timeout_ms);
  const amountLlm = partLlmConfig(llmConfig, llmConfig?.amount_model, llmConfig?.amount_thinking_level, llmConfig?.amount_timeout_ms);
  const benchmarkLlm = partLlmConfig(llmConfig, llmConfig?.benchmark_model, llmConfig?.benchmark_thinking_level, llmConfig?.benchmark_timeout_ms);
  if (delayMs > 0) await new Promise(r => setTimeout(r, delayMs));
  if (!imageUrl) return { item: null, error: 'no image url for OCR pipeline', debug: d };

  // The vision provider fetches the image URL itself — the worker never holds image bytes.
  // Prefer the storage render endpoint (downscaled copy) to keep provider-side image tokens down.
  let effectiveImageUrl = imageUrl;
  const smallUrl = prefersDownscaled ? downscaledStorageUrl(imageUrl) : null;
  if (smallUrl) {
    effectiveImageUrl = smallUrl;
    d.image_downscaled = true;
  }

  // ── Call 1: store identification + clarity ──
  const stage1T0 = Date.now();
  const storeModelOverride = llmConfig?.store_model?.trim();
  const distinctStoreModel = !!(
    storeModelOverride && llmConfig && storeModelOverride !== llmConfig.vision_model
  );
  const callStoreIdentification = async (cfg: LlmConfig | null | undefined) => {
    const t0 = Date.now();
    try {
      const r = await callVisionLlm(
        sb,
        storeIdPrompt || '{{receipt_image}}',
        claudeKey,
        effectiveImageUrl,
        undefined,
        null,
        cfg,
      );
      return { ...r, duration_ms: r.duration_ms ?? (Date.now() - t0) };
    } catch (e) {
      const reason = e instanceof Error ? e.message : String(e);
      const model = (cfg?.store_model?.trim() || cfg?.vision_model) ?? 'unknown';
      return { result: null, error: reason, raw: null, provider: 'openrouter', model, duration_ms: Date.now() - t0 };
    }
  };
  const isTimeoutOrTransientErr = (err: string | null | undefined): boolean =>
    !!err && /timeout|abort|429|5\d\d|empty response/i.test(err);

  let sidR = await callStoreIdentification(storeLlm);
  if (isVisionImageError(sidR.error) && effectiveImageUrl === imageUrl) {
    const retryUrl = downscaledStorageUrl(imageUrl);
    if (retryUrl) {
      log(`${fileId}: vision LLM rejected image on store-ID call (${sidR.error}) — retrying with downscaled storage URL`);
      d.image_downscale_retry = true;
      effectiveImageUrl = retryUrl;
      sidR = await callStoreIdentification(storeLlm);
    }
  } else if (
    sidR.error &&
    !sidR.result &&
    effectiveImageUrl !== imageUrl &&
    !(distinctStoreModel && isTimeoutOrTransientErr(sidR.error)) &&
    !/timeout|abort/i.test(sidR.error)
  ) {
    log(`${fileId}: store-ID call failed on downscaled URL (${sidR.error}) — retrying with original image`);
    d.image_downscaled = false;
    effectiveImageUrl = imageUrl;
    sidR = await callStoreIdentification(storeLlm);
  }
  if (sidR.error && !sidR.result && distinctStoreModel && llmConfig) {
    log(
      `${fileId}: store-ID call failed on store_model=${storeModelOverride} (${sidR.error}) — retrying with vision_model=${llmConfig.vision_model}`,
    );
    d.store_identification_store_model_fallback = {
      failed_model: storeModelOverride,
      fallback_model: llmConfig.vision_model,
      reason: sidR.error,
    };
    const fbR = await callStoreIdentification(llmConfig);
    sidR = { ...fbR, fallback_used: true, duration_ms: (sidR.duration_ms ?? 0) + (fbR.duration_ms ?? 0) };
  }
  const sidTiming = makeCallTiming(sidR, Date.now() - stage1T0);
  if (sidR.error && !sidR.result) {
    d.timing_by_call = { store_identification: sidTiming, stage1_ms: Date.now() - stage1T0, total_ms: Date.now() - pipelineT0 };
    return { item: null, error: `store identification failed: ${sidR.error}`, debug: d };
  }
  const storeId = sidR.result;
  d.store_identification = storeId;
  d.vision_llm_model = { provider: sidR.provider, model: sidR.model };
  d.store_identification_raw = {
    model_used: sidR.model,
    raw_text: sidR.raw ?? null,
    parsed: storeId ?? null,
    usage: sidR.usage ?? null,
  };

  // ── Resolve store by name; Call 1b when multi-location brand has substore_hints ──
  let store: ResolvedStore | null = null;
  let hint: StoreOcrHint | null = null;
  let storeMatchConfidence = brandNameConfidence(storeId);
  let classificationSource: string | null = null;
  let substoreUsage: VisionLlmUsage | undefined;
  let substoreTiming: CallTimingInfo | undefined;
  if (sb && mid) {
    const resolveResult = await resolveStoreIdentificationResult(sb, mid, storeId, log);
    if (resolveResult.kind === 'resolved') {
      store = resolveResult.store;
      storeMatchConfidence = resolveResult.matchConfidence;
      classificationSource = 'llm_store_identification';
    } else if (resolveResult.kind === 'needs_substore') {
      d.substore_siblings = resolveResult.siblings.map((s) => s.storeCode);
      const fallbackPrompt =
        'Candidates:\n{{candidates}}\nReturn ONLY JSON: {"chosen_store_code": string|null, "reason": string}\n{{receipt_image}}';
      const prompt = (substorePrompt || fallbackPrompt).replace(
        '{{candidates}}',
        formatSubstoreCandidatesBlock(resolveResult.siblings),
      );
      const subT0 = Date.now();
      const subR = await callVisionLlm(sb, prompt, claudeKey, effectiveImageUrl, undefined, null, storeLlm);
      substoreUsage = subR.usage;
      substoreTiming = makeCallTiming(subR, Date.now() - subT0);
      d.substore_disambiguation = {
        result: subR.result,
        error: subR.error,
        provider: subR.provider,
        model: subR.model,
      };
      const chosenKey = subR.result?.chosen_store_code ?? subR.result?.chosen_external_ref;
      const chosen = pickSiblingByStoreCode(resolveResult.siblings, chosenKey);
      if (chosen) {
        store = chosen;
        classificationSource = 'llm_substore_disambiguation';
        log(`${fileId}: substore picked ${chosen.storeCode} (${subR.result?.reason || ''})`);
      } else {
        log(`${fileId}: substore disambiguation unresolved (chosen=${chosenKey ?? 'null'})`);
      }
    }
    if (store) {
      log(`${fileId}: store resolved "${storeId?.store_name}" → ${store.storeName} (${store.storeCode}), benchmarks=${store.benchmarkReceipts.length}`);
      hint = await getStoreOcrHintForStore(sb, mid, store);
      if (hint) log(`Hint for ${store.storeCode}: receipt_no_ex=${hint.receipt_number_example}, receipt_no_label=${hint.receipt_number_label}, net_label=${hint.net_amount_label}, fp_text=${hint.futurepark_text_example}`);
    } else {
      log(`${fileId}: store NOT resolved from "${storeId?.store_name}" (candidates=${JSON.stringify(storeId?.store_name_candidates || [])})`);
    }
  }
  const stage1Ms = Date.now() - stage1T0;
  d.store_resolved = !!store;
  d.resolved_store_code = store?.storeCode || null;
  d.classification_source = classificationSource;

  const storeHintText = hint ? buildStoreFutureparkHintText(hint) : '';
  const amountHintText = hint ? buildStoreAmountHintText(hint) : '';

  // Store context block: [TODAY] anchor (quick/full mode only — eval passes null) + store hints.
  const todayAnchor = todayDate ? `[TODAY: ${todayDate}]` : '';
  const storeContext = (todayAnchor + storeHintText).trim() || '(no store context available — use standard rules only)';

  const YEAR_ANCHOR_NOTE = '\n\nIMPORTANT — receipt_datetime rules:\n1. Format: Thai receipts default to DD/MM/YYYY (day first). Example: "02/07/2026" means July 2, 2026, NOT February 7. EXCEPTION: if the store hint declares MONTH-FIRST date order, parse MM/DD instead — the hint wins.\n2. Year: extract the year as PRINTED. Do not assume current year.\n   EXCEPTION — [TODAY] fallback: use [TODAY: YYYY-MM-DD] ONLY when you cannot read ANY date on the receipt image. If any date token is visible, use the printed date — never replace with [TODAY].\n3. receipt_datetime requires BOTH date AND time in YYYY-MM-DDTHH:mm:ss. If date is visible but time is not in header or eligible footer/cashier line → return null. Never use T00:00:00 or date-only output.\n4. Search header first; if no time there, check footer/cashier line only when time is adjacent to the transaction date stamp.';
  const RECEIPT_NUMBER_NOTE = '\n\nFor receipt_number: return ONLY the primary transaction/receipt identifier as printed. Do NOT concatenate it with dates, times, or other fields. Do NOT return table numbers, phone numbers, session IDs, or QR-code URLs. If the store hint specifies a numeric-only format and no purely numeric identifier matching that length is found, return null.';

  // Placeholder in template → inline context (live prompts); absent → static prompt + optional cache suffix.
  let fpp: string;
  let fpVisionExtras: VisionCallExtras | undefined;
  if (futureparkPrompt.includes('{{store_context}}')) {
    fpp = futureparkPrompt.replace('{{store_context}}', storeContext) + YEAR_ANCHOR_NOTE + RECEIPT_NUMBER_NOTE;
  } else {
    fpp = futureparkPrompt + YEAR_ANCHOR_NOTE + RECEIPT_NUMBER_NOTE;
    fpVisionExtras = { contextSuffix: storeContext, sessionId: 'fp-ocr:is_futurepark' };
  }
  let ap: string;
  let amtVisionExtras: VisionCallExtras | undefined;
  if (amountPrompt.includes('{{amount_context}}')) {
    ap = amountPrompt.replace('{{amount_context}}', amountHintText);
  } else {
    ap = amountPrompt;
    const amountSuffix = amountHintText.trim();
    amtVisionExtras = {
      sessionId: 'fp-ocr:net_amount_extraction',
      ...(amountSuffix ? { contextSuffix: amountSuffix } : {}),
    };
  }

  // ── Calls 2 + 3 + 4 in parallel ──
  const stage2T0 = Date.now();
  const runTimedStage2 = async (imgUrl: string) => {
    const fpT0 = Date.now();
    const amtT0 = Date.now();
    const [fpRes, amtRes, benchRes] = await Promise.all([
      callVisionLlm(sb, fpp, claudeKey, imgUrl, undefined, null, identityLlm, fpVisionExtras).then((r) => ({ r, wall: Date.now() - fpT0 })),
      callVisionLlm(sb, ap, claudeKey, imgUrl, undefined, null, amountLlm, amtVisionExtras).then((r) => ({ r, wall: Date.now() - amtT0 })),
      runBenchmarkVerification(benchmarkPrompt || null, claudeKey, store, imgUrl, sb, null, benchmarkLlm),
    ]);
    return { fpR: fpRes.r, fpWall: fpRes.wall, amtR: amtRes.r, amtWall: amtRes.wall, benchmark: benchRes };
  };
  let stage2 = await runTimedStage2(effectiveImageUrl);
  if (effectiveImageUrl === imageUrl && (isVisionImageError(stage2.fpR.error) || isVisionImageError(stage2.amtR?.error))) {
    const retryUrl = downscaledStorageUrl(imageUrl);
    if (retryUrl) {
      log(`${fileId}: vision LLM rejected image (${stage2.fpR.error || stage2.amtR?.error}) — retrying with downscaled storage URL`);
      d.image_downscale_retry = true;
      stage2 = await runTimedStage2(retryUrl);
    }
  }
  const { fpR, amtR, benchmark } = stage2;
  const stage2Ms = Date.now() - stage2T0;
  const timingByCall: OcrTimingByCall = {
    store_identification: sidTiming,
    ...(substoreTiming ? { substore_disambiguation: substoreTiming } : {}),
    is_futurepark: makeCallTiming(fpR, stage2.fpWall),
    net_amount_extraction: makeCallTiming(amtR, stage2.amtWall),
    ...(benchmark.timing ? { benchmark: benchmark.timing } : {}),
    stage1_ms: stage1Ms,
    stage2_ms: stage2Ms,
    total_ms: Date.now() - pipelineT0,
  };
  d.timing_by_call = timingByCall;
  log(
    `${fileId}: timings total=${timingByCall.total_ms}ms (s1=${stage1Ms}ms [${sidTiming.model}:${sidTiming.duration_ms}ms${sidTiming.upstream_provider ? `@${sidTiming.upstream_provider}` : ''}], s2=${stage2Ms}ms [fp=${timingByCall.is_futurepark?.duration_ms}ms, amt=${timingByCall.net_amount_extraction?.duration_ms}ms, bench=${timingByCall.benchmark?.duration_ms ?? 'skip'}ms])`,
  );
  d.claude_fp_error = fpR.error; d.claude_fp_result = fpR.result;
  d.claude_amt_error = amtR.error; d.claude_amt_result = amtR.result; d.claude_amt_raw = amtR.raw;
  d.vision_llm_calls = {
    identity: { provider: fpR.provider, model: fpR.model },
    amount: { provider: amtR.provider, model: amtR.model },
  };
  d.benchmark = benchmark;
  // Numeric reconciliation assumes middle-token-is-month; skip it for stores whose hint
  // declares month-first order — the hint-driven LLM parse is authoritative there.
  const hintDateOrder = deriveHintDateOrder(hint);
  const dateReconcile = (fpR.result && hintDateOrder !== 'month_first')
    ? reconcileReceiptDatetimeFields(fpR.result)
    : { reconciled: false };
  if (dateReconcile.reconciled) {
    log(`${fileId}: receipt_datetime reconciled ${dateReconcile.from} → ${dateReconcile.to}`);
    d.date_reconciled = dateReconcile;
  }
  if (fpR.result) applyReceiptDatetimeConfidenceCaps(fpR.result);
  const item = buildItem({ fileId, storeId, store, storeMatchConfidence, benchmark, classificationSource }, fpR.result, amtR?.result, hint, dateReconcile);
  // image_readable/image_quality now derive from Call 1 clarity (the separate
  // image-check Claude call was removed with the Roboflow pipeline).
  item.image_readable = item.is_clear !== false;
  item.image_quality = item.is_clear === false ? 'unreadable' : 'clear';
  item.image_readable_note = item.clarity_reason;
  item.timing_by_call = timingByCall;

  if (llmConfig) {
    const usage = sumVisionUsages([sidR.usage, substoreUsage, fpR.usage, amtR.usage, benchmark.usage]);
    item.llm = {
      vision_model: llmConfig.vision_model,
      ...(llmConfig.store_model ? { store_model: llmConfig.store_model } : {}),
      ...(llmConfig.identity_model ? { identity_model: llmConfig.identity_model } : {}),
      ...(llmConfig.amount_model ? { amount_model: llmConfig.amount_model } : {}),
      benchmark_model: llmConfig.benchmark_model || llmConfig.vision_model,
      provider: sidR.provider,
    };
    item.usage = usage;
    item.usage_by_call = collectUsageByCall([
      ['store_identification', sidR.usage],
      ['substore_disambiguation', substoreUsage],
      ['is_futurepark', fpR.usage],
      ['net_amount_extraction', amtR.usage],
      ['benchmark', benchmark.usage],
    ]);
    if (d.store_identification_raw) {
      item.store_identification_raw = d.store_identification_raw;
    }
  }

  d.final_amount = item.net_amount_after_discount;

  // Store resolution against store_master is strong positive evidence the receipt
  // belongs to a FuturePark store (mirrors the old classifier-based upgrade).
  // Uses the brand-name confidence: a company name alone does not show which mall it is.
  const conf = store ? (brandNameConfidence(storeId) ?? 0.5) : 0;
  if (item.belongs_to_futurepark === 'uncertain' && store && conf >= MIN_CONFIDENCE) {
    item.belongs_to_futurepark = 'yes';
    log(`${fileId}: belongs_to_futurepark upgraded uncertain→yes (store=${item.prediction_class}, conf=${conf.toFixed(2)})`);
  } else if (item.belongs_to_futurepark === 'no' && store && conf >= 0.70) {
    if (branchLooksLikeNonFpMall(item.branch_name)) {
      log(`${fileId}: keeping belongs=no despite store match (non-FP mall branch=${item.branch_name}, store=${item.prediction_class})`);
    } else {
      item.belongs_to_futurepark = 'uncertain';
      log(`${fileId}: belongs_to_futurepark downgraded no→uncertain (store=${item.prediction_class}, conf=${conf.toFixed(2)})`);
    }
  }

  return { item, error: null, debug: d };
}
