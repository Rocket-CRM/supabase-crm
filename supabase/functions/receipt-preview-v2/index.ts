import "jsr:@supabase/functions-js/edge-runtime.d.ts";
import { createClient } from 'https://esm.sh/@supabase/supabase-js@2.38.4';
import {
  authError,
  hasEvalSecret,
  verifyAdminRequest,
  verifyMemberRequest,
} from '../_shared/request-auth.ts';
import { buildCrmReceiptDatetimeFields } from '../_shared/crm-receipt-datetime.ts';
import { getCrmCredentials } from '../_shared/crm-credentials.ts';
import {
  logCheckDateResolution,
  RECEIPT_FUTURE_DATE_CODE,
  RECEIPT_FUTURE_DATE_MESSAGES,
  resolveFutureparkCheckDate,
  SAME_DAY_MERCHANTS,
} from '../_shared/futurepark-same-day-policy.ts';
import { flagItemsByApprovalRules } from '../_shared/receipt-approval-rules.ts';
import { getVisionLlmProvider, type LlmConfig } from '../_shared/vision-llm.ts';
import {
  getPrompts,
  getReceiptDateBangkok,
  getStoreByCode,
  getTodayBangkok,
  MIN_CONFIDENCE,
  runOcrOnImage,
} from '../_shared/ocr-engine.ts';

const corsHeaders = {
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Headers': 'authorization, x-client-info, apikey, content-type, x-ocr-eval-secret'
};

const AUTH_MODE: 'tolerant' | 'strict' = 'tolerant';
const FUNCTION_VERSION = 105;
const CRM_API_BASE = Deno.env.get('CRM_INTERNAL_API_RECEIPT_URL_UAT') || 'https://crm-api.rocket-tech.app/receipt/api/v1';
const MAX_EVAL_BATCH_SIZE = 35;

// belongs_to_futurepark excluded: all GT rows are confirmed FuturePark receipts by definition.
// 'receipt_number' restored 2026-07-06 (receipt-ID-primary duplicate policy).
// 'prediction_class' added 2026-07-06 — scores LLM store identification + name resolution
// (replaces the Roboflow classifier; pass = resolved external_ref OR store_code equals GT).
const EVAL_FIELDS = [
  'store_name',
  'prediction_class',
  'receipt_number',
  'receipt_datetime',
  'net_amount_after_discount',
  'payment_method'
];

// ─── Utilities ────────────────────────────────────────────────────────────────

function parseThinking(raw: unknown): LlmConfig['thinking_level'] | undefined {
  const s = typeof raw === 'string' ? raw.trim().toLowerCase() : '';
  if (s === 'none' || s === 'minimal' || s === 'low' || s === 'medium' || s === 'high') {
    return s;
  }
  return undefined;
}

function parseLlmConfig(raw: any): LlmConfig | null {
  if (!raw || typeof raw !== 'object') return null;
  const vision_model = typeof raw.vision_model === 'string' ? raw.vision_model.trim() : '';
  if (!vision_model) return null;
  const config: LlmConfig = { vision_model };
  if (typeof raw.store_model === 'string' && raw.store_model.trim()) {
    config.store_model = raw.store_model.trim();
  }
  if (typeof raw.identity_model === 'string' && raw.identity_model.trim()) {
    config.identity_model = raw.identity_model.trim();
  }
  if (typeof raw.amount_model === 'string' && raw.amount_model.trim()) {
    config.amount_model = raw.amount_model.trim();
  }
  if (typeof raw.benchmark_model === 'string' && raw.benchmark_model.trim()) {
    config.benchmark_model = raw.benchmark_model.trim();
  }
  const thinking = parseThinking(raw.thinking_level);
  if (thinking) config.thinking_level = thinking;
  const storeThinking = parseThinking(raw.store_thinking_level);
  if (storeThinking) config.store_thinking_level = storeThinking;
  const identityThinking = parseThinking(raw.identity_thinking_level);
  if (identityThinking) config.identity_thinking_level = identityThinking;
  const amountThinking = parseThinking(raw.amount_thinking_level);
  if (amountThinking) config.amount_thinking_level = amountThinking;
  const benchmarkThinking = parseThinking(raw.benchmark_thinking_level);
  if (benchmarkThinking) config.benchmark_thinking_level = benchmarkThinking;
  if (typeof raw.max_output_tokens === 'number' && Number.isFinite(raw.max_output_tokens)) {
    config.max_output_tokens = raw.max_output_tokens;
  }
  if (typeof raw.fallback_model === 'string' && raw.fallback_model.trim()) {
    config.fallback_model = raw.fallback_model.trim();
  }
  if (typeof raw.primary_timeout_ms === 'number' && Number.isFinite(raw.primary_timeout_ms) && raw.primary_timeout_ms >= 1000) {
    config.primary_timeout_ms = raw.primary_timeout_ms;
  }
  if (raw.provider && typeof raw.provider === 'object' && !Array.isArray(raw.provider)) {
    config.provider = raw.provider;
  }
  return config;
}

