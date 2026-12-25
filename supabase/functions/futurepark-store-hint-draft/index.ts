import "jsr:@supabase/functions-js/edge-runtime.d.ts";
import { createClient, type SupabaseClient } from 'https://esm.sh/@supabase/supabase-js@2.38.4';
import { parseJsonFromLlmText } from '../_shared/llm-json-parse.ts';
import { callOpenRouterChat } from '../_shared/openrouter.ts';

/**
 * Admin store hints tool: AI drafts the missing OCR hint fields of one FuturePark store from its
 * latest approved Self-Service receipts and stores the result as a draft for Support to review.
 * Reads and writes only through bff_futurepark_*, so merchant scoping and the readiness rule come from
 * the BFFs. Never writes store_master or the hints table.
 *
 * Admin call: caller's admin JWT, body { store_code, auto? }. auto = started by the page on open: access is
 * checked with the admin's JWT, the draft is saved under service role ("AI (auto)").
 * Nightly call (pg_cron futurepark-store-hint-autodraft): x-cron-secret, body { mode: 'nightly', limit }.
 * Claims the next stores via fn_futurepark_store_hint_autodraft_claim and drafts them in parallel under
 * service role, so the draft has no admin (created_by NULL = "AI (auto)").
 */

const corsHeaders = {
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Headers': 'authorization, x-client-info, apikey, content-type, x-merchant-id, x-merchant-code, x-cron-secret',
};

const PROMPT_KEY = 'store_hint_draft';
const CRON_SECRET_NAME = 'futurepark_store_hint_cron_secret';
const NIGHTLY_BATCH_SIZE = 5;
/** Same model as production receipt OCR (vision-llm.ts getProductionLlmConfig().vision_model). */
const OPENROUTER_DEFAULT_VISION_MODEL = 'google/gemini-3.8-flash';
const TEXT_FIELDS = [
  'primary_name',
  'receipt_number_example',
  'receipt_date_raw_example',
  'receipt_date_standardized_example',
  'net_amount_label',
  'futurepark_text_example',
] as const;
const CONFIDENCES = new Set(['high', 'medium', 'low']);

type Receipt = { id: string; image: string };
type DraftField = { value: unknown; confidence: string; receipt_id: string | null; receipt_ids?: string[] };
type DraftOutcome = { ok: boolean; status: number; title: string; data: Record<string, unknown> | null };
type ClaimedStore = { attempt_id: string; merchant_id: string; store_code: string };

function respond(success: boolean, title: string | null, data: Record<string, unknown> | null, status = 200) {
  return new Response(JSON.stringify({ success, title, description: null, data }), {
    status,
    headers: { ...corsHeaders, 'Content-Type': 'application/json' },
  });
}

function confidenceOf(raw: any): string {
  const c = String(raw?.confidence ?? '').toLowerCase();
  return CONFIDENCES.has(c) ? c : 'low';
}

function receiptAt(receipts: Receipt[], index: unknown): Receipt | null {
  const i = Number(index);
  return Number.isInteger(i) && i >= 1 && i <= receipts.length ? receipts[i - 1] : null;
}

function normalizeDraft(llm: any, missing: string[], receipts: Receipt[]): Record<string, DraftField> {
  const out: Record<string, DraftField> = {};
  for (const key of TEXT_FIELDS) {
    if (!missing.includes(key)) continue;
    const raw = llm?.[key];
    const value = typeof raw?.value === 'string' && raw.value.trim() ? raw.value.trim() : null;
    out[key] = { value, confidence: value ? confidenceOf(raw) : 'low', receipt_id: receiptAt(receipts, raw?.receipt_index)?.id ?? null };
  }
  if (missing.includes('aliases')) {
    const raw = llm?.aliases;
    const list = Array.isArray(raw?.value)
      ? [...new Set(raw.value.filter((v: unknown) => typeof v === 'string' && v.trim()).map((v: string) => v.trim()))]
      : [];
    out.aliases = { value: list, confidence: list.length ? confidenceOf(raw) : 'low', receipt_id: receiptAt(receipts, raw?.receipt_index)?.id ?? null };
  }
  if (missing.includes('benchmark_receipts')) {
    const raw = llm?.benchmark_receipts;
    const picked = (Array.isArray(raw?.receipt_indexes) ? raw.receipt_indexes : [])
      .map((i: unknown) => receiptAt(receipts, i))
      .filter((r: Receipt | null): r is Receipt => r !== null);
    const unique = [...new Map(picked.map((r: Receipt) => [r.id, r])).values()].slice(0, 2) as Receipt[];
    out.benchmark_receipts = {
      value: unique.map((r) => r.image),
      confidence: unique.length ? confidenceOf(raw) : 'low',
      receipt_id: unique[0]?.id ?? null,
      receipt_ids: unique.map((r) => r.id),
    };
  }
  return out;
}

