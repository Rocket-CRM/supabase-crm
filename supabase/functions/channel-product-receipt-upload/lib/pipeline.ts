import type { SupabaseClient } from 'https://esm.sh/@supabase/supabase-js@2.38.4';
import {
  loadOcrSalesChannels,
  resolveReceiptStore,
  resolveSalesChannelForAutofill,
  resolveUploadReceiptEarnChannel,
  type ChannelResolveContext,
  type ReceiptStoreResolution,
  type SalesChannelResolveResult,
} from './channel-resolve.ts';
import { callRoboflow } from './roboflow.ts';
import {
  callLlmReceiptOcr,
  campaignMarkersSatisfied,
} from './llm-receipt-ocr.ts';
import { getDefaultRoboflowStub, isLiveRoboflowEnabled, isOcrStubEnabled, stubToExtracted } from './roboflow-stub.ts';
import { applyJevProductLineMatches, isJevDecisionsEnabled } from './jev-decisions.ts';
import {
  channelFirstReadConfigsFromHints,
  loadReceiptOcrHintsByChannel,
  receiptChannelMinConfidence,
} from './ocr-jev-hints.ts';
import { applyProductLineDiscounts } from './line-item-discounts.ts';
import { buildLlmPrompt, callReceiptLlm } from './receipt-llm.ts';
import {
  buildCandidateBlock,
  log,
  parseLineNamesFromOcr,
  resolveImageUrl,
} from './utils.ts';
import { applyConfiguredCampaigns } from './campaign-rules.ts';
import { buildVisionContextForCampaigns } from './image-markers.ts';
import {
  collectImageMarkerTexts,
  fetchStoreAttributeCode,
  hasAutoApproveImageMarkerCampaign,
  loadOcrCampaignsForOutcome,
} from './ocr-campaign-config.ts';
import type { RequestBudget } from './request-budget.ts';
import type {
  EvaluateResult,
  ImageInput,
  MemberRef,
  MockOcrPayload,
  ProcessResult,
  RetrieveLine,
  RoboflowResult,
} from './types.ts';

export async function verifyMemberForMerchant(
  supabase: SupabaseClient,
  merchantId: string,
  member: MemberRef,
): Promise<{ ok: true } | { ok: false; error: string }> {
  if (member.userId) {
    const { data, error } = await supabase
      .from('user_accounts')
      .select('id')
      .eq('id', member.userId)
      .eq('merchant_id', merchantId)
      .maybeSingle();
    if (error || !data) {
      return { ok: false, error: 'user_id not found for merchant' };
    }
    return { ok: true };
  }

  if (member.externalUserRef) {
    const { data, error } = await supabase
      .from('user_accounts')
      .select('id')
      .eq('external_user_id', member.externalUserRef)
      .eq('merchant_id', merchantId)
      .maybeSingle();
    if (error || !data) {
      return { ok: false, error: 'external_user_ref not found for merchant' };
    }
    return { ok: true };
  }

  return { ok: false, error: 'user_id or external_user_ref required' };
}

function rpcMemberParams(member: MemberRef): {
  p_user_id: string;
  p_external_user_ref: null;
} {
  return { p_user_id: member.userId, p_external_user_ref: null };
}

export async function resolveMerchantId(
  supabase: SupabaseClient,
  merchantId?: string | null,
  merchantCode?: string | null,
): Promise<string | null> {
  const id = merchantId?.trim();
  if (id) {
    const { data, error } = await supabase
      .from('merchant_master')
      .select('id')
      .eq('id', id)
      .maybeSingle();
    if (error || !data) return null;
    return data.id as string;
  }
  if (merchantCode?.trim()) {
    return getMerchantIdByCode(supabase, merchantCode);
  }
  return null;
}

export async function getMerchantIdByCode(
  supabase: SupabaseClient,
  merchantCode: string,
): Promise<string | null> {
  const { data, error } = await supabase
    .from('merchant_master')
    .select('id')
    .ilike('merchant_code', merchantCode.trim())
    .maybeSingle();
  if (error || !data) return null;
  return data.id as string;
}

function mockToRoboflowResult(mock: MockOcrPayload): RoboflowResult {
  return {
    is_clear: mock.is_clear ?? true,
    clarity_reason: mock.clarity_reason ?? null,
    sale_section_ocr: mock.sale_section_ocr ?? '',
    roboflow_amount: mock.grand_total ?? null,
    channel_class: mock.channel_class ?? null,
    channel_confidence: null,
    channel_id: null,
    channel_evidence: null,
    header_ocr: null,
    branch_name: mock.branch_name ?? null,
    receipt_datetime: null,
    line_products: mock.line_products ?? [],
  };
}

function lineNamesFromRoboflow(
  robo: RoboflowResult,
  mock?: MockOcrPayload | null,
): string[] {
  if (mock?.line_products?.length) {
    return mock.line_products.map((p) => p.name);
  }
  if (robo.line_products.length) {
    return robo.line_products.map((p) => p.name);
  }
  return parseLineNamesFromOcr(robo.sale_section_ocr);
}