function log(msg: string) { console.log(`[${new Date().toISOString()}] ${msg}`); }

function bffResponse(success: boolean, title: string, description: string | null, extra: Record<string, any>, status: number) {
  return new Response(JSON.stringify({ success, title, description, ...extra }), { status, headers: { ...corsHeaders, 'Content-Type': 'application/json' } });
}

function stripBase64Prefix(base64: string): string { return base64.replace(/^data:image\/\w+;base64,/, ''); }
function isUrl(s: string): boolean { return s.startsWith('http://') || s.startsWith('https://'); }

function normalizeImageInput(image: string | { id?: string; base64?: string; url?: string }, index: number, batchId: string): { id: string; base64: string | null; url: string | null } {
  const genId = () => `file-${Date.now()}-${Math.random().toString(36).substring(2, 15)}`;
  if (typeof image === 'string') {
    if (isUrl(image)) return { id: genId(), base64: null, url: image };
    return { id: genId(), base64: image, url: null };
  }
  if (image.url) return { id: image.id || genId(), base64: null, url: image.url };
  return { id: image.id || genId(), base64: image.base64 || '', url: null };
}

function shuffleArray<T>(arr: T[]): T[] {
  const a = [...arr];
  for (let i = a.length - 1; i > 0; i--) {
    const j = Math.floor(Math.random() * (i + 1));
    [a[i], a[j]] = [a[j], a[i]];
  }
  return a;
}

// ─── Eval: field comparison ───────────────────────────────────────────────────

type ParsedReceiptDatetime = {
  date: string;
  epochMs: number | null;
  hasRealTime: boolean;
};

function parseReceiptDatetime(value: any): ParsedReceiptDatetime | null {
  if (value === null || value === undefined || value === '') return null;
  const raw = String(value).trim();
  const dateMatch = raw.match(/^(\d{4}-\d{2}-\d{2})/);
  if (!dateMatch) return null;

  const date = dateMatch[1];
  if (!raw.includes('T')) {
    return { date, epochMs: null, hasRealTime: false };
  }

  const timePart = raw.split('T')[1]?.replace(/[^\d:]/g, '') ?? '';
  const segments = timePart.split(':').filter(Boolean);
  const hour = segments[0] ?? '00';
  const minute = segments[1] ?? '00';
  const second = segments[2] ?? '00';
  const hasRealTime = !(hour === '00' && minute === '00' && second === '00');
  const iso = `${date}T${hour.padStart(2, '0')}:${minute.padStart(2, '0')}:${second.padStart(2, '0')}`;
  const parsed = new Date(iso);
  return {
    date,
    epochMs: Number.isNaN(parsed.getTime()) ? null : parsed.getTime(),
    hasRealTime,
  };
}

function compareReceiptDatetime(expected: any, actual: any): boolean {
  const exp = parseReceiptDatetime(expected);
  const act = parseReceiptDatetime(actual);
  if (!exp && !act) return true;
  if (!exp || !act) return false;
  if (exp.date !== act.date) return false;
  if (!exp.hasRealTime) return true;
  if (!act.hasRealTime) return false;
  if (exp.epochMs === null || act.epochMs === null) {
    return String(expected).trim() === String(actual).trim();
  }
  return Math.abs(exp.epochMs - act.epochMs) <= 60_000;
}

function compareField(field: string, expected: any, actual: any): boolean {
  if (expected === null || expected === undefined) return actual === null || actual === undefined;
  if (actual === null || actual === undefined) return false;
  if (field === 'net_amount_after_discount') {
    const expNum = parseFloat(String(expected));
    const actNum = parseFloat(String(actual));
    if (isNaN(expNum) || isNaN(actNum)) return String(expected) === String(actual);
    return Math.abs(expNum - actNum) <= 1;
  }
  if (field === 'receipt_datetime') {
    return compareReceiptDatetime(expected, actual);
  }
  if (field === 'receipt_number') {
    const norm = (s: string) => s.replace(/[^A-Z0-9]/gi, '').toUpperCase().replace(/O/g, '0');
    return norm(String(expected)) === norm(String(actual));
  }
  if (field === 'store_name' || field === 'payment_method') {
    return String(expected).toLowerCase().trim() === String(actual).toLowerCase().trim();
  }
  return String(expected) === String(actual);
}

async function getMerchantIdByCode(sb: any, c: string) {
  const { data, error } = await sb.from('merchant_master').select('id').ilike('merchant_code', c.trim()).single();
  return error || !data ? null : data.id;
}


async function uploadToStorage(sb: any, base64: string, mid: string, bid: string, fid: string) {
  try {
    const d = stripBase64Prefix(base64);
    const b = atob(d);
    const u = new Uint8Array(b.length);
    for (let i = 0; i < b.length; i++) u[i] = b.charCodeAt(i);
    const safe = fid.replace(/[^a-zA-Z0-9-_]/g, '_');
    const path = `receipts/${mid}/${bid}/${safe}.jpg`;
    const { error } = await sb.storage.from('images').upload(path, u, { contentType: 'image/jpeg', upsert: true });
    if (error) return { url: null, error: error.message };
    const { data: urlData } = sb.storage.from('images').getPublicUrl(path);
    return { url: urlData.publicUrl, error: null };
  } catch (e: any) { return { url: null, error: String(e) }; }
}


