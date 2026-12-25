import type { SupabaseClient } from 'https://esm.sh/@supabase/supabase-js@2.38.4';
import {
  buildAliasesByChannel,
  headerEvidenceTexts,
  verifyChannel,
  type ChannelAliasSource,
} from './channel-alias.ts';
import { llmPickReceiptStore, llmPickSalesChannel } from './channel-llm-resolve.ts';
import {
  loadReceiptOcrHintsByChannel,
  receiptChannelMinConfidence,
  storeHintFromMap,
  type HintsByChannel,
} from './ocr-jev-hints.ts';
import {
  effectiveBranchForStoreMatch,
  extractBranchFromSaleSectionOcr,
} from './receipt-branch-ocr.ts';
import { LLM_DISAMBIG_RESERVE_MS, type RequestBudget } from './request-budget.ts';
import { log } from './utils.ts';
import type { RoboflowResult } from './types.ts';

/** Sales channel with OCR policy set membership (not receipt_party_kind). */
export type OcrSalesChannel = {
  id: string;
  attribute_code: string;
  attribute_name: string;
  ocr_set_code: string;
  policy_code: string;
};

export type ChannelResolveContext = {
  channels: OcrSalesChannel[];
  hintsByChannel: HintsByChannel;
};

export type SalesChannelResolveResult =
  | { ok: true; storeAttributeId: string; channelName: string; matchedBy: string; channelAutofill?: boolean }
  | { ok: false; reason: string; channelClass: string | null };

function receiptHeaderTexts(robo: RoboflowResult): string[] {
  return headerEvidenceTexts(robo);
}

function aliasesForResolve(ctx: ChannelResolveContext): Map<string, string[]> {
  const storeHintById = new Map<string, string | null>();
  for (const c of ctx.channels) {
    storeHintById.set(c.id, storeHintFromMap(ctx.hintsByChannel, c.id));
  }
  return buildAliasesByChannel(ctx.channels as ChannelAliasSource[], storeHintById);
}

function isCleanChannelMatch(matchedBy: string): boolean {
  return matchedBy === 'vision_id_verified'
    || matchedBy === 'alias'
    || matchedBy === 'override'
    || matchedBy === 'llm_verified'
    || matchedBy === 'ocr_class';
}

async function loadChannelResolveContext(
  supabase: SupabaseClient,
  merchantId: string,
): Promise<ChannelResolveContext> {
  const channels = await loadOcrSalesChannels(supabase, merchantId);
  const hintsByChannel = await loadReceiptOcrHintsByChannel(
    supabase,
    merchantId,
    channels.map((c) => c.id),
  );
  return { channels, hintsByChannel };
}

/** Substring match first; LLM / single-channel heuristics for admin autofill (still manual route). */
export async function resolveSalesChannelForAutofill(
  supabase: SupabaseClient,
  merchantId: string,
  robo: RoboflowResult,
  overrideStoreAttributeId: string | null | undefined,
  requestBudget: RequestBudget | undefined,
  ctx: ChannelResolveContext,
): Promise<SalesChannelResolveResult> {
  const primary = await resolveSalesChannel(
    supabase,
    merchantId,
    robo,
    overrideStoreAttributeId,
    ctx,
  );
  if (primary.ok && isCleanChannelMatch(primary.matchedBy)) return primary;

  const { channels } = ctx;
  if (!channels.length) return primary;

  if (requestBudget && !requestBudget.canAfford(LLM_DISAMBIG_RESERVE_MS)) {
    log('Sales channel LLM/JEV pick skipped: request time budget');
    return primary;
  }

  const llm = await llmPickSalesChannel(supabase, merchantId, channels, robo, requestBudget);
  if (llm) {
    const hit = channels.find((c) => c.id === llm.storeAttributeId);
    const threshold = receiptChannelMinConfidence();
    const aliasesByChannel = aliasesForResolve(ctx);
    const headerTexts = receiptHeaderTexts(robo);
    const verified = hit
      && llm.confidence != null
      && llm.confidence >= threshold
      && verifyChannel(hit, channels, aliasesByChannel, headerTexts);

    if (verified) {
      log(`Sales channel LLM verified: ${hit!.attribute_name} (${hit!.id})`);
      return {
        ok: true,
        storeAttributeId: hit!.id,
        channelName: hit!.attribute_name,
        matchedBy: 'llm_verified',
      };
    }

    return {
      ok: true,
      storeAttributeId: llm.storeAttributeId,
      channelName: llm.channelName,
      matchedBy: 'llm_autofill',
      channelAutofill: true,
    };
  }

  if (channels.length === 1 && robo.channel_class?.trim()) {
    return {
      ok: true,
      storeAttributeId: channels[0].id,
      channelName: channels[0].attribute_name,
      matchedBy: 'single_channel_autofill',
      channelAutofill: true,
    };
  }

  return primary;
}