function enrichOcrSuggestions(
  ocrSuggestions: Record<string, unknown>,
  storeAttributeId: string,
  salesChannelName: string,
  store: ReceiptStoreResolution,
  receiptDatetime: string | null,
  robo: RoboflowResult,
  matchedBy: string,
): Record<string, unknown> {
  return {
    ...ocrSuggestions,
    channel_id: robo.channel_id,
    channel_confidence: robo.channel_confidence,
    channel_evidence: robo.channel_evidence,
    channel_matched_by: matchedBy,
    store_attribute_id: storeAttributeId,
    sales_channel_name: salesChannelName,
    ocr_branch_name: store.branchName,
    store_id: store.storeId,
    store_code: store.storeCode,
    store_name: store.storeName,
    store_resolve_reason: store.reason,
    ...(receiptDatetime ? { receipt_datetime: receiptDatetime } : {}),
  };
}

function storeResultFields(store: ReceiptStoreResolution, storeIdForRow: string | null) {
  return {
    store_id: storeIdForRow,
    store_code: store.storeCode,
    store_name: store.storeName,
    ocr_branch_name: store.branchName,
  };
}

/** Payload for fn_ocr_persist_channel_receipt p_upload — unprefixed keys (not api_* RPC arg names). */
function buildUploadRpcParams(args: {
  merchantId: string;
  imageUrl: string;
  member: MemberRef;
  batchId: string;
  earningChannelId: string | null;
  storeId: string | null;
  userTel: string | null;
  userFullName: string | null;
  sellerCode?: string | null;
  outcomeType?: string | null;
  outcomeMissionId?: string | null;
  outcomeChannelId?: string | null;
  status: 'approved' | 'pending';
  ocrSuggestions: Record<string, unknown> | null;
  receiptNumber: string | null;
  estimatedPoints: number;
  purchaseLedgerId?: string | null;
  notes?: string | null;
}): Record<string, unknown> {
  return {
    merchant_id: args.merchantId,
    image: args.imageUrl,
    user_id: args.member.userId,
    external_user_ref: null,
    batch_id: args.batchId,
    notes: args.notes ?? null,
    status: args.status,
    approved_method: args.status === 'approved' ? 'auto_ocr' : null,
    purchase_ledger_id: args.purchaseLedgerId ?? null,
    ocr_suggestions: args.ocrSuggestions,
    estimated_points: args.estimatedPoints,
    user_tel: args.userTel,
    user_full_name: args.userFullName,
    seller_code: args.sellerCode?.trim() || null,
    earning_channel_id: args.earningChannelId,
    ...(args.outcomeType ? { outcome_type: args.outcomeType } : {}),
    ...(args.outcomeMissionId ? { outcome_mission_id: args.outcomeMissionId } : {}),
    ...(args.outcomeChannelId ? { outcome_channel_id: args.outcomeChannelId } : {}),
    store_id: args.storeId,
    receipt_number: args.receiptNumber,
    // purchase_receipt_upload.crm_sync_status is NOT NULL
    crm_sync_status: 'not_applicable',
  };
}

/** Payload for fn_ocr_persist_channel_receipt p_purchase — unprefixed keys. */
function buildPurchaseRpcParams(args: {
  merchantId: string;
  member: MemberRef;
  earningChannelId: string;
  storeId: string | null;
  finalAmount: number;
  receiptNumber: string | null;
  lineItems: unknown[];
}): Record<string, unknown> {
  return {
    merchant_id: args.merchantId,
    final_amount: args.finalAmount,
    user_id: args.member.userId,
    external_user_ref: null,
    earning_channel_id: args.earningChannelId,
    store_id: args.storeId,
    items: args.lineItems,
    transaction_source: 'receipt_upload',
    transaction_number: args.receiptNumber,
    skip_duplicate_transaction_number: false,
  };
}

type PersistChannelResult = {
  success: boolean;
  status?: 'approved' | 'pending';
  receipt_upload_id?: string | null;
  purchase_ledger_id?: string | null;
  points?: number;
  reasons?: string[];
  error?: string | null;
};

function buildDryRunProcessResult(args: {
  index: number;
  route: 'auto' | 'manual';
  ocrSuggestions: Record<string, unknown>;
  receiptNumber: string | null;
  eligibleAmount: number;
  points?: number;
  reasons: string[];
  imageUrl?: string;
  storeAttributeId?: string;
  extractionSource?: ProcessResult['roboflow_source'];
  details?: string;
  error?: string;
}): ProcessResult {
  return {
    index: args.index,
    dry_run: true,
    status: args.route === 'auto' ? 'approved' : 'pending',
    route: args.route,
    ocr_suggestions: args.ocrSuggestions,
    receipt_number: args.receiptNumber,
    eligible_amount: args.eligibleAmount,
    points: args.points ?? args.eligibleAmount,
    reasons: args.reasons,
    receipt_upload_id: null,
    purchase_ledger_id: null,
    image_url: args.imageUrl,
    store_attribute_id: args.storeAttributeId,
    roboflow_source: args.extractionSource,
    details: args.details,
    error: args.error,
  };
}

