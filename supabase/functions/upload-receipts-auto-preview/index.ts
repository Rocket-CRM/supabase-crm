import "jsr:@supabase/functions-js/edge-runtime.d.ts";
import { createClient } from 'https://esm.sh/@supabase/supabase-js@2.38.4';
import {
  authError,
  tryVerifyMemberRequest,
  verifyAdminRequest,
  verifyMemberRequest,
} from '../_shared/request-auth.ts';
import { buildCrmReceiptDatetimeFields } from '../_shared/crm-receipt-datetime.ts';
import {
  logCheckDateResolution,
  RECEIPT_FUTURE_DATE_CODE,
  RECEIPT_FUTURE_DATE_MESSAGES,
  resolveFutureparkCheckDate,
  SAME_DAY_MERCHANTS,
} from '../_shared/futurepark-same-day-policy.ts';
import { splitItemsByApprovalRules } from '../_shared/receipt-approval-rules.ts';
import { getStoreByName } from '../_shared/store-name-resolution.ts';
import { getVisionLlmProvider } from '../_shared/vision-llm.ts';
import {
  getPrompts,
  getReceiptDateBangkok,
  getStoreByCode,
  getTodayBangkok,
  MIN_CONFIDENCE,
  normalizeReceiptNumber,
  runOcrOnImage,
} from '../_shared/ocr-engine.ts';
import {
  sameBatchReceiptNumbersCollide,
  shouldScopeDuplicatesByReceiptDate,
} from '../_shared/receipt-duplicate-check.ts';

const corsHeaders = {
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Headers': 'authorization, x-client-info, apikey, content-type, x-merchant-code'
};

const AUTH_MODE: 'tolerant' | 'strict' = 'tolerant';
const PREVIEW_BATCH_TTL_MS = 24 * 60 * 60 * 1000;

const LLM_CONFIDENCE_THRESHOLD = 0.70;
// Approval gate: not receipt_datetime (same-day uses extracted date only).
const LLM_CONFIDENCE_FIELDS = ['receipt_number', 'net_amount_after_discount', 'belongs_to_futurepark'];
const CRM_API_BASE = Deno.env.get('CRM_INTERNAL_API_RECEIPT_URL_UAT') || 'https://crm-api-dev.rocket-tech.app/receipt/api/v1';
const FUTUREPARK_UPLOAD_AT_STORE_ID = Deno.env.get('FUTUREPARK_UPLOAD_AT_STORE_ID') || '66dea78919942095373e8971';
const DUPLICATE_RECEIPT_STATUSES = ['approved', 'pending'];
const FUNCTION_VERSION = 124;

function duplicateLookupKey(
  receiptDatetime: string | null | undefined,
  netAmount: number | null | undefined,
  storeId: string | null | undefined,
): string | null {
  if (!receiptDatetime || netAmount == null || !storeId) return null;
  return `${receiptDatetime}|${netAmount}|${storeId}`;
}

function log(msg: string) { console.log(`[${new Date().toISOString()}] ${msg}`); }

/** Keep the exact public storage URL the member app uploaded (no path-only or transform URLs). */
function normalizePublicImageUrl(url: string | null | undefined): string | null {
  if (url == null || typeof url !== 'string') return null;
  const trimmed = url.trim();
  if (!trimmed.startsWith('http://') && !trimmed.startsWith('https://')) return null;
  return trimmed;
}
function bffResponse(success: boolean, title: string, description: string | null, extra: Record<string, any>, status: number) {
  return new Response(JSON.stringify({ success, title, description, ...extra }), { status, headers: { ...corsHeaders, 'Content-Type': 'application/json' } });
}
function stripBase64Prefix(base64: string): string { return base64.replace(/^data:image\/\w+;base64,/, ''); }
function isUrl(s: string): boolean { return s.startsWith('http://') || s.startsWith('https://'); }

async function getMerchantIdByCode(sb: any, c: string) {
  const { data, error } = await sb.from('merchant_master').select('id').ilike('merchant_code', c.trim()).single();
  return error || !data ? null : data.id;
}

async function uploadToStorage(sb: any, base64: string, mid: string, bid: string, index: number) { try { const d = stripBase64Prefix(base64); const b = atob(d); const u = new Uint8Array(b.length); for (let i = 0; i < b.length; i++) u[i] = b.charCodeAt(i); const path = `receipts/${mid}/${bid}/${index}.jpg`; const { error } = await sb.storage.from('images').upload(path, u, { contentType: 'image/jpeg', upsert: true }); if (error) return { url: null, error: error.message }; const { data: urlData } = sb.storage.from('images').getPublicUrl(path); return { url: normalizePublicImageUrl(urlData.publicUrl), error: null }; } catch (e: any) { return { url: null, error: String(e) }; } }


