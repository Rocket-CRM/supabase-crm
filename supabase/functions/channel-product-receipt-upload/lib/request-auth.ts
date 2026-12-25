import type { SupabaseClient } from 'https://esm.sh/@supabase/supabase-js@2.38.4';
import { verify } from 'https://deno.land/x/djwt@v2.8/mod.ts';
import { getMemberJwtSecret } from './member-session.ts';

export const AUTH_CORS_HEADERS = {
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Headers':
    'authorization, x-client-info, apikey, content-type, x-merchant-code, x-ocr-eval-secret',
};

type MemberJwtPayload = {
  sub?: string;
  user_id?: string;
  merchant_id?: string;
  role?: string;
  [key: string]: unknown;
};

function timingSafeEqual(a: string, b: string): boolean {
  const aa = new TextEncoder().encode(a);
  const bb = new TextEncoder().encode(b);
  if (aa.length !== bb.length) return false;
  let diff = 0;
  for (let i = 0; i < aa.length; i++) diff |= aa[i] ^ bb[i];
  return diff === 0;
}

export function authError(
  status: number,
  code: string,
  message?: string,
  corsHeaders: Record<string, string> = AUTH_CORS_HEADERS,
): Response {
  return new Response(
    JSON.stringify({ success: false, code, error: message ?? code }),
    { status, headers: { ...corsHeaders, 'Content-Type': 'application/json' } },
  );
}

export function hasEvalSecret(req: Request): boolean {
  const expected = (Deno.env.get('OCR_EVAL_SHARED_SECRET') || '').trim();
  if (!expected) return false;
  const got = (req.headers.get('X-OCR-Eval-Secret') || '').trim();
  if (!got) return false;
  return timingSafeEqual(got, expected);
}

function bearerToken(req: Request): string | null {
  const auth = req.headers.get('Authorization')?.replace(/^Bearer\s+/i, '').trim();
  if (auth) return auth;
  const apikey = (req.headers.get('apikey') || req.headers.get('x-api-key') || '').trim();
  return apikey || null;
}

/** Service-role bearer for internal dry_run eval (merchant_id + user_id in body). */
export async function isServiceRoleBearer(req: Request): Promise<boolean> {
  const token = bearerToken(req);
  if (!token) return false;

  const serviceKey = (Deno.env.get('SUPABASE_SERVICE_ROLE_KEY') || '').trim();
  if (serviceKey && timingSafeEqual(token, serviceKey)) return true;

  const jwtSecret = getMemberJwtSecret();
  if (!jwtSecret) return false;

  const key = await crypto.subtle.importKey(
    'raw',
    new TextEncoder().encode(jwtSecret),
    { name: 'HMAC', hash: 'SHA-256' },
    false,
    ['verify'],
  );

  try {
    const payload = (await verify(token, key)) as { role?: string };
    return payload.role === 'service_role';
  } catch {
    return false;
  }
}

export async function verifyMemberRequest(
  req: Request,
  supabase: SupabaseClient,
): Promise<
  | { ok: true; userId: string; merchantId: string }
  | { ok: false; response: Response }
> {
  const authHeader = req.headers.get('Authorization');
  if (!authHeader?.startsWith('Bearer ')) {
    return { ok: false, response: authError(401, 'unauthorized', 'Missing authorization') };
  }

  const token = authHeader.replace('Bearer ', '').trim();
  const secret = getMemberJwtSecret();
  if (!secret) {
    return { ok: false, response: authError(500, 'unauthorized', 'JWT secret not configured') };
  }

  const key = await crypto.subtle.importKey(
    'raw',
    new TextEncoder().encode(secret),
    { name: 'HMAC', hash: 'SHA-256' },
    false,
    ['verify'],
  );

  let payload: MemberJwtPayload;
  try {
    payload = (await verify(token, key)) as MemberJwtPayload;
  } catch {
    return { ok: false, response: authError(401, 'unauthorized', 'Invalid or expired token') };
  }

  if (payload.role !== 'authenticated') {
    return { ok: false, response: authError(401, 'unauthorized', 'Invalid token role') };
  }

  const userId = payload.user_id || payload.sub;
  const merchantId = payload.merchant_id;
  if (!userId || !merchantId) {
    return { ok: false, response: authError(401, 'unauthorized', 'Token missing required claims') };
  }

  const merchantCodeHeader = (req.headers.get('x-merchant-code') || '').trim();
  if (merchantCodeHeader) {
    const { data: merchantRow, error } = await supabase
      .from('merchant_master')
      .select('id')
      .ilike('merchant_code', merchantCodeHeader)
      .maybeSingle();
    if (error || !merchantRow?.id || merchantRow.id !== merchantId) {
      return { ok: false, response: authError(403, 'merchant_mismatch', 'Merchant does not match token') };
    }
  }

  const { data: account, error: accountError } = await supabase
    .from('user_accounts')
    .select('id')
    .eq('id', userId)
    .eq('merchant_id', merchantId)
    .maybeSingle();
  if (accountError || !account) {
    return { ok: false, response: authError(401, 'unauthorized', 'Member not found for merchant') };
  }

  return { ok: true, userId, merchantId };
}
