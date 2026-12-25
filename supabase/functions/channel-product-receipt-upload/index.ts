import 'jsr:@supabase/functions-js/edge-runtime.d.ts';
import { createClient } from 'https://esm.sh/@supabase/supabase-js@2.38.4';
import { processOneReceipt } from './lib/pipeline.ts';
import { createRequestBudget } from './lib/request-budget.ts';
import { isChannelOcrEnabled } from './lib/feature-flags.ts';
import {
  authError,
  hasEvalSecret,
  isServiceRoleBearer,
  verifyMemberRequest,
} from './lib/request-auth.ts';
import { corsHeaders, jsonResponse, log } from './lib/utils.ts';
import type { UploadRequest } from './lib/types.ts';

const FUNCTION_VERSION = 87;
const LOG_DETAILS_MAX = 500;
const LARK_DETAILS_MAX = 300;

type FailureLog = { index: number; status: string; error?: string; details: string | null };

function notifyLarkFailures(args: {
  batchId: string;
  merchantId: string;
  merchantCode: string;
  total: number;
  failures: FailureLog[];
}) {
  const webhook = (Deno.env.get('LARK_CHANNEL_OCR_WEBHOOK_URL') || '').trim();
  if (!webhook) return;

  const time = new Date().toLocaleString('en-GB', { timeZone: 'Asia/Bangkok' });
  const text = [
    '[Channel OCR] อัปโหลดใบเสร็จไม่สำเร็จ',
    `ร้าน: ${args.merchantCode} (${args.merchantId})`,
    `ล้ม: ${args.failures.length}/${args.total} รูป`,
    `เวลา: ${time}`,
    `batch: ${args.batchId}`,
    ...args.failures.map((f) =>
      `- รูปที่ ${f.index + 1}: ${f.error}${f.details ? ` — ${f.details.slice(0, LARK_DETAILS_MAX)}` : ''}`
    ),
  ].join('\n');

  const send = fetch(webhook, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ msg_type: 'text', content: { text } }),
  })
    .then(async (res) => {
      const body = (await res.json().catch(() => null)) as { code?: number; msg?: string } | null;
      if (!res.ok || (body?.code ?? 0) !== 0) {
        log(`Lark alert failed: HTTP ${res.status} code=${body?.code} msg=${body?.msg}`);
      }
    })
    .catch((e) => log(`Lark alert failed: ${e}`));
  EdgeRuntime.waitUntil(send);
}

type EvalUploadRequest = UploadRequest & {
  merchant_id?: string;
  user_id?: string;
  seller_code?: string;
};

function mapResult(row: Awaited<ReturnType<typeof processOneReceipt>>) {
  const base = {
    index: row.index,
    status: row.status,
    points: row.points ?? 0,
    eligible_amount: row.eligible_amount ?? 0,
    reasons: row.reasons ?? [],
    receipt_upload_id: row.receipt_upload_id ?? null,
    purchase_ledger_id: row.purchase_ledger_id ?? null,
    error: row.error,
    details: row.details,
  };
  if (!row.dry_run) return base;
  return {
    ...base,
    dry_run: true,
    route: row.route ?? null,
    receipt_number: row.receipt_number ?? null,
    store_attribute_id: row.store_attribute_id ?? null,
    ocr_suggestions: row.ocr_suggestions ?? null,
    roboflow_source: row.roboflow_source ?? null,
    image_url: row.image_url ?? null,
  };
}