/** Service-role BFF client: no admin, so the draft is saved as "AI (auto)". */
function systemCaller(sbUrl: string, serviceKey: string, merchantHeader: Record<string, string>) {
  return createClient(sbUrl, serviceKey, { global: { headers: merchantHeader }, auth: { persistSession: false } });
}

/**
 * `reader` loads the store (the admin's JWT, so access is checked as that admin); `writer` saves the draft
 * and decides who it is recorded under.
 */
async function draftStore(
  reader: SupabaseClient,
  writer: SupabaseClient,
  service: SupabaseClient,
  storeCode: string,
): Promise<DraftOutcome> {
  const fail = (title: string, status: number, data: Record<string, unknown> | null = null): DraftOutcome => ({
    ok: false,
    status,
    title,
    data,
  });

  const { data: detail, error: detailError } = await reader.rpc('bff_futurepark_get_store_hint_detail', {
    p_store_code: storeCode,
  });
  if (detailError) return fail(detailError.message, 400);
  if (!detail?.success) return fail(detail?.title ?? 'Store not available', 403, detail?.data ?? null);

  const missing: string[] = detail.data.store.missing_fields ?? [];
  const receipts: Receipt[] = (detail.data.receipts ?? []).filter((r: Receipt) => r?.image);
  if (missing.length === 0) return fail('This store has no missing fields', 400);
  if (receipts.length === 0) return fail('No approved receipts with images for this store', 400);

  const { data: promptRow, error: promptError } = await service
    .from('custom_futureparkocrprompts')
    .select('prompt_text')
    .eq('prompt_key', PROMPT_KEY)
    .maybeSingle();
  if (promptError || !promptRow?.prompt_text) return fail(`Prompt ${PROMPT_KEY} not found`, 500);

  const prompt = promptRow.prompt_text
    .replaceAll('{{store_name}}', detail.data.store.store_name ?? storeCode)
    .replaceAll('{{fields}}', missing.join(', '))
    .replaceAll('{{receipt_count}}', String(receipts.length));

  const content: Array<Record<string, unknown>> = [{ type: 'text', text: prompt }];
  receipts.forEach((r, i) => {
    content.push({ type: 'text', text: `Receipt ${i + 1}` });
    content.push({ type: 'image_url', image_url: { url: r.image } });
  });

  const model = Deno.env.get('RECEIPT_OPENROUTER_VISION_MODEL') || OPENROUTER_DEFAULT_VISION_MODEL;
  const llm = await callOpenRouterChat(service, {
    model,
    messages: [{ role: 'user', content }],
    json: true,
    thinking_level: 'low',
  });
  const parsed = parseJsonFromLlmText(llm.text);
  if (!parsed.result) return fail(`AI response could not be read: ${parsed.error}`, 502);

  const aiValues = normalizeDraft(parsed.result, missing, receipts);
  const { data: saved, error: saveError } = await writer.rpc('bff_futurepark_save_store_hint_draft', {
    p_store_code: storeCode,
    p_action: 'ai_draft',
    p_values: aiValues,
    p_source_receipt_ids: receipts.map((r) => r.id),
    p_model: llm.model,
  });
  if (saveError) return fail(saveError.message, 500);
  if (!saved?.success) return fail(saved?.title ?? 'Could not save the draft', 400, saved?.data ?? null);

  return {
    ok: true,
    status: 200,
    title: 'AI draft ready',
    data: { draft_id: saved.data.draft_id, ai_values: aiValues, model: llm.model },
  };
}