export async function loadOcrSalesChannels(
  supabase: SupabaseClient,
  merchantId: string,
): Promise<OcrSalesChannel[]> {
  const { data, error } = await supabase.rpc('fn_ocr_list_configured_sales_channels', {
    p_merchant_id: merchantId,
  });

  if (error || !data) return [];

  return (data as Array<Record<string, unknown>>).map((row) => ({
    id: row.id as string,
    attribute_code: row.attribute_code as string,
    attribute_name: row.attribute_name as string,
    ocr_set_code: row.ocr_set_code as string,
    policy_code: row.policy_code as string,
  }));
}

/** Resolve sales channel from vision output and configured aliases. */
export async function resolveSalesChannel(
  supabase: SupabaseClient,
  merchantId: string,
  robo: RoboflowResult,
  overrideStoreAttributeId: string | null | undefined,
  ctx?: ChannelResolveContext,
): Promise<SalesChannelResolveResult> {
  const resolvedCtx = ctx ?? await loadChannelResolveContext(supabase, merchantId);
  const { channels, hintsByChannel: _hints } = resolvedCtx;
  if (!channels.length) {
    return { ok: false, reason: 'no_sales_channels_configured', channelClass: robo.channel_class };
  }

  const aliasesByChannel = aliasesForResolve(resolvedCtx);
  const threshold = receiptChannelMinConfidence();
  const headerTexts = receiptHeaderTexts(robo);

  if (overrideStoreAttributeId) {
    const hit = channels.find((c) => c.id === overrideStoreAttributeId);
    if (!hit) {
      return { ok: false, reason: 'override_sales_channel_not_found', channelClass: robo.channel_class };
    }
    return {
      ok: true,
      storeAttributeId: hit.id,
      channelName: hit.attribute_name,
      matchedBy: 'override',
    };
  }

  const visionId = robo.channel_id?.trim() || null;
  const visionConf = robo.channel_confidence;
  if (visionId && visionConf != null && visionConf >= threshold) {
    const chosen = channels.find((c) => c.id === visionId);
    if (chosen && verifyChannel(chosen, channels, aliasesByChannel, headerTexts)) {
      log(`Sales channel vision verified: ${chosen.attribute_name} (${chosen.id})`);
      return {
        ok: true,
        storeAttributeId: chosen.id,
        channelName: chosen.attribute_name,
        matchedBy: 'vision_id_verified',
      };
    }
  }

  const matches = channels.filter((c) => verifyChannel(c, channels, aliasesByChannel, headerTexts));

  if (matches.length === 1) {
    log(`Sales channel alias match: ${matches[0].attribute_name} (${matches[0].id})`);
    return {
      ok: true,
      storeAttributeId: matches[0].id,
      channelName: matches[0].attribute_name,
      matchedBy: 'alias',
    };
  }
  if (matches.length > 1) {
    return { ok: false, reason: 'channel_ambiguous', channelClass: robo.channel_class };
  }

  const channelClass = robo.channel_class?.trim() || null;
  if (!channelClass && !visionId) {
    return { ok: false, reason: 'channel_unknown', channelClass: null };
  }
  return { ok: false, reason: 'channel_unknown', channelClass };
}