async function persistChannelReceipt(
  supabase: SupabaseClient,
  args: {
    merchantId: string;
    member: MemberRef;
    route: 'auto' | 'manual';
    eligibleAmount: number;
    upload: Record<string, unknown>;
    purchase: Record<string, unknown> | null;
  },
): Promise<PersistChannelResult> {
  const { data, error } = await supabase.rpc('fn_ocr_persist_channel_receipt', {
    p_merchant_id: args.merchantId,
    p_user_id: args.member.userId,
    p_route: args.route,
    p_eligible_amount: args.eligibleAmount,
    p_upload: args.upload,
    p_purchase: args.purchase,
  });
  if (error) return { success: false, error: error.message };
  const row = data as Record<string, unknown> | null;
  if (!row || row.success === false) {
    return { success: false, error: String(row?.reason ?? row?.error ?? 'persist_failed') };
  }
  return {
    success: true,
    status: row.status as 'approved' | 'pending',
    receipt_upload_id: (row.receipt_upload_id as string) ?? null,
    purchase_ledger_id: (row.purchase_ledger_id as string) ?? null,
    points: Number(row.points ?? 0),
    reasons: Array.isArray(row.reasons) ? row.reasons.map(String) : [],
    error: null,
  };
}

function mockToExtracted(mock: MockOcrPayload, roboflowAmount: number | null): Record<string, unknown> {
  const lineItems = (mock.line_products ?? []).map((p, index) => ({
    index,
    name: p.name,
    amount: p.amount,
    kind: 'product',
    matched_product_id: null,
    match_confidence: 0,
  }));
  return {
    receipt_number: mock.receipt_number ?? 'MOCK-RECEIPT-001',
    grand_total: mock.grand_total ?? roboflowAmount ?? lineItems.reduce((s, l) => s + Number(l.amount || 0), 0),
    line_items: lineItems,
    _confidence: mock._confidence ?? {
      receipt_number: 0.95,
      receipt_datetime: 0.9,
      line_items: 0.9,
    },
  };
}

/** Drop a leading receipt code like `2511:` and a trailing `(จำนวน 1)`. Names without that code stay unchanged. */
function receiptMatchKey(name: string): string {
  return name
    .trim()
    .toLowerCase()
    .replace(/\s+/g, ' ')
    .replace(/^[0-9]+\s*:\s*/, '')
    .replace(/\s*\(\s*จำนวน\s*[0-9]+\s*\)\s*$/, '')
    .trim();
}

function applyExactMatches(
  extracted: Record<string, unknown>,
  retrieveLines: RetrieveLine[],
): Record<string, unknown> {
  const lineItems = Array.isArray(extracted.line_items)
    ? [...(extracted.line_items as Record<string, unknown>[])]
    : [];

  for (const row of retrieveLines) {
    if (!row.exact_match) continue;
    const norm = receiptMatchKey(row.line_name);
    if (!norm) continue;
    for (const item of lineItems) {
      if (item.kind !== 'product') continue;
      const name = receiptMatchKey(String(item.name ?? ''));
      if (name === norm) {
        item.matched_product_id = row.exact_match.id;
        item.match_confidence = 1.0;
        item.match_source = 'exact';
      }
    }
  }
  return { ...extracted, line_items: lineItems };
}

type AllowListSkuResolved = { skuCode: string; productSkuId: string };

async function loadAllowListSkuById(
  supabase: SupabaseClient,
  merchantId: string,
  allowListIds: string[],
): Promise<Map<string, AllowListSkuResolved>> {
  const uniqueIds = [...new Set(allowListIds.filter(Boolean))];
  if (!uniqueIds.length) return new Map();

  const { data: allowRows, error: allowError } = await supabase
    .from('receipt_ocr_channel_product')
    .select('id, product_sku_id')
    .eq('merchant_id', merchantId)
    .in('id', uniqueIds)
    .not('product_sku_id', 'is', null);

  if (allowError || !allowRows?.length) return new Map();

  const skuIds = [...new Set(
    allowRows
      .map((row) => row.product_sku_id as string | null)
      .filter((id): id is string => !!id),
  )];
  if (!skuIds.length) return new Map();

  const { data: skuRows, error: skuError } = await supabase
    .from('product_sku_master')
    .select('id, sku_code')
    .eq('merchant_id', merchantId)
    .in('id', skuIds);

  if (skuError || !skuRows?.length) return new Map();

  const skuCodeById = new Map(
    skuRows.map((row) => [row.id as string, row.sku_code as string]),
  );

  const result = new Map<string, AllowListSkuResolved>();
  for (const row of allowRows) {
    const allowListId = row.id as string;
    const skuId = row.product_sku_id as string | null;
    if (!skuId) continue;
    const skuCode = skuCodeById.get(skuId);
    if (skuCode) {
      result.set(allowListId, { skuCode, productSkuId: skuId });
    }
  }
  return result;
}

function lineItemsFromVisionRaw(raw: Record<string, unknown> | null): Record<string, unknown>[] {
  if (!raw || !Array.isArray(raw.line_items)) return [];
  const mapped = (raw.line_items as Record<string, unknown>[]).map((row, index) => ({
    index: row.index ?? index,
    name: row.name,
    amount: row.amount,
    kind: row.kind ?? 'product',
    ref_index: row.ref_index ?? null,
    matched_product_id: row.matched_product_id ?? null,
    match_confidence: row.match_confidence ?? 0,
  }));
  return applyProductLineDiscounts(mapped);
}

