import type { SupabaseClient } from 'https://esm.sh/@supabase/supabase-js@2.38.4';

const MAX_HINT_CHARS = 480;

export type ReceiptOcrHintRow = { key: string; value: string };
export type HintsByChannel = Map<string, ReceiptOcrHintRow[]>;

type ConfiguredSalesChannel = {
  id: string;
  attribute_code: string;
  attribute_name: string;
};

/** Minimum vision / LLM channel confidence for verified resolution (env override). */
export function receiptChannelMinConfidence(): number {
  const raw = Deno.env.get('RECEIPT_CHANNEL_MIN_CONFIDENCE');
  if (!raw) return 0.8;
  const n = Number(raw);
  return Number.isFinite(n) ? Math.min(1, Math.max(0, n)) : 0.8;
}

export type ChannelFirstReadConfig = {
  id: string;
  code: string;
  name: string;
  printed_names: string | null;
  reading_hints: Array<{ key: string; value: string }>;
};

/** All receipt_ocr_hints rows for configured channels (full hint_value, no truncation). */
export async function loadReceiptOcrHintsByChannel(
  supabase: SupabaseClient,
  merchantId: string,
  channelIds: string[],
): Promise<HintsByChannel> {
  const uniqueIds = [...new Set(channelIds.filter(Boolean))];
  const out: HintsByChannel = new Map();
  if (!uniqueIds.length) return out;

  const { data, error } = await supabase
    .from('receipt_ocr_hints')
    .select('store_attribute_id, hint_key, hint_value')
    .eq('merchant_id', merchantId)
    .in('store_attribute_id', uniqueIds);

  if (error || !data?.length) return out;

  for (const row of data) {
    const id = row.store_attribute_id as string;
    const key = String(row.hint_key ?? '').trim();
    const value = String(row.hint_value ?? '').trim();
    if (!id || !key || !value) continue;
    const list = out.get(id) ?? [];
    list.push({ key, value });
    out.set(id, list);
  }
  return out;
}

export function storeHintFromMap(hintsByChannel: HintsByChannel, channelId: string): string | null {
  const store = hintsByChannel.get(channelId)?.find((r) => r.key === 'store');
  return store?.value ?? null;
}

/** Per-channel reading config for the first vision read (from preloaded hints). */
export function channelFirstReadConfigsFromHints(
  channels: ConfiguredSalesChannel[],
  hintsByChannel: HintsByChannel,
): ChannelFirstReadConfig[] {
  return channels.map((c) => {
    const rows = hintsByChannel.get(c.id) ?? [];
    const storeRow = rows.find((r) => r.key === 'store');
    const printed_names = storeRow?.value ?? null;
    const reading_hints = rows
      .filter((r) => r.key !== 'store' && r.key !== 'product_match')
      .sort((a, b) => a.key.localeCompare(b.key));
    return {
      id: c.id,
      code: c.attribute_code,
      name: c.attribute_name,
      printed_names,
      reading_hints,
    };
  });
}

/** Per-channel reading hints (hint_key store) for Jev channel disambiguation. */
export async function loadChannelStoreHintsForJev(
  supabase: SupabaseClient,
  merchantId: string,
  channelIds: string[],
): Promise<Map<string, string>> {
  const hintsByChannel = await loadReceiptOcrHintsByChannel(supabase, merchantId, channelIds);
  const out = new Map<string, string>();
  for (const [id, rows] of hintsByChannel) {
    const store = rows.find((r) => r.key === 'store');
    if (!store?.value) continue;
    const value = store.value.length > MAX_HINT_CHARS
      ? `${store.value.slice(0, MAX_HINT_CHARS)}…`
      : store.value;
    out.set(id, value);
  }
  return out;
}
