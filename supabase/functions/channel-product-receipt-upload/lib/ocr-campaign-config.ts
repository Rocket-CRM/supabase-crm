import type { SupabaseClient } from 'https://esm.sh/@supabase/supabase-js@2.38.4';

export type OcrCampaignLineAction = {
  /** Default `remap_matched` — rewrite matched lines. `append_line` adds one allow-list row. */
  action?: 'remap_matched' | 'append_line';
  when_line_matched_allow_list?: boolean;
  printed_name_glob?: string | null;
  map_to_product_name?: string;
  quantity?: number;
  amount?: number;
};

export type OcrCampaignConfig = {
  id: string;
  enabled?: boolean;
  valid_from?: string | null;
  valid_to?: string | null;
  store_attribute_codes?: string[] | null;
  trigger?: {
    type?: string;
    match?: {
      primary_text?: string;
      secondary_text_any?: string[];
    };
  };
  line_actions?: OcrCampaignLineAction[];
  on_applied?: {
    routing?: 'auto_approve' | 'auto_fill_only';
    reconciliation_mode?: 'skip' | 'strict' | null;
  };
};

function parseCampaignRow(raw: unknown): OcrCampaignConfig | null {
  if (!raw || typeof raw !== 'object') return null;
  const row = raw as Record<string, unknown>;
  const id = typeof row.id === 'string' ? row.id.trim() : '';
  if (!id) return null;
  return row as OcrCampaignConfig;
}

/** Load all campaigns[] from active receipt OCR set rules for a merchant. */
export async function loadMerchantOcrCampaigns(
  supabase: SupabaseClient,
  merchantId: string,
): Promise<OcrCampaignConfig[]> {
  const { data, error } = await supabase
    .from('receipt_ocr_set_rule')
    .select('rules')
    .eq('merchant_id', merchantId)
    .eq('is_active', true);

  if (error || !data?.length) return [];

  const out: OcrCampaignConfig[] = [];
  const seen = new Set<string>();
  for (const row of data) {
    const rules = row.rules as Record<string, unknown> | null;
    const campaigns = rules?.campaigns;
    if (!Array.isArray(campaigns)) continue;
    for (const c of campaigns) {
      const parsed = parseCampaignRow(c);
      if (!parsed || seen.has(parsed.id)) continue;
      seen.add(parsed.id);
      out.push(parsed);
    }
  }
  return out;
}

/**
 * Campaigns that apply to this upload. A member who picked the points outcome
 * opted out of the campaign path, so the receipt reads as a plain one.
 */
export async function loadOcrCampaignsForOutcome(
  supabase: SupabaseClient,
  merchantId: string,
  outcomeType: string | null | undefined,
): Promise<OcrCampaignConfig[]> {
  if (outcomeType?.trim().toLowerCase() === 'points') return [];
  return loadMerchantOcrCampaigns(supabase, merchantId);
}

/** Merchant has a stamp/marker campaign that auto-approves when applied (e.g. JRK). */
export function hasAutoApproveImageMarkerCampaign(campaigns: OcrCampaignConfig[]): boolean {
  return campaigns.some((c) =>
    c.enabled !== false
    && c.trigger?.type === 'image_marker'
    && c.on_applied?.routing === 'auto_approve'
  );
}

/** Primary marker texts for vision prompt (image_marker triggers). */
export function collectImageMarkerTexts(campaigns: OcrCampaignConfig[]): string[] {
  const texts = new Set<string>();
  for (const c of campaigns) {
    if (c.enabled === false) continue;
    if (c.trigger?.type !== 'image_marker') continue;
    const primary = c.trigger.match?.primary_text?.trim();
    if (primary) texts.add(primary);
  }
  return [...texts];
}

export async function fetchStoreAttributeCode(
  supabase: SupabaseClient,
  storeAttributeId: string,
): Promise<string | null> {
  const { data, error } = await supabase
    .from('store_attributes')
    .select('attribute_code')
    .eq('id', storeAttributeId)
    .maybeSingle();
  if (error || !data) return null;
  return typeof data.attribute_code === 'string' ? data.attribute_code : null;
}