async function crmUpload(sb: any, creds: any, mid: string, data: any, url: string, uid: string) {
  try {
    const store = data.prediction_class ? await getStoreByCode(sb, mid, data.prediction_class) : null;
    const dateFields = buildCrmReceiptDatetimeFields(data.receipt_datetime);
    const payload = { receipt_uid: crypto.randomUUID(), store_id: store?.mongoId || store?.storeCode || '', store_name: store?.storeName || data.store_name || '', estimated_point: 0, reference_receipt_id: data.receipt_number || '', remark: 'Auto-uploaded v3', receipt_image_urls: [url], user_id: uid, ...dateFields, total_amount: (data.net_amount_after_discount || 0).toString(), products: [], receipt_properties: [] };
    const r = await fetch(`${CRM_API_BASE}/receipt-upload-templates`, { method: 'POST', headers: { 'Content-Type': 'application/json', 'rocket-access-token': creds.apiKey, 'rocket-merchant-id': creds.merchantId, 'rocket-user-id': creds.userId }, body: JSON.stringify(payload) });
    return { success: r.ok, data: await r.json() };
  } catch (e: any) { return { success: false, error: String(e) }; }
}

async function crmPreview(creds: any, uid: string) {
  try {
    const r = await fetch(`${CRM_API_BASE}/receipt-upload-templates?limit=100&page=1&user_id=${uid}`, { headers: { 'rocket-merchant-id': creds.merchantId, 'rocket-user-id': creds.userId } });
    return { success: r.ok, data: await r.json() };
  } catch (e: any) { return { success: false, error: String(e) }; }
}