function lowLlmConfidenceFields(item: any): string[] {
  const conf = item?._confidence || {};
  return LLM_CONFIDENCE_FIELDS.filter((field) => typeof conf[field] === 'number' && conf[field] < LLM_CONFIDENCE_THRESHOLD);
}

type DuplicateMatch = {
  receipt_upload_id?: string
  image_url?: string | null
  status?: string
  receipt_datetime?: string | null
  net_amount_after_discount?: number | null
  store_id?: string | null
  store_name?: string | null
  user_display?: string | null
  receipt_number?: string | null
  match_scope?: 'same_batch' | 'historical'
}

function batchDuplicateMatch(item: any, other: any, imageUrl: string | null): DuplicateMatch {
  return {
    receipt_upload_id: other.fileId,
    image_url: imageUrl,
    status: 'same_batch',
    receipt_datetime: other.receipt_datetime ?? null,
    net_amount_after_discount: other.net_amount_after_discount ?? null,
    store_id: other.store_master_id ?? null,
    store_name: other.store_name ?? null,
    user_display: null,
    receipt_number: other.receipt_number ?? null,
    match_scope: 'same_batch',
  };
}

/** Cache key for historical RPC results: store + receipt number (or __null__) + optional datetime/date/amount. */
function historicalDuplicateCacheKey(item: any): string | null {
  const storeId = item.store_master_id ?? null;
  if (!storeId) return null;
  const rn = normalizeReceiptNumber(item.receipt_number) || '__null__';
  const dtKey = duplicateLookupKey(item.receipt_datetime, item.net_amount_after_discount, storeId);
  // Tier 1 needs RN; Tier 2 needs null RN + datetime/amount. Skip when neither can match.
  if (rn === '__null__' && !dtKey) return null;
  const dtOrDate = item.receipt_datetime ?? item.transaction_date ?? null;
  return `${storeId}|${rn}|${dtKey || dtOrDate || 'no-dt'}`;
}

/** Historical duplicate matches via RPC (receipt-number primary; datetime+amount only when RN null). */
async function getHistoricalDuplicateMatchesByKey(
  sb: any,
  mid: string,
  items: any[],
  userId: string | null = null,
): Promise<Map<string, DuplicateMatch[]>> {
  const out = new Map<string, DuplicateMatch[]>();
  const seenKeys = new Set<string>();

  for (const item of items) {
    const storeId = item.store_master_id ?? null;
    const key = historicalDuplicateCacheKey(item);
    if (!key || seenKeys.has(key)) continue;
    seenKeys.add(key);

    const { data, error } = await sb.rpc('fn_receipt_upload_duplicate_matches', {
      p_merchant_id: mid,
      p_receipt_datetime: item.receipt_datetime ?? item.transaction_date ?? null,
      p_net_amount: item.net_amount_after_discount,
      p_store_id: storeId,
      p_exclude_ids: null,
      p_statuses: DUPLICATE_RECEIPT_STATUSES,
      p_limit: 5,
      p_receipt_number: item.receipt_number ?? null,
      p_user_id: userId,
    });

    if (error) {
      log(`Historical duplicate matches failed for ${key}: ${error.message || String(error)}`);
      continue;
    }

    const matches = Array.isArray(data)
      ? data.map((row: DuplicateMatch) => ({ ...row, match_scope: 'historical' as const }))
      : [];
    if (matches.length > 0) out.set(key, matches);
  }

  return out;
}

interface PipelineContext {
  fileId: string;
  storeId: any;
  store: ResolvedStore | null;
  benchmark: BenchmarkResult;
  classificationSource?: string | null;
}