function extractedFromVisionRaw(
  visionRaw: Record<string, unknown> | null,
  robo: RoboflowResult,
): Record<string, unknown> {
  const lineItems = lineItemsFromVisionRaw(visionRaw);
  const grandRaw = visionRaw?.grand_total ?? robo.roboflow_amount;
  const grandTotal = grandRaw != null && grandRaw !== '' ? Number(grandRaw) : null;
  return {
    receipt_number: visionRaw?.receipt_number ?? null,
    receipt_datetime: visionRaw?.receipt_datetime ?? robo.receipt_datetime,
    grand_total: Number.isFinite(grandTotal) ? grandTotal : null,
    line_items: lineItems,
    _confidence: visionRaw?._confidence ?? {},
  };
}

function mergeVisionIntoExtracted(
  extracted: Record<string, unknown>,
  visionRaw: Record<string, unknown> | null,
): Record<string, unknown> {
  if (!visionRaw) return extracted;
  const out = { ...extracted };
  if (!out.receipt_number && visionRaw.receipt_number) out.receipt_number = visionRaw.receipt_number;
  if (!out.receipt_datetime && visionRaw.receipt_datetime) out.receipt_datetime = visionRaw.receipt_datetime;
  if (out.grand_total == null && visionRaw.grand_total != null) out.grand_total = visionRaw.grand_total;
  const conf = out._confidence as Record<string, unknown> | undefined;
  const vConf = visionRaw._confidence as Record<string, unknown> | undefined;
  if (vConf) out._confidence = { ...(conf ?? {}), ...vConf };
  const visionLines = lineItemsFromVisionRaw(visionRaw);
  if (!Array.isArray(out.line_items) || !(out.line_items as unknown[]).length) {
    if (visionLines.length) out.line_items = visionLines;
  }
  return out;
}

/** Admin form pre-fill — only lines with a resolved catalog product_sku_id. */
async function buildAdminAutofillItems(
  supabase: SupabaseClient,
  merchantId: string,
  ocrSuggestions: Record<string, unknown>,
): Promise<unknown[]> {
  const lines = Array.isArray(ocrSuggestions.line_items)
    ? (ocrSuggestions.line_items as Record<string, unknown>[])
    : [];
  const productLines = lines.filter((l) => {
    if (l.kind !== 'product' || l.matched !== true) return false;
    if (l.match_source === 'campaign') return true;
    return Number(l.amount ?? 0) > 0;
  });
  if (!productLines.length) return [];

  const allowListIds = productLines
    .map((l) => String(l.matched_product_id ?? '').trim())
    .filter(Boolean);

  const skuByAllowListId = await loadAllowListSkuById(supabase, merchantId, allowListIds);

  const items: Record<string, unknown>[] = [];
  for (const l of productLines) {
    const allowListId = String(l.matched_product_id ?? '').trim();
    if (!allowListId) continue;
    const resolved = skuByAllowListId.get(allowListId);
    if (!resolved) continue;

    const amount = Number(l.amount ?? 0);
    items.push({
      name: l.name,
      amount: l.amount,
      matched_product_id: allowListId,
      product_sku_id: resolved.productSkuId,
      sku_code: resolved.skuCode,
      quantity: 1,
      unit_price: amount,
      line_total: amount,
    });
  }
  return items;
}

function partialAutofillWhenChannelFails(args: {
  robo: RoboflowResult;
  visionRaw: Record<string, unknown> | null;
  channelResolved: SalesChannelResolveResult;
  storeResolved: ReceiptStoreResolution;
  storeIdForRow: string | null;
}): Record<string, unknown> {
  const visionLines = lineItemsFromVisionRaw(args.visionRaw);
  const receiptNumber = args.visionRaw?.receipt_number
    ? String(args.visionRaw.receipt_number)
    : null;
  const grandTotal = args.visionRaw?.grand_total ?? args.robo.roboflow_amount;
  return {
    ocr_channel_class: args.robo.channel_class,
    channel_id: args.robo.channel_id,
    channel_confidence: args.robo.channel_confidence,
    channel_evidence: args.robo.channel_evidence,
    channel_resolve_reason: args.channelResolved.ok ? null : args.channelResolved.reason,
    receipt_number: receiptNumber,
    receipt_datetime: args.robo.receipt_datetime ?? args.visionRaw?.receipt_datetime ?? null,
    grand_total: grandTotal,
    line_items: visionLines,
    line_products: args.robo.line_products,
    sale_section_ocr: args.robo.sale_section_ocr.substring(0, 2000),
    failures: ['channel_unknown'],
    admin_receipt_items: [],
    ...storeResultFields(args.storeResolved, args.storeIdForRow),
    store_resolve_reason: args.storeResolved.reason,
  };
}

