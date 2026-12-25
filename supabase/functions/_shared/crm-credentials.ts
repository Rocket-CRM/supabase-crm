/** Keys in merchant_credentials.credentials for CRM_v1 service. */
export const CRM_CREDENTIAL_UAT_ACCESS_TOKEN_KEY = 'rocket-access-token-uat';
export const CRM_CREDENTIAL_ACCESS_TOKEN_KEY = 'rocket-access-token';
export const CRM_CREDENTIAL_MERCHANT_ID_KEY = 'rocket-merchant-id';
export const CRM_CREDENTIAL_USER_ID_KEY = 'rocket-user-id';
export const CRM_CREDENTIAL_UAT_USER_ID_KEY = 'rocket-user-id-uat';
/** Old CRM counter store where receipt upload / admin approval is attributed. */
export const CRM_CREDENTIAL_UPLOAD_AT_STORE_ID_KEY = 'upload-at-store-id';

export type CrmCredentials = {
  apiKey: string;
  merchantId: string;
  userId: string;
  uploadAtStoreId: string | null;
};

/** Prefer UAT token + UAT user id; fall back to production pair (never x-api-key). */
export function parseCrmCredentials(raw: unknown): CrmCredentials | null {
  if (!raw || typeof raw !== 'object') return null;
  const credentials = raw as Record<string, string>;
  const uatToken = credentials[CRM_CREDENTIAL_UAT_ACCESS_TOKEN_KEY];
  const prodToken = credentials[CRM_CREDENTIAL_ACCESS_TOKEN_KEY];
  const apiKey = uatToken || prodToken;
  const merchantId = credentials[CRM_CREDENTIAL_MERCHANT_ID_KEY];
  const userId = uatToken
    ? credentials[CRM_CREDENTIAL_UAT_USER_ID_KEY] || credentials[CRM_CREDENTIAL_USER_ID_KEY]
    : credentials[CRM_CREDENTIAL_USER_ID_KEY];
  if (!apiKey || !merchantId || !userId) return null;
  const uploadAtStoreId = readCredentialStoreId(credentials);
  return { apiKey, merchantId, userId, uploadAtStoreId };
}

function readCredentialStoreId(credentials: Record<string, string>): string | null {
  const direct = credentials[CRM_CREDENTIAL_UPLOAD_AT_STORE_ID_KEY]?.trim();
  if (direct) return direct;
  const legacy = credentials['rocket-upload-at-store-id']?.trim();
  return legacy || null;
}

/** Old CRM counter store from merchant_credentials.credentials only. */
export function resolveCrmUploadAtStoreId(creds: CrmCredentials | null): string | null {
  const fromCreds = creds?.uploadAtStoreId?.trim();
  return fromCreds || null;
}

export async function getCrmCredentials(sb: any, merchantId: string): Promise<CrmCredentials | null> {
  const { data, error } = await sb
    .from('merchant_credentials')
    .select('credentials')
    .eq('merchant_id', merchantId)
    .eq('service_name', 'CRM_v1')
    .single();
  if (error || !data?.credentials) return null;
  return parseCrmCredentials(data.credentials);
}

/** Service-role lookup for BFF duplicate check (avoids admin RLS on merchant_credentials). */
export async function getCrmProxyContextFromMerchantPgId(
  sb: any,
  merchantPgId: string,
): Promise<{ merchantPgId: string; merchantMongoId: string; rocketUserId: string } | null> {
  const { data: merchant, error: merchantError } = await sb
    .from('merchant_master')
    .select('id, mongo_id')
    .eq('id', merchantPgId)
    .maybeSingle();
  if (merchantError || !merchant?.id || !merchant?.mongo_id) return null;

  const creds = await getCrmCredentials(sb, merchant.id);
  if (!creds?.userId) return null;

  return {
    merchantPgId: merchant.id,
    merchantMongoId: String(merchant.mongo_id),
    rocketUserId: creds.userId,
  };
}