function buildItem(ctx: PipelineContext, fp: any, amt: any, hint?: StoreOcrHint | null, dateReconcile?: DateReconcileResult) {
  const net = amt?.net_amount_after_discount ?? null;
  const isClear = ctx.storeId ? ctx.storeId.is_clear !== false : true;
  const storeConf = typeof ctx.storeId?._confidence?.store_name === 'number' ? ctx.storeId._confidence.store_name : null;
  const multipleFromEitherCall = fp?.multiple_receipts === true || ctx.storeId?.multiple_receipts === true;
  const rawRn = normalizeReceiptNumberWithHint(nullify(fp?.receipt_number), hint?.receipt_number_example);
  const classificationSource = ctx.store
    ? (ctx.classificationSource || 'llm_store_identification')
    : null;
  return {
    fileId: ctx.fileId,
    store_name: nullify(fp?.store_name) || ctx.storeId?.store_name || null,
    branch_name: nullify(fp?.branch_name) || ctx.storeId?.branch_name || null,
    belongs_to_futurepark: fp?.belongs_to_futurepark || 'uncertain',
    receipt_number: normalizeReceiptNumber(rawRn),
    receipt_datetime: nullify(fp?.receipt_datetime),
    net_amount_after_discount: typeof net === 'number' ? net : (net ? parseFloat(String(net).replace(/,/g, '')) : null),
    vat_amount: amt?.vat_amount ?? null,
    payment_method: nullify(amt?.payment_method) || nullify(fp?.payment_method) || null,
    items_count: amt?.items_count ?? null,
    multiple_receipts: multipleFromEitherCall,
    is_clear: isClear,
    clarity_reason: isClear ? null : (ctx.storeId?.clarity_reason || 'Image quality insufficient'),
    prediction_class: ctx.store?.storeCode || null,
    prediction_confidence: ctx.store ? (storeConf ?? 0.5) : null,
    classification_source: classificationSource,
    classification_needs_review: !ctx.store || (storeConf !== null && storeConf < MIN_CONFIDENCE),
    store_resolved: !!ctx.store,
    resolved_store_id: ctx.store?.id || null,
    resolved_store_code: ctx.store?.storeCode || null,
    store_master_id: ctx.store?.id || null,
    store_mongo_id: ctx.store?.mongoId ?? null,
    store_external_ref: ctx.store?.externalRef || null,
    store_code: ctx.store?.storeCode || null,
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
    _confidence: { ...(fp?._confidence || {}), ...(amt?._confidence || {}) },
  };
}