async function runNightly(req: Request, body: any, sbUrl: string, serviceKey: string, service: SupabaseClient) {
  const secret = (req.headers.get('x-cron-secret') || '').trim();
  const { data: secretOk, error: secretError } = await service.rpc('fn_verify_internal_cron_secret', {
    p_name: CRON_SECRET_NAME,
    p_secret: secret,
  });
  if (secretError || secretOk !== true) return respond(false, 'Invalid cron secret', null, 401);

  const limit = Number.isInteger(body?.limit) ? body.limit : NIGHTLY_BATCH_SIZE;
  const { data: claimed, error: claimError } = await service.rpc('fn_futurepark_store_hint_autodraft_claim', {
    p_limit: limit,
  });
  if (claimError) return respond(false, claimError.message, null, 500);

  const results = await Promise.all(
    ((claimed ?? []) as ClaimedStore[]).map(async (job) => {
      const caller = systemCaller(sbUrl, serviceKey, { 'x-merchant-id': job.merchant_id });
      let outcome: DraftOutcome;
      try {
        outcome = await draftStore(caller, caller, service, job.store_code);
      } catch (e: any) {
        outcome = { ok: false, status: 500, title: e?.message ?? String(e), data: null };
      }
      await service.rpc('fn_futurepark_store_hint_autodraft_finish', {
        p_attempt_id: job.attempt_id,
        p_ok: outcome.ok,
        p_draft_id: outcome.ok ? outcome.data?.draft_id ?? null : null,
        p_error: outcome.ok ? null : outcome.title,
      });
      if (!outcome.ok) console.error('[futurepark-store-hint-draft] nightly', job.store_code, outcome.title);
      return { store_code: job.store_code, ok: outcome.ok, error: outcome.ok ? null : outcome.title };
    }),
  );

  const drafted = results.filter((r) => r.ok).length;
  return respond(true, `Drafted ${drafted} of ${results.length} stores`, { results });
}

Deno.serve(async (req) => {
  if (req.method === 'OPTIONS') return new Response(null, { headers: corsHeaders });
  if (req.method !== 'POST') return respond(false, 'Method not allowed', null, 405);

  const body = await req.json().catch(() => ({}));
  const sbUrl = Deno.env.get('SUPABASE_URL')!;
  const serviceKey = Deno.env.get('SUPABASE_SERVICE_ROLE_KEY')!;
  const service = createClient(sbUrl, serviceKey, { auth: { persistSession: false } });

  try {
    if (body?.mode === 'nightly') return await runNightly(req, body, sbUrl, serviceKey, service);

    const authHeader = req.headers.get('Authorization');
    if (!authHeader) return respond(false, 'Not signed in', null, 401);

    const storeCode = typeof body?.store_code === 'string' ? body.store_code : '';
    if (!storeCode) return respond(false, 'store_code is required', null, 400);

    const forwarded: Record<string, string> = { Authorization: authHeader };
    for (const h of ['x-merchant-id', 'x-merchant-code']) {
      const v = req.headers.get(h);
      if (v) forwarded[h] = v;
    }
    const asAdmin = createClient(sbUrl, Deno.env.get('SUPABASE_ANON_KEY')!, {
      global: { headers: forwarded },
      auth: { persistSession: false },
    });

    // auto: the page started the draft on open (not the Draft button). draftStore reads the store with the admin's
    // JWT before anything is written, so only FuturePark admins (the only merchant the tool serves) reach the write.
    const writer = body?.auto === true ? systemCaller(sbUrl, serviceKey, { 'x-merchant-code': 'futurepark' }) : asAdmin;
    const outcome = await draftStore(asAdmin, writer, service, storeCode);
    return respond(outcome.ok, outcome.title, outcome.data, outcome.status);
  } catch (e: any) {
    console.error('[futurepark-store-hint-draft]', e);
    return respond(false, e?.message ?? String(e), null, 500);
  }
});