Deno.serve(async (req) => {
  const t0 = Date.now();
  log(`=== RECEIPT PREVIEW V2 START (v${FUNCTION_VERSION}) ===`);
  if (req.method === 'OPTIONS') return new Response(null, { headers: corsHeaders });

  try {
    const sbUrl = Deno.env.get('SUPABASE_URL')!;
    const sbKey = Deno.env.get('SUPABASE_SERVICE_ROLE_KEY')!;
    const claudeKey = Deno.env.get('ANTHROPIC_X_API_KEY') || '';
    if (getVisionLlmProvider() === 'haiku' && !claudeKey) {
      return bffResponse(false, 'Configuration error', 'Anthropic API key not configured (RECEIPT_VISION_LLM=haiku)', {}, 500);
    }

    const sb = createClient(sbUrl, sbKey);
    const evalOk = hasEvalSecret(req);
    const body = await req.json();
    const { merchant_code, external_user_ref, images, language = 'en', mode = 'quick', check_date = true, eval_context, llm_config: rawLlmConfig } = body;

    if (AUTH_MODE === 'strict') {
      let authed = evalOk;
      if (!authed && merchant_code) {
        const adminMerchantId = await getMerchantIdByCode(sb, merchant_code);
        if (adminMerchantId) {
          const admin = await verifyAdminRequest(req, sb, adminMerchantId, corsHeaders);
          authed = admin.ok;
        }
      }
      if (!authed) {
        const member = await verifyMemberRequest(req, sb);
        authed = member.ok;
      }
      if (!authed) return authError(401, 'unauthorized', 'Authentication required', corsHeaders);
    }

    const llmConfig = evalOk ? parseLlmConfig(rawLlmConfig) : null;
    if (rawLlmConfig && !llmConfig) {
      log('llm_config ignored (missing/invalid X-OCR-Eval-Secret or invalid llm_config)');
    }
    if (llmConfig) log(`Eval LLM override: ${llmConfig.vision_model}`);

    if (!merchant_code) return bffResponse(false, 'Missing required fields', 'Required: merchant_code', {}, 400);

    const mid = await getMerchantIdByCode(sb, merchant_code);
    if (!mid) return bffResponse(false, 'Merchant not found', `Invalid merchant_code: ${merchant_code}`, {}, 400);

    const { futurepark_prompt, amount_prompt, store_id_prompt, benchmark_prompt, substore_prompt } = await getPrompts(sb);

    if (mode === 'eval') {
      const { store_code, random: randomMode = false, limit: qLimit, tags_filter } = body;
      const effectiveLimit = Math.min(qLimit || MAX_EVAL_BATCH_SIZE, MAX_EVAL_BATCH_SIZE);
      let selectionDesc = '';
      let groundTruth: any[] = [];

      if (store_code) {
        const storeCodes = Array.isArray(store_code) ? store_code : [store_code];
        selectionDesc = `store_code=${storeCodes.join(',')}`;
        const { data: allRows, error: gtError } = await sb.from('custom_futurepark_receipt_groundtruth').select('id, image_url, correct_result, store_code, tags').eq('merchant_id', mid).eq('is_active', true).or('review.is.null,review.eq.false');
        if (gtError) return bffResponse(false, 'Failed to load ground truth', gtError.message, {}, 500);
        if (!allRows || allRows.length === 0) return bffResponse(false, 'No ground truth data', 'No active test cases found', {}, 404);
        let filtered = allRows.filter((r: any) => storeCodes.includes(r.store_code ?? r.correct_result?.prediction_class));
        if (filtered.length === 0) return bffResponse(false, 'No matching test cases', `No ground truth rows with store_code in [${storeCodes.join(', ')}]`, {}, 404);
        if (randomMode) { filtered = shuffleArray(filtered); selectionDesc += ', random'; }
        groundTruth = filtered.slice(0, effectiveLimit);
        selectionDesc += `, ${groundTruth.length}/${filtered.length} available`;

      } else if (randomMode) {
        selectionDesc = 'random';
        let query = sb.from('custom_futurepark_receipt_groundtruth').select('id, image_url, correct_result, store_code, tags').eq('merchant_id', mid).eq('is_active', true).or('review.is.null,review.eq.false');
        if (tags_filter && Array.isArray(tags_filter)) { query = query.overlaps('tags', tags_filter); selectionDesc += `, tags=${tags_filter.join(',')}`; }
        const { data: allRows, error: gtError } = await query;
        if (gtError) return bffResponse(false, 'Failed to load ground truth', gtError.message, {}, 500);
        if (!allRows || allRows.length === 0) return bffResponse(false, 'No ground truth data', 'No active test cases found', {}, 404);
        groundTruth = shuffleArray(allRows).slice(0, effectiveLimit);
        selectionDesc += `, ${groundTruth.length}/${allRows.length} available`;

      } else {
        selectionDesc = 'sequential';
        let query = sb.from('custom_futurepark_receipt_groundtruth').select('id, image_url, correct_result, store_code, tags').eq('merchant_id', mid).eq('is_active', true).or('review.is.null,review.eq.false').order('created_at', { ascending: true }).limit(effectiveLimit);
        if (tags_filter && Array.isArray(tags_filter)) { query = query.overlaps('tags', tags_filter); selectionDesc += `, tags=${tags_filter.join(',')}`; }
        const { data: rows, error: gtError } = await query;
        if (gtError) return bffResponse(false, 'Failed to load ground truth', gtError.message, {}, 500);
        if (!rows || rows.length === 0) return bffResponse(false, 'No ground truth data', 'No active test cases found', {}, 404);
        groundTruth = rows;
        selectionDesc += `, ${groundTruth.length} cases`;
      }

      log(`Eval: ${groundTruth.length} test cases (${selectionDesc})`);

      const byField: Record<string, { pass: number; fail: number; skipped: number }> = {};
      for (const f of EVAL_FIELDS) byField[f] = { pass: 0, fail: 0, skipped: 0 };
      const failures: any[] = [];
      const perCase: any[] = [];
      let totalPassed = 0; let totalFailed = 0;
      // Benchmark verification is informational (not scored): every GT receipt is genuine,
      // so any 'no'/'uncertain' verdict here is a verifier false negative.
      const benchStats = { verified_yes: 0, verified_no: 0, verified_uncertain: 0, no_benchmark: 0, not_checked: 0, errors: 0 };

      for (let i = 0; i < groundTruth.length; i++) {
        const tc = groundTruth[i];
        const storeName = tc.correct_result?.store_name || 'unknown';
        log(`[${i + 1}/${groundTruth.length}] ${storeName}`);

        // todayDate is null in eval mode — historical GT receipts must not be anchored to today
        const { item, error, debug } = await runOcrOnImage(tc.image_url, `eval-${i}`, claudeKey, futurepark_prompt, amount_prompt, i > 0 ? 300 : 0, sb, mid, null, store_id_prompt, benchmark_prompt, substore_prompt);
        const gtStoreCode = tc.store_code ?? tc.correct_result?.prediction_class ?? null;

        if (error || !item) {
          log(`  ERROR: ${error}`);
          totalFailed++;
          perCase.push({ image_url: tc.image_url, store_name: storeName, store_code: gtStoreCode, error, passed: false, fields: {} });
          for (const f of EVAL_FIELDS) byField[f].fail++;
          continue;
        }

        let casePassed = true;
        const caseFields: Record<string, any> = {};
        for (const field of EVAL_FIELDS) {
          const expected = field === 'prediction_class'
            ? (gtStoreCode ?? tc.correct_result[field] ?? null)
            : tc.correct_result[field];
          const actual = item[field];
          const actualIsNull = actual === null || actual === undefined;
          const expectedNotNull = expected !== null && expected !== undefined;
          if (actualIsNull && expectedNotNull) {
            byField[field].skipped++;
            caseFields[field] = { expected: expected ?? null, actual: null, pass: null, skipped: true };
          } else if (field === 'prediction_class') {
            // Store resolution: GT store codes may be external_ref or store_code format —
            // pass when either identifier of the resolved store matches.
            const pass = compareField(field, expected, actual) ||
              (item.resolved_store_code != null && compareField(field, expected, item.resolved_store_code));
            byField[field][pass ? 'pass' : 'fail']++;
            caseFields[field] = { expected: expected ?? null, actual: actual ?? null, pass };
            if (!pass) { casePassed = false; failures.push({ image_url: tc.image_url, store_name: storeName, store_code: gtStoreCode, field, expected: expected ?? null, actual: actual ?? null }); }
          } else {
            const pass = compareField(field, expected, actual);
            byField[field][pass ? 'pass' : 'fail']++;
            caseFields[field] = { expected: expected ?? null, actual: actual ?? null, pass };
            if (!pass) { casePassed = false; failures.push({ image_url: tc.image_url, store_name: storeName, store_code: gtStoreCode, field, expected: expected ?? null, actual: actual ?? null }); }
          }
        }

        const bench = item.benchmark_verification;
        if (bench?.error) benchStats.errors++;
        else if (!bench?.checked && bench?.missing) benchStats.no_benchmark++;
        else if (!bench?.checked) benchStats.not_checked++;
        else if (bench.overall_authenticity === 'yes') benchStats.verified_yes++;
        else if (bench.overall_authenticity === 'no') benchStats.verified_no++;
        else benchStats.verified_uncertain++;

        if (casePassed) totalPassed++; else totalFailed++;
        perCase.push({
          image_url: tc.image_url, store_name: storeName, store_code: gtStoreCode,
          passed: casePassed, fields: caseFields,
          image_check: { readable: item.image_readable, quality: item.image_quality, note: item.image_readable_note },
          benchmark_verification: bench ?? null,
          claude_amt_error: debug?.claude_amt_error || null,
          claude_amt_raw: debug?.claude_amt_raw || null,
        });
      }

      const totalCases = groundTruth.length;
      const overallAccuracy = totalCases > 0 ? Math.round((totalPassed / totalCases) * 10000) / 10000 : 0;
      const resultSummary: Record<string, any> = {};
      for (const [field, counts] of Object.entries(byField)) {
        const decided = counts.pass + counts.fail;
        resultSummary[field] = {
          pass: counts.pass,
          fail: counts.fail,
          skipped: counts.skipped,
          accuracy: decided > 0 ? Math.round((counts.pass / decided) * 10000) / 10000 : 0
        };
      }
      // Informational, not part of extraction accuracy scoring.
      resultSummary._benchmark_verification = benchStats;

      const durationMs = Date.now() - t0;
      const { data: runData } = await sb.from('custom_futurepark_ocr_eval_runs').insert({
        merchant_id: mid,
        total_cases: totalCases,
        passed_cases: totalPassed,
        failed_cases: totalFailed,
        overall_accuracy: overallAccuracy,
        result_summary: resultSummary,
        failures,
        prompt_snapshot: {
          note: 'Eval delegates to receipt-preview-v2 (quick mode) — image-only LLM pipeline (Roboflow removed), prompts loaded live by edge function',
          edge_fn_version: FUNCTION_VERSION
        },
        run_duration_ms: durationMs,
        notes: selectionDesc
      }).select('id').single();

      log(`=== EVAL DONE in ${durationMs}ms — ${totalPassed}/${totalCases} passed (${Math.round(overallAccuracy * 100)}%) ===`);

      return bffResponse(true, 'Evaluation complete', `${totalPassed}/${totalCases} cases passed (${Math.round(overallAccuracy * 100)}%)`, {
        mode: 'eval',
        selection: selectionDesc,
        run_id: runData?.id || null,
        summary: { total_cases: totalCases, passed: totalPassed, failed: totalFailed, overall_accuracy: overallAccuracy, by_field: resultSummary },
        failures,
        per_case: perCase,
        duration_ms: durationMs
      }, 200);
    }

    if (!images || !Array.isArray(images)) return bffResponse(false, 'Missing required fields', 'Required: images[]', {}, 400);
    if (images.length === 0) return bffResponse(false, 'No images provided', null, {}, 400);
    if (mode === 'full' && !external_user_ref) return bffResponse(false, 'Missing required field', 'external_user_ref required for full mode', {}, 400);

    let creds = null;
    if (mode === 'full') { creds = await getCrmCredentials(sb, mid); if (!creds?.apiKey) return bffResponse(false, 'Configuration error', 'CRM credentials not configured', {}, 400); }

    const bid = crypto.randomUUID();
    const results: any[] = []; const urlMap = new Map<string, string>(); const errs: any[] = []; const dbg: any[] = [];
    const imgs = images.map((img: any, idx: number) => normalizeImageInput(img, idx, bid));
    const checkDateResolved = resolveFutureparkCheckDate(merchant_code, check_date, {
      bypassEnvLock: mode === 'eval',
    });
    logCheckDateResolution(log, checkDateResolved);
    const effectiveCheckDate = checkDateResolved.effectiveCheckDate;
    log(`Processing ${imgs.length} images, mode=${mode}`);

    if (mode === 'full') {
      for (const { id, base64, url } of imgs) {
        if (url) { urlMap.set(id, url); log(`Image ${id}: using provided URL`); }
        else { const r = await uploadToStorage(sb, base64!, mid, bid, id); if (r.url) urlMap.set(id, r.url); else errs.push({ fileId: id, error: 'storage_upload_failed', error_details: r.error }); }
      }
    }

    // Inject today's Bangkok date into Claude prompts for same-day merchants (quick/full only).
    // This anchors ambiguous/unreadable receipt dates to today, reducing false receipt_not_same_day rejections.
    // Eval mode never reaches this code path, so GT receipts are always unaffected.
    const isSameDayMerchant = effectiveCheckDate && SAME_DAY_MERCHANTS.some(m => merchant_code.toLowerCase().includes(m));
    const todayDateForPrompt = isSameDayMerchant ? getTodayBangkok() : null;
    if (todayDateForPrompt) log(`Today-anchor active: ${todayDateForPrompt}`);

    // Receipts are independent at extraction time — run them concurrently; batch-level
    // checks (same-batch duplicates, approval rules) run after all receipts return.
    const perImage = await Promise.all(imgs.map(async (img) => {
      if (errs.some(e => e.fileId === img.id)) return null;
      const imageUrl = urlMap.get(img.id) || img.url || null;
      const { item, error: ocrErr, debug } = await runOcrOnImage(
        imageUrl || img.url || '',
        img.id,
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
        llmConfig,
      );
      if (ocrErr || !item) {
        return { id: img.id, item: null, debug, err: { fileId: img.id, error: 'ocr_failed', error_details: ocrErr, image_url: imageUrl } };
      }
      item.fileId = img.id;
      if (eval_context && !item.llm && debug?.vision_llm_model) {
        item.llm = {
          vision_model: debug.vision_llm_model.model,
          provider: debug.vision_llm_model.provider,
        };
      }
      log(`Done ${img.id}: fp=${item.belongs_to_futurepark}, amt=${item.net_amount_after_discount}, store=${item.prediction_class}, bench=${item.benchmark_verification?.overall_authenticity ?? 'n/a'}`);
      return { id: img.id, item, debug, err: null };
    }));
    for (const r of perImage) {
      if (!r) continue;
      dbg.push(r.debug);
      if (r.err) { errs.push(r.err); continue; }
      results.push(r.item);
    }

    const checkSameDay = effectiveCheckDate && SAME_DAY_MERCHANTS.some(m => merchant_code.toLowerCase().includes(m));
    const todayBkk = getTodayBangkok();

    const tr: Record<string, Record<string, string>> = {
      'duplicate_receipt': { 'en': 'This receipt has already been used to collect points', 'th': '\u0e43\u0e1a\u0e40\u0e2a\u0e23\u0e47\u0e08\u0e19\u0e35\u0e49\u0e16\u0e39\u0e01\u0e43\u0e0a\u0e49\u0e2a\u0e30\u0e2a\u0e21\u0e04\u0e30\u0e41\u0e19\u0e19\u0e41\u0e25\u0e49\u0e27' },
      'not_futurepark_receipt': { 'en': 'Not a Future Park receipt', 'th': '\u0e44\u0e21\u0e48\u0e43\u0e0a\u0e48\u0e43\u0e1a\u0e40\u0e2a\u0e23\u0e47\u0e08\u0e1f\u0e34\u0e27\u0e40\u0e08\u0e2d\u0e23\u0e4c\u0e1e\u0e32\u0e23\u0e4c\u0e04' },
      'uncertain_futurepark': { 'en': 'Cannot verify Future Park receipt', 'th': '\u0e44\u0e21\u0e48\u0e2a\u0e32\u0e21\u0e32\u0e23\u0e16\u0e22\u0e37\u0e19\u0e22\u0e31\u0e19\u0e43\u0e1a\u0e40\u0e2a\u0e23\u0e47\u0e08' },
      'low_confidence': { 'en': 'Could not identify store', 'th': '\u0e44\u0e21\u0e48\u0e2a\u0e32\u0e21\u0e32\u0e23\u0e16\u0e23\u0e30\u0e1a\u0e38\u0e23\u0e49\u0e32\u0e19\u0e04\u0e49\u0e32' },
      'unclear_image': { 'en': 'Unclear image', 'th': '\u0e20\u0e32\u0e1e\u0e44\u0e21\u0e48\u0e0a\u0e31\u0e14\u0e40\u0e08\u0e19' },
      'multiple_receipts': { 'en': 'Multiple receipts in one photo — needs manual review', 'th': '\u0e1e\u0e1a\u0e43\u0e1a\u0e40\u0e2a\u0e23\u0e47\u0e08\u0e21\u0e32\u0e01\u0e01\u0e27\u0e48\u0e32 1 \u0e43\u0e1a\u0e43\u0e19\u0e20\u0e32\u0e1e\u0e40\u0e14\u0e35\u0e22\u0e27 \u2014 \u0e15\u0e49\u0e2d\u0e07\u0e15\u0e23\u0e27\u0e08\u0e2a\u0e2d\u0e1a\u0e14\u0e49\u0e27\u0e22\u0e15\u0e19\u0e40\u0e2d\u0e07' },
      'receipt_copy_or_reprint': { 'en': 'This receipt is a copy or reprint', 'th': '\u0e43\u0e1a\u0e40\u0e2a\u0e23\u0e47\u0e08\u0e40\u0e1b\u0e47\u0e19\u0e2a\u0e33\u0e40\u0e19\u0e32\u0e2b\u0e23\u0e37\u0e2d\u0e1e\u0e34\u0e21\u0e1e\u0e4c\u0e0b\u0e49\u0e33' },
      'extraction_failed': { 'en': 'Could not extract receipt data', 'th': '\u0e44\u0e21\u0e48\u0e2a\u0e32\u0e21\u0e32\u0e23\u0e16\u0e2d\u0e48\u0e32\u0e19\u0e02\u0e49\u0e2d\u0e21\u0e39\u0e25\u0e43\u0e1a\u0e40\u0e2a\u0e23\u0e47\u0e08' },
      'receipt_not_same_day': { 'en': 'Receipt date does not match today', 'th': '\u0e27\u0e31\u0e19\u0e17\u0e35\u0e48\u0e43\u0e19\u0e43\u0e1a\u0e40\u0e2a\u0e23\u0e47\u0e08\u0e44\u0e21\u0e48\u0e15\u0e23\u0e07\u0e01\u0e31\u0e1a\u0e27\u0e31\u0e19\u0e19\u0e35\u0e49' },
      [RECEIPT_FUTURE_DATE_CODE]: RECEIPT_FUTURE_DATE_MESSAGES,
      'receipt_number_missing': { 'en': 'Receipt number could not be read — pending review', 'th': '\u0e44\u0e21\u0e48\u0e2a\u0e32\u0e21\u0e32\u0e23\u0e16\u0e2d\u0e48\u0e32\u0e19\u0e40\u0e25\u0e02\u0e17\u0e35\u0e48\u0e43\u0e1a\u0e40\u0e2a\u0e23\u0e47\u0e08 — \u0e23\u0e2d\u0e15\u0e23\u0e27\u0e08\u0e2a\u0e2d\u0e1a' },
      'store_not_found': { 'en': 'Store could not be identified — pending review', 'th': '\u0e44\u0e21\u0e48\u0e2a\u0e32\u0e21\u0e32\u0e23\u0e16\u0e23\u0e30\u0e1a\u0e38\u0e23\u0e49\u0e32\u0e19\u0e04\u0e49\u0e32 — \u0e23\u0e2d\u0e15\u0e23\u0e27\u0e08\u0e2a\u0e2d\u0e1a' },
      'benchmark_missing': { 'en': 'No reference receipt for this store — pending review', 'th': '\u0e23\u0e49\u0e32\u0e19\u0e04\u0e49\u0e32\u0e19\u0e35\u0e49\u0e22\u0e31\u0e07\u0e44\u0e21\u0e48\u0e21\u0e35\u0e43\u0e1a\u0e40\u0e2a\u0e23\u0e47\u0e08\u0e15\u0e31\u0e27\u0e2d\u0e22\u0e48\u0e32\u0e07 — \u0e23\u0e2d\u0e15\u0e23\u0e27\u0e08\u0e2a\u0e2d\u0e1a' },
      'benchmark_verification_failed': { 'en': 'Receipt could not be verified against store reference — pending review', 'th': '\u0e44\u0e21\u0e48\u0e2a\u0e32\u0e21\u0e32\u0e23\u0e16\u0e22\u0e37\u0e19\u0e22\u0e31\u0e19\u0e43\u0e1a\u0e40\u0e2a\u0e23\u0e47\u0e08\u0e01\u0e31\u0e1a\u0e43\u0e1a\u0e40\u0e2a\u0e23\u0e47\u0e08\u0e15\u0e31\u0e27\u0e2d\u0e22\u0e48\u0e32\u0e07\u0e02\u0e2d\u0e07\u0e23\u0e49\u0e32\u0e19 — \u0e23\u0e2d\u0e15\u0e23\u0e27\u0e08\u0e2a\u0e2d\u0e1a' }
    };
    const tl = (c: string, l: string) => tr[c]?.[l] || tr[c]?.['en'] || c;

    const normRn = (s: any) => String(s ?? '').replace(/[^A-Z0-9]/gi, '').toUpperCase().replace(/O/g, '0');
    const fin = results.map(item => {
      const f: string[] = [];
      if (item.is_clear === false) f.push('unclear_image');
      if (item.multiple_receipts === true) f.push('multiple_receipts');
      if (item.is_reprint_or_copy === true) f.push('receipt_copy_or_reprint');
      // Same-batch duplicate: receipt number equality (primary); datetime+amount only when RN null.
      const sameBatchDup = results.some(o => o.fileId !== item.fileId && (
        (item.receipt_number && o.receipt_number && normRn(o.receipt_number) === normRn(item.receipt_number)) ||
        (!item.receipt_number && item.receipt_datetime && item.net_amount_after_discount && o.receipt_datetime === item.receipt_datetime && o.net_amount_after_discount === item.net_amount_after_discount)
      ));
      if (sameBatchDup) f.push('duplicate_receipt');
      if (item.belongs_to_futurepark === 'no') f.push('not_futurepark_receipt');
      if (item.belongs_to_futurepark === 'uncertain') f.push('uncertain_futurepark');
      if (item.prediction_confidence !== null && item.prediction_confidence < MIN_CONFIDENCE) f.push('low_confidence');
      if (item.receipt_datetime) {
        const rd = getReceiptDateBangkok(item.receipt_datetime);
        if (rd && rd > todayBkk) {
          f.push(RECEIPT_FUTURE_DATE_CODE);
          log(`Future-date check failed: receipt=${rd}, today=${todayBkk}`);
        } else if (checkSameDay && rd && rd !== todayBkk) {
          f.push('receipt_not_same_day');
          log(`Same-day check failed: receipt=${rd}, today=${todayBkk}`);
        }
      }
      const url = urlMap.get(item.fileId) || null;
      const he = f.length > 0;
      return { ...item, id: item.fileId, image_url: url, error: he, failures: f, failures_translated: f.map(c => tl(c, language)), error_reason: he ? f[0] : null, error_reason_translated: he ? tl(f[0], language) : null };
    });

    errs.forEach(err => { fin.push({ fileId: err.fileId, id: err.fileId, image_url: err.image_url || null, is_clear: true, error: true, failures: [err.error], failures_translated: [err.error_details || err.error], error_reason: err.error, error_reason_translated: err.error_details || err.error }); });

    const approvalRuleCount = await flagItemsByApprovalRules(sb, mid, fin, language);
    if (approvalRuleCount > 0) log(`Approval rules: ${approvalRuleCount} items flagged for review`);

    // Soft-fail gates → manual review (approval_required), never hard-block the member:
    //   store_not_found                 store could not be resolved against store_master
    //   benchmark_missing               resolved store has no benchmark receipt images
    //   benchmark_verification_failed   verifier answered No or Uncertain
    //   receipt_number_missing          restored 2026-07-06 (receipt-ID-primary duplicate policy)
    const softFail = (item: any, code: string) => {
      item.approval_required = true;
      const reason = tl(code, language);
      item.failures = [...(item.failures || []), code];
      item.failures_translated = [...(item.failures_translated || []), reason];
      if (!item.error_reason) { item.error_reason = code; item.error_reason_translated = reason; }
      log(`${item.fileId}: ${code} → soft-fail (approval_required)`);
    };
    for (const item of fin) {
      if (item.error) continue;
      if (item.store_resolved === false) softFail(item, 'store_not_found');
      const bench = item.benchmark_verification;
      if (bench?.missing) softFail(item, 'benchmark_missing');
      else if (bench?.checked && bench.overall_authenticity !== 'yes') softFail(item, 'benchmark_verification_failed');
      if (item.receipt_number === null || item.receipt_number === undefined || item.receipt_number === '') softFail(item, 'receipt_number_missing');
    }

    const pc = fin.filter(r => !r.error && !r.approval_required).length;
    const fc = fin.filter(r => r.error).length;
    const rc = fin.filter(r => r.approval_required).length;

    let crm = null;
    if (mode === 'full' && creds && external_user_ref) {
      const pi = fin.filter(r => !r.error && !r.approval_required);
      for (const item of pi) { item.crm_upload_result = await crmUpload(sb, creds, mid, item, item.image_url, external_user_ref); }
      if (pi.length > 0) {
        const pv = await crmPreview(creds, external_user_ref);
        if (pv.success) { crm = pv.data; const tpls = crm?.data?.receipt_templates || []; pi.forEach((r: any) => { const t = tpls.find((t: any) => t.receipt_image_urls?.some((u: string) => u === r.image_url)); r.crm_estimated_points = t?.estimated_point || 0; if (t) r.crm_template_id = t.template_id; }); }
      }
    }

    log(`=== DONE in ${Date.now() - t0}ms ===`);
    const storeIdentificationRaw =
      fin.length === 1 && fin[0]?.store_identification_raw
        ? fin[0].store_identification_raw
        : undefined;
    return bffResponse(true, 'Receipt preview complete', null, {
      mode,
      batch_id: bid,
      summary: { total: images.length, passed: pc, failed: fc, approval_required: rc },
      results: fin,
      ...(storeIdentificationRaw ? { store_identification_raw: storeIdentificationRaw } : {}),
      _debug: { version: FUNCTION_VERSION, items: dbg },
      crm_batch_preview: mode === 'full' ? crm : null
    }, 200);

  } catch (error: any) {
    log(`FATAL: ${error?.name}: ${error?.message}`);
    return bffResponse(false, 'System error', `${error?.name || 'Error'}: ${error?.message || String(error)}`, { _debug: { fatal: true, version: FUNCTION_VERSION } }, 500);
  }
});