function evalAndValidate(
  items: any[],
  urlMap: Map<string, string>,
  lang: string = 'en',
  merchantCode: string = '',
  checkDate: boolean = true,
  historicalMatchesByKey: Map<string, DuplicateMatch[]> = new Map(),
  scopeDuplicatesByReceiptDate: boolean = false,
) {
  const tr: Record<string, Record<string, string>> = { 'unclear_image': { 'en': "Receipt image is unclear or incomplete", 'th': "ภาพใบเสร็จไม่ชัดเจน / ไม่สมบูรณ์" }, 'multiple_receipts': { 'en': "More than one receipt found in a single image", 'th': "พบใบเสร็จมากกว่า 1 ใบในภาพเดียว" }, 'receipt_copy_or_reprint': { 'en': "This receipt is a copy or reprint", 'th': "ใบเสร็จเป็นสำเนาหรือพิมพ์ซ้ำ" }, 'duplicate_receipt': { 'en': "This receipt has already been used to collect points", 'th': "ใบเสร็จนี้ถูกใช้สะสมคะแนนแล้ว" }, 'not_futurepark_receipt': { 'en': "Not a Future Park & Zpell receipt", 'th': "ไม่ใช่ใบเสร็จที่อยู่ใน Future park & Zpell" }, 'receipt_not_same_day': { 'en': "Receipt date does not meet the conditions", 'th': "วันที่ในใบเสร็จไม่ตรงตามเงื่อนไข" }, [RECEIPT_FUTURE_DATE_CODE]: RECEIPT_FUTURE_DATE_MESSAGES, 'receipt_number_missing': { 'en': "Receipt number not found", 'th': "ไม่พบเลขที่ใบเสร็จ" }, 'uncertain_futurepark': { 'en': "The system could not read the receipt data. Please check the receipt again.", 'th': "ระบบอ่านข้อมูลไม่สำเร็จ โปรดตรวจสอบใบเสร็จอีกครั้ง" }, 'low_confidence': { 'en': "The system could not read the receipt data. Please check the receipt again.", 'th': "ระบบอ่านข้อมูลไม่สำเร็จ โปรดตรวจสอบใบเสร็จอีกครั้ง" }, 'low_llm_confidence': { 'en': "The system could not read the receipt data. Please check the receipt again.", 'th': "ระบบอ่านข้อมูลไม่สำเร็จ โปรดตรวจสอบใบเสร็จอีกครั้ง" }, 'store_not_found': { 'en': "The system could not read the receipt data. Please check the receipt again.", 'th': "ระบบอ่านข้อมูลไม่สำเร็จ โปรดตรวจสอบใบเสร็จอีกครั้ง" }, 'benchmark_missing': { 'en': "The system could not read the receipt data. Please check the receipt again.", 'th': "ระบบอ่านข้อมูลไม่สำเร็จ โปรดตรวจสอบใบเสร็จอีกครั้ง" }, 'benchmark_verification_failed': { 'en': "The system could not read the receipt data. Please check the receipt again.", 'th': "ระบบอ่านข้อมูลไม่สำเร็จ โปรดตรวจสอบใบเสร็จอีกครั้ง" }, 'crm_duplicate_check_unavailable': { 'en': "The system could not read the receipt data. Please check the receipt again.", 'th': "ระบบอ่านข้อมูลไม่สำเร็จ โปรดตรวจสอบใบเสร็จอีกครั้ง" }, 'extraction_failed': { 'en': "The system could not read the receipt data. Please check the receipt again.", 'th': "ระบบอ่านข้อมูลไม่สำเร็จ โปรดตรวจสอบใบเสร็จอีกครั้ง" }, 'storage_upload_failed': { 'en': "The system could not read the receipt data. Please check the receipt again.", 'th': "ระบบอ่านข้อมูลไม่สำเร็จ โปรดตรวจสอบใบเสร็จอีกครั้ง" }, 'invalid_image_url': { 'en': "The system could not read the receipt data. Please check the receipt again.", 'th': "ระบบอ่านข้อมูลไม่สำเร็จ โปรดตรวจสอบใบเสร็จอีกครั้ง" }, 'missing_receipt_time': { 'en': "The system could not read the receipt data. Please check the receipt again.", 'th': "ระบบอ่านข้อมูลไม่สำเร็จ โปรดตรวจสอบใบเสร็จอีกครั้ง" }, 'crm_upload_failed': { 'en': "The system could not read the receipt data. Please check the receipt again.", 'th': "ระบบอ่านข้อมูลไม่สำเร็จ โปรดตรวจสอบใบเสร็จอีกครั้ง" } };
  const tl = (c: string, l: string) => tr[c]?.[l] || tr[c]?.['en'] || (l === 'th' ? "ระบบอ่านข้อมูลไม่สำเร็จ โปรดตรวจสอบใบเสร็จอีกครั้ง" : "The system could not read the receipt data. Please check the receipt again.");
  const checkSameDay = checkDate && SAME_DAY_MERCHANTS.some(m => merchantCode.toLowerCase().includes(m));
  const todayBkk = getTodayBangkok();
  if (!checkDate) log('Same-day check DISABLED (effective check_date=false)');
  const pass: any[] = []; const fail: any[] = [];
  items.forEach(item => {
    const reviewReasons: string[] = [];
    // missing_receipt_time gate removed 2026-07-15: extract date/time still; missing time alone no longer forces manual
    if (item.is_clear === false) reviewReasons.push('unclear_image');
    if (item.multiple_receipts === true) reviewReasons.push('multiple_receipts');
    if (item.is_reprint_or_copy === true) reviewReasons.push('receipt_copy_or_reprint');
    // Duplicate check: receipt number primary; datetime+amount+store only when RN missing
    const itemKey = duplicateLookupKey(
      item.receipt_datetime,
      item.net_amount_after_discount,
      item.store_master_id,
    );
    const batchMatches: DuplicateMatch[] = items
      .filter((o) => {
        if (o.fileId === item.fileId) return false;
        const normalizedItemRn = normalizeReceiptNumber(item.receipt_number);
        const rnMatch = item.receipt_number && o.receipt_number &&
          normalizeReceiptNumber(o.receipt_number) === normalizedItemRn &&
          item.store_master_id && o.store_master_id === item.store_master_id &&
          sameBatchReceiptNumbersCollide(
            normalizedItemRn,
            item.receipt_datetime ?? item.transaction_date,
            o.receipt_datetime ?? o.transaction_date,
            item.net_amount_after_discount,
            o.net_amount_after_discount,
            scopeDuplicatesByReceiptDate,
          );
        // Fallback only when incoming receipt number is null
        const dtMatch = !item.receipt_number && itemKey &&
          duplicateLookupKey(o.receipt_datetime, o.net_amount_after_discount, o.store_master_id) === itemKey;
        return rnMatch || dtMatch;
      })
      .map((o) => batchDuplicateMatch(item, o, normalizePublicImageUrl(urlMap.get(o.fileId) || null)));
    const histKey = historicalDuplicateCacheKey(item);
    const historicalMatches = histKey ? (historicalMatchesByKey.get(histKey) ?? []) : [];
    const duplicateMatches = [...batchMatches, ...historicalMatches].slice(0, 5);
    if (duplicateMatches.length > 0) reviewReasons.push('duplicate_receipt');
    if (item.belongs_to_futurepark === 'no') reviewReasons.push('not_futurepark_receipt');
    if (item.belongs_to_futurepark === 'uncertain') reviewReasons.push('uncertain_futurepark');
    if (item.receipt_datetime) {
      const receiptDate = getReceiptDateBangkok(item.receipt_datetime);
      if (receiptDate && receiptDate > todayBkk) {
        reviewReasons.push(RECEIPT_FUTURE_DATE_CODE);
        log(`Future-date check failed: receipt=${receiptDate}, today=${todayBkk}`);
      } else if (checkSameDay && receiptDate && receiptDate !== todayBkk) {
        reviewReasons.push('receipt_not_same_day');
        log(`Same-day check failed: receipt=${receiptDate}, today=${todayBkk}`);
      }
    }
    if (item.classification_needs_review || !item.prediction_class || (item.prediction_confidence !== null && item.prediction_confidence < MIN_CONFIDENCE)) reviewReasons.push('low_confidence');
    const lowFields = lowLlmConfidenceFields(item);
    if (lowFields.length > 0) reviewReasons.push('low_llm_confidence');
    const url = normalizePublicImageUrl(urlMap.get(item.fileId) || null);
    const needsReview = reviewReasons.length > 0;
    const r = {
      ...item,
      image_url: url,
      error: false,
      approval_required: needsReview || undefined,
      low_confidence_fields: lowFields,
      failures: reviewReasons,
      failures_translated: reviewReasons.map((c) => tl(c, lang)),
      error_reason: reviewReasons[0] || null,
      error_reason_translated: reviewReasons[0] ? tl(reviewReasons[0], lang) : null,
      duplicate_matches: duplicateMatches.length > 0 ? duplicateMatches : undefined,
    };
    if (needsReview) fail.push(r); else pass.push(r);
  });
  return { passGroup: pass, failGroup: fail };
}

