import type { SupabaseClient } from 'https://esm.sh/@supabase/supabase-js@2.38.4';

function channelOcrFromConfig(config: unknown): boolean | null {
  if (!config || typeof config !== 'object' || Array.isArray(config)) return null;
  const value = (config as Record<string, unknown>).channel_ocr_enabled;
  return typeof value === 'boolean' ? value : null;
}

export async function isChannelOcrEnabled(
  supabase: SupabaseClient,
  merchantId: string,
): Promise<boolean> {
  const { data: merchantCfg } = await supabase
    .from('feature_config')
    .select('config')
    .eq('merchant_id', merchantId)
    .eq('feature_group', 'earn_channel')
    .eq('feature_key', 'upload_receipt')
    .maybeSingle();

  const merchantValue = channelOcrFromConfig(merchantCfg?.config);
  if (merchantValue !== null) return merchantValue;

  const { data: mm } = await supabase
    .from('merchant_master')
    .select('plan_id')
    .eq('id', merchantId)
    .maybeSingle();
  if (!mm?.plan_id) return false;

  const { data: planCfg } = await supabase
    .from('feature_config')
    .select('config')
    .eq('plan_id', mm.plan_id)
    .eq('feature_group', 'earn_channel')
    .eq('feature_key', 'upload_receipt')
    .maybeSingle();

  return channelOcrFromConfig(planCfg?.config) ?? false;
}