/** Loyalty earn path — separate from OCR sales channel grain. */
export async function resolveUploadReceiptEarnChannel(
  supabase: SupabaseClient,
  merchantId: string,
): Promise<string | null> {
  const { data, error } = await supabase.rpc('fn_earn_channel_effective_id', {
    p_merchant_id: merchantId,
    p_channel_code: 'purchase:receipt_upload',
  });
  if (error || !data) return null;
  return String(data);
}

export type ReceiptStoreResolution = {
  storeId: string | null;
  storeCode: string | null;
  storeName: string | null;
  branchName: string | null;
  reason: string | null;
};

type StoreRow = {
  id: string;
  store_code: string;
  store_name: string;
  hint_receipt_storename: unknown;
  substore_hints: string | null;
};

function compact(value: string): string {
  return value.trim().toLowerCase().replace(/[\s._\-()（）:：]/g, '');
}

function commonPrefix(a: string, b: string): string {
  const ac = [...a];
  const bc = [...b];
  let i = 0;
  while (i < ac.length && i < bc.length && ac[i] === bc[i]) i += 1;
  return ac.slice(0, i).join('');
}

/** Drop the สาขา label, the channel brand, and a shared brand prefix. */
export function branchToken(raw: string, channelName: string): string {
  let text = raw.trim().replace(/^[()（）\s]+|[()（）\s]+$/g, '');
  text = text.replace(/^สาขา\s*[:：]?\s*/u, '').trim();
  const channel = channelName.trim();
  if (channel && text.startsWith(channel)) {
    text = text.slice(channel.length).trim();
  }
  const prefix = commonPrefix(text, channel);
  if ([...prefix].length >= 2) {
    const rest = text.slice(prefix.length).trim();
    if ([...rest].length >= 2) text = rest;
  }
  return text;
}

function hintStrings(value: unknown): string[] {
  if (value == null) return [];
  if (typeof value === 'string') return [value];
  if (Array.isArray(value)) return value.flatMap(hintStrings);
  if (typeof value === 'object') {
    return Object.values(value as Record<string, unknown>).flatMap(hintStrings);
  }
  return [];
}

function storeAliases(store: StoreRow): string[] {
  return [store.store_name, store.store_code, store.substore_hints ?? '', ...hintStrings(store.hint_receipt_storename)]
    .map((value) => value.trim())
    .filter(Boolean);
}

/** Match one store inside the resolved sales channel. Never guess when several stores fit. */
export function matchStore(
  stores: StoreRow[],
  branchName: string,
  channelName: string,
): ReceiptStoreResolution {
  const branch = branchName.trim();
  const token = branchToken(branch, channelName);
  const keys = [compact(branch), compact(token)].filter((key) => [...key].length >= 2);

  const exact = stores.filter((store) =>
    storeAliases(store).some((alias) => keys.includes(compact(alias)))
  );
  if (exact.length === 1) {
    return {
      storeId: exact[0].id,
      storeCode: exact[0].store_code,
      storeName: exact[0].store_name,
      branchName: branch,
      reason: null,
    };
  }
  if (exact.length > 1) {
    return { storeId: null, storeCode: null, storeName: null, branchName: branch, reason: 'store_ambiguous' };
  }

  const needle = compact(token);
  if ([...needle].length < 2) {
    return { storeId: null, storeCode: null, storeName: null, branchName: branch, reason: 'store_unknown' };
  }
  const contained = stores.filter((store) => {
    const name = compact(store.store_name);
    return [...name].length >= 2 && name.includes(needle);
  });
  if (contained.length === 1) {
    return {
      storeId: contained[0].id,
      storeCode: contained[0].store_code,
      storeName: contained[0].store_name,
      branchName: branch,
      reason: null,
    };
  }
  if (contained.length > 1) {
    return { storeId: null, storeCode: null, storeName: null, branchName: branch, reason: 'store_ambiguous' };
  }
  return { storeId: null, storeCode: null, storeName: null, branchName: branch, reason: 'store_unknown' };
}

