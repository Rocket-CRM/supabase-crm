import type { SupabaseClient } from 'https://esm.sh/@supabase/supabase-js@2.38.4';
import { primaryMarkerTriggerHit } from './image-markers.ts';
import { log } from './utils.ts';
import type { OcrCampaignConfig, OcrCampaignLineAction } from './ocr-campaign-config.ts';

function globToRegExp(glob: string): RegExp {
  const escaped = glob.replace(/[.+^${}()|[\]\\]/g, '\\$&').replace(/\*/g, '.*');
  return new RegExp(`^${escaped}$`, 'i');
}

function lineMatchesGlob(name: string, glob: string | null | undefined): boolean {
  if (!glob?.trim()) return true;
  return globToRegExp(glob.trim()).test(name.trim());
}

function parseReceiptInstant(iso: string | null | undefined): Date | null {
  if (!iso?.trim()) return null;
  const d = new Date(iso);
  return Number.isNaN(d.getTime()) ? null : d;
}

function campaignInDateRange(campaign: OcrCampaignConfig, receiptDatetime: string | null): boolean {
  const instant = parseReceiptInstant(receiptDatetime) ?? new Date();
  const from = parseReceiptInstant(campaign.valid_from ?? null);
  const to = parseReceiptInstant(campaign.valid_to ?? null);
  if (from && instant < from) return false;
  if (to && instant > to) return false;
  return true;
}

function campaignMatchesChannel(
  campaign: OcrCampaignConfig,
  storeAttributeCode: string | null,
): boolean {
  const codes = campaign.store_attribute_codes;
  if (!codes?.length) return true;
  if (!storeAttributeCode) return false;
  return codes.some((c) => c.trim().toLowerCase() === storeAttributeCode.trim().toLowerCase());
}

function triggerMatches(
  campaign: OcrCampaignConfig,
  visionRaw: Record<string, unknown> | null,
  extraHaystackParts: Array<string | null | undefined> = [],
): boolean {
  const type = campaign.trigger?.type ?? 'image_marker';
  if (type === 'image_marker') {
    return primaryMarkerTriggerHit(campaign, visionRaw, extraHaystackParts);
  }
  return false;
}

async function resolveAllowListId(
  supabase: SupabaseClient,
  merchantId: string,
  storeAttributeId: string,
  productName: string,
): Promise<string | null> {
  const { data, error } = await supabase
    .from('receipt_ocr_channel_product')
    .select('id')
    .eq('merchant_id', merchantId)
    .eq('store_attribute_id', storeAttributeId)
    .eq('product_name', productName)
    .maybeSingle();
  if (error || !data) return null;
  return data.id as string;
}

function nextProductLineIndex(lineItems: Record<string, unknown>[]): number {
  let maxIndex = -1;
  for (const item of lineItems) {
    const idx = Number(item.index);
    if (Number.isFinite(idx) && idx > maxIndex) maxIndex = idx;
  }
  return maxIndex + 1;
}

function appendCampaignLine(
  lineItems: Record<string, unknown>[],
  action: OcrCampaignLineAction,
  targetAllowListId: string,
  displayName: string,
): number {
  const quantity = action.quantity ?? 1;
  const amount = action.amount ?? 0;
  lineItems.push({
    index: nextProductLineIndex(lineItems),
    name: displayName,
    amount,
    quantity,
    kind: 'product',
    matched_product_id: targetAllowListId,
    match_confidence: 1,
    match_source: 'campaign',
  });
  return 1;
}

function applyLineAction(
  lineItems: Record<string, unknown>[],
  action: OcrCampaignLineAction,
  targetAllowListId: string,
): number {
  let count = 0;
  for (const item of lineItems) {
    if (item.kind !== 'product') continue;
    const matchedId = item.matched_product_id;
    if (action.when_line_matched_allow_list !== false && !matchedId) continue;
    const name = String(item.name ?? '');
    if (!lineMatchesGlob(name, action.printed_name_glob)) continue;
    item.matched_product_id = targetAllowListId;
    item.match_confidence = 1;
    item.match_source = 'campaign';
    count += 1;
  }
  return count;
}

export type ApplyCampaignsResult = {
  extracted: Record<string, unknown>;
  applied: boolean;
  campaignId: string | null;
};

/**
 * First matching active campaign wins. Sets extracted._campaign when a line action applies.
 */
export async function applyConfiguredCampaigns(
  supabase: SupabaseClient,
  args: {
    merchantId: string;
    storeAttributeId: string;
    storeAttributeCode: string | null;
    receiptDatetime: string | null;
    campaigns: OcrCampaignConfig[];
    extracted: Record<string, unknown>;
    visionRaw: Record<string, unknown> | null;
    /** Roboflow/LLM sale text when vision JSON omitted stamps or truncated header. */
    saleSectionFallback?: string | null;
    branchNameFallback?: string | null;
    channelClassFallback?: string | null;
  },
): Promise<ApplyCampaignsResult> {
  const triggerHaystack = [
    args.saleSectionFallback,
    args.branchNameFallback,
    args.channelClassFallback,
  ];
  const lineItems = Array.isArray(args.extracted.line_items)
    ? [...(args.extracted.line_items as Record<string, unknown>[])]
    : [];

  for (const campaign of args.campaigns) {
    if (campaign.enabled === false) continue;
    if (!campaignInDateRange(campaign, args.receiptDatetime)) continue;
    if (!campaignMatchesChannel(campaign, args.storeAttributeCode)) continue;
    if (!triggerMatches(campaign, args.visionRaw, triggerHaystack)) continue;

    const actions = campaign.line_actions ?? [];
    if (!actions.length) continue;

    let linesAffected = 0;
    for (const action of actions) {
      const targetName = action.map_to_product_name?.trim();
      if (!targetName) continue;
      const allowListId = await resolveAllowListId(
        supabase,
        args.merchantId,
        args.storeAttributeId,
        targetName,
      );
      if (!allowListId) {
        log(`Campaign ${campaign.id}: allow-list row not found for "${targetName}"`);
        continue;
      }
      if (action.action === 'append_line') {
        linesAffected += appendCampaignLine(lineItems, action, allowListId, targetName);
      } else {
        linesAffected += applyLineAction(lineItems, action, allowListId);
      }
    }

    if (linesAffected <= 0) {
      log(`Campaign ${campaign.id}: trigger hit but no line actions applied`);
      continue;
    }

    const routing = campaign.on_applied?.routing ?? 'auto_fill_only';
    const reconciliationMode = campaign.on_applied?.reconciliation_mode ?? null;
    const extracted = {
      ...args.extracted,
      line_items: lineItems,
      _campaign: {
        applied: true,
        campaign_id: campaign.id,
        routing,
        reconciliation_mode: reconciliationMode,
        lines_remapped: linesAffected,
      },
    };
    log(`Campaign ${campaign.id} applied: ${linesAffected} line(s), routing=${routing}`);
    return { extracted, applied: true, campaignId: campaign.id };
  }

  return { extracted: { ...args.extracted, line_items: lineItems }, applied: false, campaignId: null };
}