Deno.serve(async (req) => {
  const started = Date.now();
  log(`=== START v${FUNCTION_VERSION} ===`);

  if (req.method === 'OPTIONS') {
    return new Response(null, { headers: corsHeaders });
  }

  if (req.method !== 'POST') {
    return jsonResponse({ success: false, code: 'method_not_allowed' }, 405);
  }

  try {
    const supabaseUrl = Deno.env.get('SUPABASE_URL')!;
    const serviceKey = Deno.env.get('SUPABASE_SERVICE_ROLE_KEY')!;
    const supabase = createClient(supabaseUrl, serviceKey);

    const body = (await req.json()) as EvalUploadRequest;
    const imageUrls = (body.image_urls ?? []).map((u) => u?.trim()).filter(Boolean) as string[];

    if (!imageUrls.length) {
      return jsonResponse({ success: false, code: 'missing_images', error: 'Required: image_urls[]' }, 400);
    }

    const evalSecret = hasEvalSecret(req);
    const serviceEval = body.dry_run === true && (await isServiceRoleBearer(req));

    let merchantId: string;
    let member: { userId: string };
    let evalOverrides = evalSecret;

    if (serviceEval) {
      const mid = body.merchant_id?.trim();
      const uid = body.user_id?.trim();
      if (!mid || !uid) {
        return jsonResponse({
          success: false,
          code: 'eval_missing_context',
          error: 'Service dry_run requires merchant_id and user_id in JSON body',
        }, 400);
      }
      const { data: account, error: accountError } = await supabase
        .from('user_accounts')
        .select('id')
        .eq('id', uid)
        .eq('merchant_id', mid)
        .maybeSingle();
      if (accountError || !account) {
        return authError(401, 'unauthorized', 'user_id not found for merchant');
      }
      merchantId = mid;
      member = { userId: uid };
      evalOverrides = true;
      log(`dry_run service eval merchant=${merchantId} user=${uid}`);
    } else {
      const memberAuth = await verifyMemberRequest(req, supabase);
      if (!memberAuth.ok) return memberAuth.response;
      merchantId = memberAuth.merchantId;
      member = { userId: memberAuth.userId };
    }

    if (!(await isChannelOcrEnabled(supabase, merchantId))) {
      return authError(403, 'channel_ocr_disabled', 'Channel OCR is not enabled for this merchant');
    }

    const dryRun = body.dry_run === true && (evalSecret || serviceEval);
    if (body.dry_run === true && !dryRun) {
      return jsonResponse({
        success: false,
        code: 'eval_forbidden',
        error: 'dry_run requires X-OCR-Eval-Secret or service-role Authorization',
      }, 403);
    }

    if (dryRun) {
      log('dry_run eval mode — skipping DB persist');
    }

    const mockOcr = evalOverrides ? (body.mock_ocr ?? null) : null;
    const storeAttributeOverride = evalOverrides
      ? (body.store_attribute_id?.trim() ?? body.earning_channel_id?.trim() ?? null)
      : null;

    const batchId = crypto.randomUUID();
    const requestBudget = createRequestBudget(started);
    const results = [];

    for (let i = 0; i < imageUrls.length; i++) {
      log(`Processing image ${i + 1}/${imageUrls.length} batch=${batchId} dry_run=${dryRun}`);
      const result = await processOneReceipt(supabase, {
        merchantId,
        member,
        storeAttributeOverride,
        storeId: body.store_id ?? null,
        userTel: body.user_tel ?? null,
        userFullName: body.user_full_name ?? null,
        sellerCode: body.seller_code?.trim() || null,
        outcomeType: body.outcome_type ?? null,
        outcomeMissionId: body.outcome_mission_id ?? null,
        outcomeChannelId: body.earning_channel_id ?? null,
        batchId,
        index: i,
        imageInput: { url: imageUrls[i] },
        mockOcr,
        allowEvalOverrides: evalOverrides,
        dryRun,
        requestBudget,
      });
      results.push(mapResult(result));
    }

    const summary = {
      total: imageUrls.length,
      approved: results.filter((r) => r.status === 'approved').length,
      pending: results.filter((r) => r.status === 'pending').length,
      rejected: results.filter((r) => r.status === 'rejected').length,
      error: results.filter((r) => r.error).length,
    };

    const merchantCode = (req.headers.get('x-merchant-code') || '').trim() || '-';
    const failures: FailureLog[] = results
      .filter((r) => r.error)
      .map((r) => ({
        index: r.index,
        status: r.status,
        error: r.error,
        details: r.details?.slice(0, LOG_DETAILS_MAX) ?? null,
      }));
    if (failures.length) {
      log(`ERRORS batch=${batchId} merchant=${merchantId} merchant_code=${merchantCode} failures=${JSON.stringify(failures)}`);
      if (!dryRun) {
        notifyLarkFailures({ batchId, merchantId, merchantCode, total: imageUrls.length, failures });
      }
    }

    log(`=== DONE in ${Date.now() - started}ms batch=${batchId} merchant=${merchantId} merchant_code=${merchantCode} summary=${JSON.stringify(summary)} dry_run=${dryRun} ===`);

    return jsonResponse({
      success: summary.error === 0,
      batch_id: batchId,
      eval_mode: dryRun,
      function_version: FUNCTION_VERSION,
      summary,
      results,
    });
  } catch (e) {
    log(`FATAL: ${e}`);
    return jsonResponse({ success: false, code: 'system_error', error: String(e) }, 500);
  }
});