export async function resolveReceiptStore(
  supabase: SupabaseClient,
  merchantId: string,
  storeAttributeId: string,
  channelName: string,
  branchName: string | null,
  robo?: RoboflowResult | null,
  requestBudget?: RequestBudget,
): Promise<ReceiptStoreResolution> {
  const saleOcr = robo?.sale_section_ocr ?? null;
  const branch = effectiveBranchForStoreMatch(branchName, saleOcr);
  if (!branch) {
    return { storeId: null, storeCode: null, storeName: null, branchName: null, reason: 'branch_missing' };
  }
  const visionBranch = branchName?.trim() || null;
  if (visionBranch && branch !== visionBranch) {
    log(`Store branch enriched from OCR: "${visionBranch}" → "${branch}"`);
  }

  const { data: assignments, error: assignmentError } = await supabase
    .from('store_attribute_assignments')
    .select('store_id')
    .eq('merchant_id', merchantId)
    .eq('attribute_id', storeAttributeId);
  if (assignmentError) {
    log(`Store lookup failed: ${assignmentError.message}`);
    return { storeId: null, storeCode: null, storeName: null, branchName: branch, reason: 'store_lookup_failed' };
  }

  const storeIds = (assignments ?? [])
    .map((row) => (row as { store_id?: string }).store_id)
    .filter((id): id is string => !!id);
  if (!storeIds.length) {
    return { storeId: null, storeCode: null, storeName: null, branchName: branch, reason: 'store_unknown' };
  }

  const { data: stores, error: storeError } = await supabase
    .from('store_master')
    .select('id, store_code, store_name, hint_receipt_storename, substore_hints, active_status')
    .in('id', storeIds)
    .eq('merchant_id', merchantId)
    .eq('active_status', true);
  if (storeError) {
    log(`Store lookup failed: ${storeError.message}`);
    return { storeId: null, storeCode: null, storeName: null, branchName: branch, reason: 'store_lookup_failed' };
  }

  const rows = (stores ?? []) as StoreRow[];
  const matched = matchStore(rows, branch, channelName);
  if (matched.storeId) {
    log(`Store resolved: ${branch} → ${matched.storeCode} ${matched.storeName} (${matched.storeId})`);
    return matched;
  }

  if (
    robo &&
    rows.length > 0 &&
    (matched.reason === 'store_ambiguous' || matched.reason === 'store_unknown')
  ) {
    if (requestBudget && !requestBudget.canAfford(LLM_DISAMBIG_RESERVE_MS)) {
      log('Store LLM/JEV pick skipped: request time budget');
      return matched;
    }
    const llmStore = await llmPickReceiptStore(
      supabase,
      rows,
      channelName,
      branch,
      robo,
      requestBudget,
    );
    if (llmStore?.storeId) return llmStore;
  }

  log(`Store unresolved: ${branch} (${matched.reason})`);
  return matched;
}

/** @deprecated Use loadOcrSalesChannels */
export const loadOcrEarnChannels = loadOcrSalesChannels;

/** @deprecated Use resolveSalesChannel */
export async function resolveEarningChannel(
  supabase: SupabaseClient,
  merchantId: string,
  robo: RoboflowResult,
  overrideChannelId?: string | null,
): Promise<
  | { ok: true; channelId: string; channelName: string; matchedBy: string }
  | { ok: false; reason: string; channelClass: string | null }
> {
  const result = await resolveSalesChannel(supabase, merchantId, robo, overrideChannelId);
  if (!result.ok) return result;
  return {
    ok: true,
    channelId: result.storeAttributeId,
    channelName: result.channelName,
    matchedBy: result.matchedBy,
  };
}

export { loadChannelResolveContext };