/** Build api_create_purchase items — resolves sku_code via allow-list product_sku_id when mapped. */
async function matchedItemsForPurchase(
  supabase: SupabaseClient,
  merchantId: string,
  ocrSuggestions: Record<string, unknown>,
): Promise<unknown[]> {
  const lines = Array.isArray(ocrSuggestions.line_items)
    ? (ocrSuggestions.line_items as Record<string, unknown>[])
    : [];
  const matchedLines = lines.filter((l) => l.kind === 'product' && l.matched === true);

  const allowListIds = matchedLines
    .map((l) => String(l.matched_product_id ?? '').trim())
    .filter(Boolean);

  const skuByAllowListId = await loadAllowListSkuById(supabase, merchantId, allowListIds);

  const items: Record<string, unknown>[] = [];
  for (const l of matchedLines) {
    const allowListId = String(l.matched_product_id ?? '').trim();
    if (!allowListId) continue;
    const resolved = skuByAllowListId.get(allowListId);
    if (!resolved) continue;

    const amount = Number(l.amount ?? 0);
    items.push({
      name: l.name,
      amount: l.amount,
      matched_product_id: l.matched_product_id,
      product_sku_id: resolved.productSkuId,
      sku_code: resolved.skuCode,
      quantity: 1,
      unit_price: amount,
      line_total: amount,
    });
  }
  return items;
}