async function crmUploadFn(sb: any, creds: any, mid: string, data: any, url: string, uid: string, lang: string = 'en') {
  try {
    let store = data.prediction_class ? await getStoreByCode(sb, mid, data.prediction_class) : null;
    if (!store?.storeCode && data.store_name) {
      log(`Store fallback [${data.fileId}]: prediction_class="${data.prediction_class}" not found, trying store_name="${data.store_name}"`);
      store = await getStoreByName(sb, mid, data.store_name, log);
      if (store) log(`Store fallback [${data.fileId}]: matched \u2192 code=${store.storeCode}, name=${store.storeName}`);
    }
    if (!store?.storeCode || !store?.mongoId) return {
      success: false,
      error: lang === 'th'
        ? `\u0e44\u0e21\u0e48\u0e1e\u0e1a\u0e23\u0e49\u0e32\u0e19\u0e04\u0e49\u0e32: ${data.prediction_class ?? data.store_name ?? 'null'}`
        : `Store not found: ${data.prediction_class ?? data.store_name ?? 'null'}`,
      code: 'STORE_NOT_FOUND'
    };
    const dateFields = buildCrmReceiptDatetimeFields(data.receipt_datetime);
    const payload = {
      receipt_uid: crypto.randomUUID(),
      store_id: store.mongoId,
      store_name: store.storeName || data.store_name || '',
      estimated_point: 0,
      reference_receipt_id: data.receipt_number || '',
      remark: 'Auto-uploaded v3',
      receipt_image_urls: [url],
      user_id: uid,
      ...dateFields,
      total_amount: (data.net_amount_after_discount || 0).toString(),
      products: [],
      receipt_properties: [{ group_prop_id: null, prop_id: null, sub_prop_id: null }],
      upload_at_store_id: FUTUREPARK_UPLOAD_AT_STORE_ID
    };
    const crmUrl = `${CRM_API_BASE}/receipt-upload-templates`;
    const startedAt = Date.now();
    log(`CRM_UPLOAD_REQUEST [${data.fileId}]: ${JSON.stringify({ url: crmUrl, payload })}`);
    const r = await fetch(crmUrl, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'rocket-access-token': creds.apiKey, 'rocket-merchant-id': creds.merchantId, 'rocket-user-id': creds.userId },
      body: JSON.stringify(payload)
    });
    const responseText = await r.text();
    let responseJson: any = null;
    try { responseJson = responseText ? JSON.parse(responseText) : null; } catch (_) {}
    const durationMs = Date.now() - startedAt;
    log(`CRM_UPLOAD_RESPONSE [${data.fileId}]: ${JSON.stringify({ status: r.status, ok: r.ok, duration_ms: durationMs, body: responseJson ?? responseText })}`);
    await sb.from('custom_futurepark_receipt_crm_debug_logs').insert({
      function_version: FUNCTION_VERSION,
      file_id: data.fileId,
      store_code: store.storeCode || data.prediction_class || null,
      store_external_ref: store.externalRef || null,
      crm_url: crmUrl,
      request_payload: payload,
      response_status: r.status,
      response_ok: r.ok,
      response_body: responseJson,
      response_raw: responseJson ? null : responseText,
      duration_ms: durationMs,
      error_message: null
    });
    return { success: r.ok, status: r.status, data: responseJson, raw: responseJson ? undefined : responseText };
  } catch (e: any) {
    try {
      await sb.from('custom_futurepark_receipt_crm_debug_logs').insert({
        function_version: FUNCTION_VERSION,
        file_id: data?.fileId || null,
        store_code: data?.prediction_class || null,
        error_message: String(e)
      });
    } catch (_) {}
    return { success: false, error: String(e) };
  }
}

