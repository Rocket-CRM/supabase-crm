import type { SupabaseClient } from 'https://esm.sh/@supabase/supabase-js@2.38.4';
import { jevPickReceiptStore, jevPickSalesChannel } from './jev-decisions.ts';
import { callReceiptLlm } from './receipt-llm.ts';
import type { RequestBudget } from './request-budget.ts';
import { log } from './utils.ts';
import type { OcrSalesChannel, ReceiptStoreResolution } from './channel-resolve.ts';
import { extractBranchFromSaleSectionOcr } from './receipt-branch-ocr.ts';
import type { RoboflowResult } from './types.ts';

type StoreRow = {
  id: string;
  store_code: string;
  store_name: string;
  hint_receipt_storename: unknown;
  substore_hints: string | null;
};

function receiptContext(robo: RoboflowResult, extra?: Record<string, unknown>) {
  return {
    channel_class: robo.channel_class,
    channel_confidence: robo.channel_confidence,
    channel_id: robo.channel_id,
    channel_evidence: robo.channel_evidence,
    branch_name: robo.branch_name,
    sale_section_ocr: robo.sale_section_ocr?.substring(0, 3500) ?? '',
    ...extra,
  };
}

/** Pick exactly one configured sales channel when deterministic match fails or is ambiguous. */
export async function llmPickSalesChannel(
  supabase: SupabaseClient,
  merchantId: string,
  channels: OcrSalesChannel[],
  robo: RoboflowResult,
  requestBudget?: RequestBudget,
): Promise<{ storeAttributeId: string; channelName: string; confidence: number | null } | null> {
  if (!channels.length) return null;

  const llmOpts = requestBudget
    ? { maxAttempts: 1, deadlineMs: requestBudget.deadlineMs }
    : undefined;

  const jev = await jevPickSalesChannel(supabase, merchantId, channels, receiptContext(robo));
  if (jev) {
    return {
      storeAttributeId: jev.storeAttributeId,
      channelName: jev.channelName,
      confidence: jev.confidence,
    };
  }

  const prompt = [
    'You disambiguate which sales channel issued this receipt.',
    'Return STRICT JSON only: { "store_attribute_id": "<uuid>", "confidence": 0.0-1.0, "reason": "..." }',
    'You MUST pick store_attribute_id from CONFIGURED_CHANNELS only.',
    '',
    'CONFIGURED_CHANNELS:',
    JSON.stringify(
      channels.map((c) => ({
        store_attribute_id: c.id,
        code: c.attribute_code,
        name: c.attribute_name,
      })),
      null,
      2,
    ),
    '',
    'RECEIPT CONTEXT:',
    JSON.stringify(receiptContext(robo), null, 2),
  ].join('\n');

  const llm = await callReceiptLlm(supabase, prompt, null, llmOpts);
  if (!llm.result) {
    log(`LLM channel pick fallback failed: ${llm.error ?? 'no result'}`);
    return null;
  }

  const picked = String(llm.result.store_attribute_id ?? '').trim();
  const hit = channels.find((c) => c.id === picked);
  if (!hit) {
    log(`LLM channel pick invalid id: ${picked}`);
    return null;
  }

  const confRaw = llm.result.confidence;
  const confidence = typeof confRaw === 'number' && Number.isFinite(confRaw) ? confRaw : null;

  log(`LLM channel pick (fallback): ${hit.attribute_name} (${hit.id})`);
  return { storeAttributeId: hit.id, channelName: hit.attribute_name, confidence };
}

/** Pick one store when deterministic branch match is ambiguous or unknown. */
export async function llmPickReceiptStore(
  supabase: SupabaseClient,
  stores: StoreRow[],
  channelName: string,
  branchName: string,
  robo: RoboflowResult,
  requestBudget?: RequestBudget,
): Promise<ReceiptStoreResolution | null> {
  if (!stores.length) return null;

  const saleOcr = robo.sale_section_ocr ?? '';
  const ctx = receiptContext(robo, {
    sales_channel: channelName,
    branch_name: branchName,
    branch_name_vision: robo.branch_name,
    branch_extracted_from_ocr: extractBranchFromSaleSectionOcr(saleOcr),
  });

  const jevStoreId = await jevPickReceiptStore(supabase, stores, ctx);
  if (jevStoreId) {
    const hit = stores.find((s) => s.id === jevStoreId);
    if (hit) {
      return {
        storeId: hit.id,
        storeCode: hit.store_code,
        storeName: hit.store_name,
        branchName: branchName.trim(),
        reason: 'jev_store_autofill',
      };
    }
  }

  const prompt = [
    'Pick the branch store that best matches this receipt.',
    'Return STRICT JSON: { "store_id": "<uuid>", "confidence": 0.0-1.0, "reason": "..." }',
    'store_id MUST be one of CANDIDATE_STORES.',
    '',
    'CANDIDATE_STORES:',
    JSON.stringify(
      stores.map((s) => ({
        store_id: s.id,
        store_code: s.store_code,
        store_name: s.store_name,
        substore_hints: s.substore_hints,
      })),
      null,
      2,
    ),
    '',
    'CONTEXT:',
    JSON.stringify(ctx, null, 2),
  ].join('\n');

  const llmOpts = requestBudget
    ? { maxAttempts: 1, deadlineMs: requestBudget.deadlineMs }
    : undefined;
  const llm = await callReceiptLlm(supabase, prompt, null, llmOpts);
  if (!llm.result) return null;

  const storeId = String(llm.result.store_id ?? '').trim();
  const hit = stores.find((s) => s.id === storeId);
  if (!hit) return null;

  log(`LLM store pick (fallback): ${hit.store_code} ${hit.store_name} (${hit.id})`);
  return {
    storeId: hit.id,
    storeCode: hit.store_code,
    storeName: hit.store_name,
    branchName: branchName.trim(),
    reason: 'llm_store_autofill',
  };
}