export async function processOneReceipt(
  supabase: SupabaseClient,
  args: {
    merchantId: string;
    member: MemberRef;
    storeAttributeOverride?: string | null;
    /** @deprecated alias for storeAttributeOverride */
    earningChannelOverride?: string | null;
    storeId: string | null;
    userTel: string | null;
    userFullName: string | null;
    sellerCode?: string | null;
    outcomeType?: string | null;
    outcomeMissionId?: string | null;
    outcomeChannelId?: string | null;
    batchId: string;
    index: number;
    imageInput: ImageInput;
    mockOcr?: MockOcrPayload | null;
    allowEvalOverrides?: boolean;
    dryRun?: boolean;
    requestBudget?: RequestBudget;
  },
): Promise<ProcessResult> {
  const fileId = `${args.batchId}-${args.index}`;

  const upload = await resolveImageUrl(
    supabase,
    args.imageInput,
    args.merchantId,
    args.batchId,
    args.index,
  );
  if (!upload.url) {
    return {
      index: args.index,
      status: 'error',
      error: 'image_resolve_failed',
      details: upload.error,
    };
  }

  const salesChannels = await loadOcrSalesChannels(supabase, args.merchantId);
  const hintsByChannel = await loadReceiptOcrHintsByChannel(
    supabase,
    args.merchantId,
    salesChannels.map((c) => c.id),
  );
  const channelResolveCtx: ChannelResolveContext = { channels: salesChannels, hintsByChannel };

  let robo: RoboflowResult;
  let llmVisionRaw: Record<string, unknown> | null = null;
  let extractionSource: NonNullable<ProcessResult['roboflow_source']>;

  if (args.mockOcr) {
    robo = mockToRoboflowResult(args.mockOcr);
    extractionSource = 'mock';
  } else if (isLiveRoboflowEnabled()) {
    const rf = await callRoboflow(upload.url, fileId);
    if (!rf.result) {
      return {
        index: args.index,
        status: 'error',
        error: 'roboflow_failed',
        details: rf.error,
        image_url: upload.url,
        roboflow_source: 'roboflow',
      };
    }
    robo = rf.result;
    extractionSource = 'roboflow';
  } else if (isOcrStubEnabled()) {
    robo = getDefaultRoboflowStub(args.merchantId);
    extractionSource = 'stub';
    log(
      `OCR STUB ${fileId}: channel=${robo.channel_class}, `
        + `lines=${robo.line_products.length} (USE_OCR_STUB=true)`,
    );
  } else {
    const configuredChannels = channelFirstReadConfigsFromHints(salesChannels, hintsByChannel);
    const channelMinConfidence = receiptChannelMinConfidence();
    const merchantCampaigns = await loadOcrCampaignsForOutcome(supabase, args.merchantId, args.outcomeType);
    const imageMarkerTexts = collectImageMarkerTexts(merchantCampaigns);
    const ocr = await callLlmReceiptOcr(supabase, upload.url, fileId, {
      configuredChannels,
      channelMinConfidence,
      imageMarkerTexts,
      budget: args.requestBudget,
      merchantCampaigns,
    });
    if (!ocr.result) {
      return {
        index: args.index,
        status: 'error',
        error: 'llm_ocr_failed',
        details: ocr.error,
        image_url: upload.url,
        roboflow_source: 'llm_ocr',
      };
    }
    robo = ocr.result;
    llmVisionRaw = ocr.raw;
    extractionSource = 'llm_ocr';
  }

  const storeAttributeOverride = args.allowEvalOverrides
    ? (args.mockOcr?.store_attribute_id
      ?? args.mockOcr?.earning_channel_id
      ?? args.storeAttributeOverride
      ?? args.earningChannelOverride
      ?? null)
    : (args.storeAttributeOverride ?? args.earningChannelOverride ?? null);

  const channelResolved = await resolveSalesChannelForAutofill(
    supabase,
    args.merchantId,
    robo,
    storeAttributeOverride,
    args.requestBudget,
    channelResolveCtx,
  );

  const uploadEarnChannelId = await resolveUploadReceiptEarnChannel(supabase, args.merchantId);

  const storeResolved: ReceiptStoreResolution = channelResolved.ok
    ? await resolveReceiptStore(
      supabase,
      args.merchantId,
      channelResolved.storeAttributeId,
      channelResolved.channelName,
      robo.branch_name,
      robo,
      args.requestBudget,
    )
    : {
      storeId: null,
      storeCode: null,
      storeName: null,
      branchName: robo.branch_name,
      reason: 'channel_unknown',
    };
  const storeIdForRow = storeResolved.storeId ?? args.storeId;

  if (!robo.is_clear) {
    const unreadableOcr = {
      is_clear: false,
      clarity_reason: robo.clarity_reason,
      ocr_channel_class: robo.channel_class,
      channel_id: robo.channel_id,
      channel_confidence: robo.channel_confidence,
      channel_evidence: robo.channel_evidence,
      failures: ['unreadable'],
      ...storeResultFields(storeResolved, storeIdForRow),
      store_resolve_reason: storeResolved.reason,
    };
    if (args.dryRun) {
      return buildDryRunProcessResult({
        index: args.index,
        route: 'manual',
        ocrSuggestions: unreadableOcr,
        receiptNumber: null,
        eligibleAmount: 0,
        points: 0,
        reasons: ['unreadable'],
        imageUrl: upload.url,
        extractionSource,
      });
    }
    const uploadParams = buildUploadRpcParams({
      merchantId: args.merchantId,
      imageUrl: upload.url,
      member: args.member,
      batchId: args.batchId,
      earningChannelId: uploadEarnChannelId,
      storeId: storeIdForRow,
      userTel: args.userTel,
      userFullName: args.userFullName,
      sellerCode: args.sellerCode,
      outcomeType: args.outcomeType,
      outcomeMissionId: args.outcomeMissionId,
      outcomeChannelId: args.outcomeChannelId,
      status: 'pending',
      ocrSuggestions: unreadableOcr,
      receiptNumber: null,
      estimatedPoints: 0,
      notes: robo.clarity_reason,
    });
    const saved = await persistChannelReceipt(supabase, {
      merchantId: args.merchantId,
      member: args.member,
      route: 'manual',
      eligibleAmount: 0,
      upload: uploadParams,
      purchase: null,
    });
    return {
      index: args.index,
      status: saved.status ?? 'pending',
      points: saved.points ?? 0,
      eligible_amount: 0,
      reasons: ['unreadable'],
      receipt_upload_id: saved.receipt_upload_id,
      purchase_ledger_id: saved.purchase_ledger_id,
      error: saved.error ?? undefined,
      route: 'manual',
      roboflow_source: extractionSource,
    };
  }

  if (!channelResolved.ok) {
    const partialOcr = partialAutofillWhenChannelFails({
      robo,
      visionRaw: llmVisionRaw,
      channelResolved,
      storeResolved,
      storeIdForRow,
    });
    const partialReceiptNumber = typeof partialOcr.receipt_number === 'string'
      ? partialOcr.receipt_number
      : null;
    if (args.dryRun) {
      return buildDryRunProcessResult({
        index: args.index,
        route: 'manual',
        ocrSuggestions: partialOcr,
        receiptNumber: partialReceiptNumber,
        eligibleAmount: 0,
        points: 0,
        reasons: ['channel_unknown'],
        details: channelResolved.reason,
        imageUrl: upload.url,
        extractionSource,
      });
    }
    const uploadParams = buildUploadRpcParams({
      merchantId: args.merchantId,
      imageUrl: upload.url,
      member: args.member,
      batchId: args.batchId,
      earningChannelId: uploadEarnChannelId,
      storeId: storeIdForRow,
      userTel: args.userTel,
      userFullName: args.userFullName,
      sellerCode: args.sellerCode,
      outcomeType: args.outcomeType,
      outcomeMissionId: args.outcomeMissionId,
      outcomeChannelId: args.outcomeChannelId,
      status: 'pending',
      ocrSuggestions: partialOcr,
      receiptNumber: partialReceiptNumber,
      estimatedPoints: 0,
      notes: `Sales channel not resolved: ${channelResolved.reason}`,
    });
    const saved = await persistChannelReceipt(supabase, {
      merchantId: args.merchantId,
      member: args.member,
      route: 'manual',
      eligibleAmount: 0,
      upload: uploadParams,
      purchase: null,
    });
    return {
      index: args.index,
      status: saved.status ?? 'pending',
      points: saved.points ?? 0,
      eligible_amount: 0,
      reasons: ['channel_unknown'],
      details: channelResolved.reason,
      receipt_upload_id: saved.receipt_upload_id,
      purchase_ledger_id: saved.purchase_ledger_id,
      error: saved.error ?? undefined,
      route: 'manual',
      roboflow_source: extractionSource,
    };
  }

  const storeAttributeId = channelResolved.storeAttributeId;
  const salesChannelName = channelResolved.channelName;

  const lineNames = lineNamesFromRoboflow(robo, args.mockOcr);

  const { data: retrieveData, error: retrieveError } = await supabase.rpc(
    'fn_ocr_retrieve_product_candidates',
    {
      p_merchant_id: args.merchantId,
      p_store_attribute_id: storeAttributeId,
      p_line_names: lineNames,
    },
  );
  if (retrieveError) {
    return {
      index: args.index,
      status: 'error',
      error: 'retrieve_failed',
      details: retrieveError.message,
      image_url: upload.url,
      store_attribute_id: storeAttributeId,
    };
  }

  const retrieveLines = (retrieveData ?? []) as RetrieveLine[];

  let extracted: Record<string, unknown>;
  const useStubLineExtract = extractionSource === 'stub'
    || (extractionSource === 'mock' && !!args.mockOcr?.line_products?.length);

  const useTextOnlyProductMatch = extractionSource === 'mock'
    || extractionSource === 'llm_ocr'
    || extractionSource === 'stub';

  if (useStubLineExtract) {
    extracted = args.mockOcr?.line_products?.length
      ? mockToExtracted(args.mockOcr, robo.roboflow_amount)
      : stubToExtracted(robo);
    extracted = applyExactMatches(extracted, retrieveLines);
    extracted = mergeVisionIntoExtracted(extracted, llmVisionRaw);
    if (isJevDecisionsEnabled()) {
      extracted = await applyJevProductLineMatches(
        supabase,
        extracted,
        retrieveLines,
        robo.sale_section_ocr,
      );
    }
  } else if (useTextOnlyProductMatch && isJevDecisionsEnabled() && llmVisionRaw) {
    extracted = extractedFromVisionRaw(llmVisionRaw, robo);
    extracted = applyExactMatches(extracted, retrieveLines);
    const merchantCampaignsForJev = await loadOcrCampaignsForOutcome(supabase, args.merchantId, args.outcomeType);
    const markerTextsForJev = collectImageMarkerTexts(merchantCampaignsForJev);
    const skipJevForStampCampaign = hasAutoApproveImageMarkerCampaign(merchantCampaignsForJev)
      && campaignMarkersSatisfied(llmVisionRaw, markerTextsForJev);
    if (skipJevForStampCampaign) {
      log('Product match: skipped JEV (auto-approve campaign marker satisfied)');
    } else if (!args.requestBudget || args.requestBudget.canAfford(35_000)) {
      extracted = await applyJevProductLineMatches(
        supabase,
        extracted,
        retrieveLines,
        robo.sale_section_ocr,
      );
      log('Product match: Jev decisions on vision line_items');
    } else {
      log('Product match: skipped JEV (request time budget)');
    }
    extracted = mergeVisionIntoExtracted(extracted, llmVisionRaw);
  } else {
    const { data: promptText, error: promptError } = await supabase.rpc(
      'fn_ocr_assemble_channel_prompt',
      {
        p_merchant_id: args.merchantId,
        p_store_attribute_id: storeAttributeId,
      },
    );
    if (promptError || !promptText) {
      return {
        index: args.index,
        status: 'error',
        error: 'prompt_assemble_failed',
        details: promptError?.message ?? 'empty prompt',
        image_url: upload.url,
        store_attribute_id: storeAttributeId,
      };
    }

    const llmPrompt = buildLlmPrompt(
      String(promptText),
      robo.sale_section_ocr,
      buildCandidateBlock(retrieveLines),
    );
    const llm = await callReceiptLlm(
      supabase,
      llmPrompt,
      useTextOnlyProductMatch ? null : upload.url,
    );
    if (!llm.result) {
      return {
        index: args.index,
        status: 'error',
        error: 'llm_failed',
        details: llm.error,
        image_url: upload.url,
        store_attribute_id: storeAttributeId,
      };
    }
    extracted = applyExactMatches(llm.result, retrieveLines);
    if (Array.isArray(extracted.line_items)) {
      extracted = {
        ...extracted,
        line_items: applyProductLineDiscounts(
          extracted.line_items as Record<string, unknown>[],
        ),
      };
    }
    extracted = mergeVisionIntoExtracted(extracted, llmVisionRaw);
  }

  const merchantCampaigns = await loadOcrCampaignsForOutcome(supabase, args.merchantId, args.outcomeType);
  let campaignVisionRaw = llmVisionRaw;
  if (merchantCampaigns.length) {
    const markerTexts = collectImageMarkerTexts(merchantCampaigns);
    campaignVisionRaw = buildVisionContextForCampaigns(llmVisionRaw, {
      saleSectionOcr: robo.sale_section_ocr,
      branchName: robo.branch_name,
      channelClass: robo.channel_class,
      markerTexts,
      campaigns: merchantCampaigns,
    });
    const storeAttributeCode = await fetchStoreAttributeCode(supabase, storeAttributeId);
    const receiptDatetime = typeof extracted.receipt_datetime === 'string'
      ? extracted.receipt_datetime
      : (robo.receipt_datetime ?? null);
    const campaignResult = await applyConfiguredCampaigns(supabase, {
      merchantId: args.merchantId,
      storeAttributeId,
      storeAttributeCode,
      receiptDatetime,
      campaigns: merchantCampaigns,
      extracted,
      visionRaw: campaignVisionRaw,
      saleSectionFallback: robo.sale_section_ocr,
      branchNameFallback: robo.branch_name,
      channelClassFallback: robo.channel_class,
    });
    extracted = campaignResult.extracted;
  }

  const { data: evalData, error: evalError } = await supabase.rpc(
    'fn_ocr_evaluate_channel_receipt',
    {
      p_merchant_id: args.merchantId,
      p_receipt_upload_id: null,
      p_extracted: extracted,
      p_store_attribute_id: storeAttributeId,
    },
  );
  if (evalError) {
    return {
      index: args.index,
      status: 'error',
      error: 'evaluate_failed',
      details: evalError.message,
      image_url: upload.url,
      store_attribute_id: storeAttributeId,
    };
  }

  const evaluation = evalData as EvaluateResult;
  const ocrSuggestions = enrichOcrSuggestions(
    (evaluation.ocr_suggestions ?? {}) as Record<string, unknown>,
    storeAttributeId,
    salesChannelName,
    storeResolved,
    robo.receipt_datetime,
    robo,
    channelResolved.matchedBy,
  );
  if (campaignVisionRaw && Array.isArray(campaignVisionRaw.image_markers)) {
    ocrSuggestions.image_markers = campaignVisionRaw.image_markers;
  }
  const manualReasons = Array.isArray(evaluation.reasons)
    ? evaluation.reasons.filter((reason): reason is string => typeof reason === 'string' && reason.length > 0)
    : [];
  const campaignAutoApprove = Boolean(
    (extracted._campaign as Record<string, unknown> | undefined)?.applied
      && (extracted._campaign as Record<string, unknown>)?.routing === 'auto_approve',
  );
  if (channelResolved.ok && channelResolved.channelAutofill && !campaignAutoApprove) {
    manualReasons.push('channel_unknown');
  }
  if (manualReasons.length) ocrSuggestions.failures = [...new Set(manualReasons)];

  const purchaseLineItems = evaluation.route === 'auto'
    ? await matchedItemsForPurchase(supabase, args.merchantId, ocrSuggestions)
    : [];
  const adminAutofillItems = await buildAdminAutofillItems(
    supabase,
    args.merchantId,
    ocrSuggestions,
  );
  ocrSuggestions.admin_receipt_items = adminAutofillItems;
  if (llmVisionRaw) {
    if (!ocrSuggestions.receipt_number && llmVisionRaw.receipt_number) {
      ocrSuggestions.receipt_number = llmVisionRaw.receipt_number;
    }
    if (!ocrSuggestions.grand_total && llmVisionRaw.grand_total != null) {
      ocrSuggestions.grand_total = llmVisionRaw.grand_total;
    }
    if (!ocrSuggestions.receipt_datetime && (llmVisionRaw.receipt_datetime || robo.receipt_datetime)) {
      ocrSuggestions.receipt_datetime = llmVisionRaw.receipt_datetime ?? robo.receipt_datetime;
    }
  }

  const receiptNumber = (ocrSuggestions.receipt_number as string)
    ?? (extracted.receipt_number as string)
    ?? null;
  const eligibleAmount = Number(evaluation.eligible_amount ?? 0);

  if (!uploadEarnChannelId) {
    return {
      index: args.index,
      status: 'error',
      error: 'upload_receipt_earn_channel_not_found',
      details: 'No purchase:receipt_upload earn channel for merchant',
      image_url: upload.url,
      store_attribute_id: storeAttributeId,
    };
  }

  const uploadParams = buildUploadRpcParams({
    merchantId: args.merchantId,
    imageUrl: upload.url,
    member: args.member,
    batchId: args.batchId,
    earningChannelId: uploadEarnChannelId,
    storeId: storeIdForRow,
    userTel: args.userTel,
    userFullName: args.userFullName,
    sellerCode: args.sellerCode,
    outcomeType: args.outcomeType,
    outcomeMissionId: args.outcomeMissionId,
    outcomeChannelId: args.outcomeChannelId,
    status: evaluation.route === 'auto' ? 'approved' : 'pending',
    ocrSuggestions,
    receiptNumber,
    estimatedPoints: eligibleAmount,
  });

  const purchaseParams = evaluation.route === 'auto'
    ? buildPurchaseRpcParams({
      merchantId: args.merchantId,
      member: args.member,
      earningChannelId: uploadEarnChannelId,
      storeId: storeIdForRow,
      finalAmount: eligibleAmount,
      receiptNumber,
      lineItems: purchaseLineItems,
    })
    : null;

  if (args.dryRun) {
    return buildDryRunProcessResult({
      index: args.index,
      route: evaluation.route === 'auto' ? 'auto' : 'manual',
      ocrSuggestions,
      receiptNumber,
      eligibleAmount,
      points: eligibleAmount,
      reasons: manualReasons.length ? [...new Set(manualReasons)] : [],
      imageUrl: upload.url,
      storeAttributeId,
      extractionSource,
    });
  }

  const saved = await persistChannelReceipt(supabase, {
    merchantId: args.merchantId,
    member: args.member,
    route: evaluation.route === 'auto' ? 'auto' : 'manual',
    eligibleAmount,
    upload: uploadParams,
    purchase: purchaseParams,
  });

  if (!saved.success) {
    return {
      index: args.index,
      status: 'error',
      error: evaluation.route === 'auto' ? 'purchase_failed' : 'persist_failed',
      details: saved.error ?? undefined,
      eligible_amount: eligibleAmount,
      store_attribute_id: storeAttributeId,
      roboflow_source: extractionSource,
    };
  }

  return {
    index: args.index,
    status: saved.status ?? (evaluation.route === 'auto' ? 'approved' : 'pending'),
    points: saved.points ?? 0,
    eligible_amount: eligibleAmount,
    reasons: saved.reasons ?? evaluation.reasons ?? [],
    receipt_upload_id: saved.receipt_upload_id,
    purchase_ledger_id: saved.purchase_ledger_id,
    route: evaluation.route,
    error: saved.error ?? undefined,
    roboflow_source: extractionSource,
  };
}