async function crmPreviewFn(creds: any, uid: string) { try { const r = await fetch(`${CRM_API_BASE}/receipt-upload-templates?limit=100&page=1&user_id=${uid}`, { headers: { 'rocket-merchant-id': creds.merchantId, 'rocket-user-id': creds.userId } }); return { success: r.ok, data: await r.json() }; } catch (e: any) { return { success: false, error: String(e) }; } }

Deno.serve(async (req) => {
  const t0 = Date.now();
  log(`=== UPLOAD-RECEIPTS-AUTO-PREVIEW START (v${FUNCTION_VERSION}-shared-ocr-engine) ===`);
  if (req.method === 'OPTIONS') return new Response(null, { headers: corsHeaders });
  try {
    const sbUrl = Deno.env.get('SUPABASE_URL')!; const sbKey = Deno.env.get('SUPABASE_SERVICE_ROLE_KEY')!;
    const claudeKey = Deno.env.get('ANTHROPIC_X_API_KEY') || '';
    if (getVisionLlmProvider() === 'haiku' && !claudeKey) {
      return bffResponse(false, 'Configuration error', 'Anthropic API key not configured (RECEIPT_VISION_LLM=haiku)', {}, 500);
    }
    const sb = createClient(sbUrl, sbKey); const body = await req.json();
    let memberAuth = await tryVerifyMemberRequest(req, sb);
    if (AUTH_MODE === 'strict') {
      const strictMember = await verifyMemberRequest(req, sb);
      if (!strictMember.ok) return strictMember.response;
      memberAuth = { userId: strictMember.userId, merchantId: strictMember.merchantId };
    }

    const { merchant_code, images, language = 'en', check_date = true, skip_daily_image_limit = false, llm_config: _ignoredLlmConfig } = body;
    let external_user_ref = memberAuth ? null : (typeof body.external_user_ref === 'string' ? body.external_user_ref : null);
    let user_id: string | null = memberAuth?.userId ?? (typeof body.user_id === 'string' ? body.user_id : null);

    if (!images || !Array.isArray(images)) return bffResponse(false, 'Missing required fields', 'Required: images[]', {}, 400);
    if (images.length === 0) return bffResponse(false, 'No images provided', null, {}, 400);

    let mid = memberAuth?.merchantId ?? null;
    let merchant_code_resolved = merchant_code;
    if (!mid && merchant_code) {
      mid = await getMerchantIdByCode(sb, merchant_code);
    }
    if (!mid) return bffResponse(false, 'Merchant not found', 'Invalid or missing merchant', {}, 400);
    if (!memberAuth && !external_user_ref) {
      return bffResponse(false, 'Missing required fields', 'Required: member token or external_user_ref', {}, 400);
    }

    if (memberAuth?.userId && !external_user_ref) {
      const { data: ua } = await sb.from('user_accounts').select('external_user_id').eq('id', memberAuth.userId).maybeSingle();
      external_user_ref = ua?.external_user_id ? String(ua.external_user_id) : null;
    }

    let skipDailyLimit = skip_daily_image_limit === true;
    if (AUTH_MODE === 'strict' && skipDailyLimit) {
      const admin = await verifyAdminRequest(req, sb, mid, corsHeaders);
      if (!admin.ok) return admin.response;
    }

    if (skipDailyLimit) {
      log('Daily image limit SKIPPED (skip_daily_image_limit=true)');
    } else {
      const { data: limitCheck, error: limitErr } = await sb.rpc('fn_check_receipt_upload_daily_image_limit', {
        p_merchant_id: mid,
        p_user_id: user_id || null,
        p_external_user_ref: external_user_ref || null,
        p_proposed_count: images.length,
      });
      if (limitErr) {
        log(`fn_check_receipt_upload_daily_image_limit error: ${limitErr.message}`);
      } else if (limitCheck?.limit_exceeded) {
        const lang = (language || 'en').toLowerCase();
        const title = lang === 'th'
          ? 'คุณอัปโหลดรูปภาพครบ 15 รูปสำหรับวันนี้ แล้ว'
          : "You've already uploaded 15 images today.";
        const description = lang === 'th'
          ? 'สามารถอัปโหลดเพิ่มเติมได้อีกครั้งในวันพรุ่งนี้'
          : 'You can upload more images tomorrow.';
        return bffResponse(false, title, description, {
          code: 'daily_image_limit',
          daily_limit: limitCheck.daily_limit ?? 15,
          upload_count: limitCheck.upload_count ?? null,
          remaining: limitCheck.remaining ?? 0,
        }, 200);
      }
    }

    if (!merchant_code_resolved) {
      const { data: mm } = await sb.from('merchant_master').select('merchant_code').eq('id', mid).maybeSingle();
      merchant_code_resolved = mm?.merchant_code ?? '';
    }
    const checkDateResolved = resolveFutureparkCheckDate(merchant_code_resolved, check_date);
    logCheckDateResolution(log, checkDateResolved);
    const effectiveCheckDate = checkDateResolved.effectiveCheckDate;
    const { futurepark_prompt, amount_prompt, store_id_prompt, benchmark_prompt, substore_prompt } = await getPrompts(sb);
    const bid = crypto.randomUUID();
    const extracted: any[] = []; const urlMap = new Map<string, string>(); const errs: any[] = []; const dbg: any[] = [];
    log(`Processing ${images.length} images in parallel...`);
    const isSameDayMerchant = effectiveCheckDate && SAME_DAY_MERCHANTS.some(m => merchant_code_resolved.toLowerCase().includes(m));
    const todayDateForPrompt = isSameDayMerchant ? getTodayBangkok() : null;
    if (todayDateForPrompt) log(`Today-anchor active: ${todayDateForPrompt}`);
    // Extraction is per-receipt independent, so receipts run concurrently; all batch-level
    // decisions (same-batch duplicates, approval rules, CRM gates) run after Promise.all.
    const perImage = await Promise.all(images.map(async (raw: any, i: number) => {
      const fid = `${bid}-${i}`; const d: any = { fileId: fid };
      const imageIsUrl = typeof raw === 'string' && isUrl(raw);
      let url: string | null = null;
      if (imageIsUrl) {
        url = normalizePublicImageUrl(raw);
        if (!url) return { fid, d, url: null, item: null, ocrRan: false, err: { index: i, fileId: fid, error: 'invalid_image_url', error_details: 'Image must be a full https URL from storage' } };
      } else {
        const up = await uploadToStorage(sb, raw, mid, bid, i);
        if (!up.url) return { fid, d, url: null, item: null, ocrRan: false, err: { index: i, fileId: fid, error: 'storage_upload_failed', error_details: up.error } };
        url = up.url;
      }
      const { item, error: ocrErr, debug: ocrDebug } = await runOcrOnImage(
        url,
        fid,
        claudeKey,
        futurepark_prompt,
        amount_prompt,
        0,
        sb,
        mid,
        todayDateForPrompt,
        store_id_prompt,
        benchmark_prompt,
        substore_prompt,
      );
      Object.assign(d, ocrDebug);
      if (ocrErr || !item) {
        return { fid, d, url, item: null, ocrRan: true, err: { index: i, fileId: fid, error: 'extraction_failed', error_details: ocrErr, image_url: url } };
      }
      d.final_amount = item.net_amount_after_discount;
      log(`Done ${fid}: fp=${item.belongs_to_futurepark}, amt=${item.net_amount_after_discount}, rn=${item.receipt_number}, store=${item.prediction_class}, bench=${item.benchmark_verification?.overall_authenticity ?? 'n/a'}`);
      return { fid, d, url, item, ocrRan: true, err: null };
    }));
    for (const r of perImage) {
      if (r.url) urlMap.set(r.fid, r.url);
      if (r.ocrRan) dbg.push(r.d);
      if (r.err) { errs.push(r.err); continue; }
      extracted.push(r.item);
    }
    const [historicalMatchesByKey, scopeDuplicatesByReceiptDate] = await Promise.all([
      getHistoricalDuplicateMatchesByKey(sb, mid, extracted, user_id),
      shouldScopeDuplicatesByReceiptDate(sb, mid),
    ]);
    if (historicalMatchesByKey.size > 0) log(`Historical duplicate keys: ${historicalMatchesByKey.size}`);
    let { passGroup, failGroup } = evalAndValidate(
      extracted,
      urlMap,
      language,
      merchant_code_resolved,
      effectiveCheckDate,
      historicalMatchesByKey,
      scopeDuplicatesByReceiptDate,
    );
    const softFailTr: Record<string, Record<string, string>> = {
      store_not_found: { en: 'Store could not be identified — pending review', th: 'ไม่สามารถระบุร้านค้า — รอตรวจสอบ' },
      benchmark_missing: { en: 'No reference receipt for this store — pending review', th: 'ร้านค้านี้ยังไม่มีใบเสร็จตัวอย่าง — รอตรวจสอบ' },
      benchmark_verification_failed: { en: 'Receipt could not be verified against store reference — pending review', th: 'ไม่สามารถยืนยันใบเสร็จกับใบเสร็จตัวอย่างของร้าน — รอตรวจสอบ' },
      receipt_number_missing: { en: 'Receipt number could not be read — pending review', th: 'ไม่สามารถอ่านเลขที่ใบเสร็จ — รอตรวจสอบ' },
    };
    const softFailTl = (c: string, l: string) => softFailTr[c]?.[l] || softFailTr[c]?.en || c;
    const applySoftFail = (item: any, code: string) => {
      item.approval_required = true;
      const reason = softFailTl(code, language);
      item.failures = [...new Set([...(item.failures || []), code])];
      item.failures_translated = [...new Set([...(item.failures_translated || []), reason])];
      if (!item.error_reason) { item.error_reason = code; item.error_reason_translated = reason; }
    };
    for (const item of [...passGroup, ...failGroup]) {
      if (item.error) continue;
      if (item.store_resolved === false) applySoftFail(item, 'store_not_found');
      const bench = item.benchmark_verification;
      if (bench?.missing) applySoftFail(item, 'benchmark_missing');
      else if (bench?.checked && bench.overall_authenticity !== 'yes') applySoftFail(item, 'benchmark_verification_failed');
      if (!item.receipt_number) applySoftFail(item, 'receipt_number_missing');
    }
    const mergedValidated = [...passGroup, ...failGroup];
    passGroup = mergedValidated.filter((item) => !item.approval_required);
    failGroup = mergedValidated.filter((item) => item.approval_required);


    errs.forEach(err => { failGroup.push({ fileId: err.fileId, index: err.index, image_url: err.image_url || null, error: false, approval_required: true, is_clear: true, failures: [err.error], failures_translated: [err.error_details || err.error], error_reason: err.error, error_reason_translated: err.error_details || err.error }); });
    const manualReviewCount = failGroup.filter((item: any) => item.approval_required).length;
    const { approved: rulesApproved, review: rulesReview } = await splitItemsByApprovalRules(sb, mid, passGroup, language);
    failGroup.push(...rulesReview);
    if (rulesReview.length > 0) log(`Approval rules: ${rulesApproved.length} auto-approved, ${rulesReview.length} need review`);

    log(`Validation complete: ${rulesApproved.length} pass, ${failGroup.length} fail (CRM deferred to nightly sync)`);
    const previewPayload = {
      batch_id: bid,
      summary: {
        total: images.length,
        passed: rulesApproved.length,
        failed: failGroup.length,
        validation_passed: passGroup.length,
        crm_upload_failed: 0,
        approval_required: manualReviewCount + rulesReview.length,
        deferred_crm_confirm: true,
      },
      crm_batch_preview: null,
      pass_group: rulesApproved,
      fail_group: failGroup,
      _debug: { version: FUNCTION_VERSION, items: dbg },
    };

    if (memberAuth?.userId) {
      const expiresAt = new Date(Date.now() + PREVIEW_BATCH_TTL_MS).toISOString();
      const { error: batchInsertErr } = await sb.from('receipt_preview_batch').insert({
        merchant_id: mid,
        user_id: memberAuth.userId,
        batch_id: bid,
        results: previewPayload,
        expires_at: expiresAt,
        consumed_at: null,
      });
      if (batchInsertErr) {
        log(`receipt_preview_batch insert error: ${batchInsertErr.message}`);
      }
    }

    log(`=== DONE in ${Date.now() - t0}ms ===`);
    return bffResponse(true, 'Receipt preview complete', null, previewPayload, 200);
  } catch (error: any) { log(`FATAL: ${error?.name}: ${error?.message}`); return bffResponse(false, 'System error', `${error?.name || 'Error'}: ${error?.message || String(error)}`, { _debug: { fatal: true, version: FUNCTION_VERSION } }, 500); }
});