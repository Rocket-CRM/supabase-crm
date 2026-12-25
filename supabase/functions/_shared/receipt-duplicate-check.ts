import type { SupabaseClient } from "https://esm.sh/@supabase/supabase-js@2.38.4";

export const RECEIPT_SHORT_NUMBER_WINDOW_MINUTES = 10;

const BANGKOK_OFFSET_MS = 7 * 60 * 60 * 1000;
const DATE_ONLY_RE = /^(\d{4}-\d{2}-\d{2})$/;
const ISO_WITH_TZ_RE = /^\d{4}-\d{2}-\d{2}[T ]\d{2}:\d{2}.*(?:Z|[+-]\d{2}(?::?\d{2})?)$/i;
const ISO_NAIVE_DATE_RE = /^(\d{4}-\d{2}-\d{2})[T ]/;
const ISO_WALL_DATETIME_RE = /^(\d{4}-\d{2}-\d{2})[T ](\d{2}:\d{2})(?::(\d{2}))?(?:\.\d+)?/;
const SHORT_OFFSET_RE = /([+-])(\d{2})$/;

/** Match live `fn_is_short_receipt_number` / `fn_normalize_receipt_number`. */
export function isShortReceiptNumber(raw: string | null | undefined): boolean {
  if (raw == null || raw === "") return false;
  const normalized = String(raw)
    .trim()
    .toUpperCase()
    .replace(/O/g, "0")
    .replace(/[^0-9A-Z]/g, "");
  return /^[0-9]{1,4}$/.test(normalized);
}

/**
 * Extract Bangkok calendar date (`YYYY-MM-DD`), mirroring `public.fn_receipt_wall_date`.
 * - Bare `YYYY-MM-DD` and naive `YYYY-MM-DD[T ]...` are Bangkok wall dates.
 * - Explicit `Z` / `±HH[:MM]` timestamps convert to `Asia/Bangkok` first.
 */
export function extractReceiptWallDate(input: string | null | undefined): string | null {
  if (input == null) return null;
  const raw = String(input).trim();
  if (!raw) return null;
  const dateOnly = raw.match(DATE_ONLY_RE);
  if (dateOnly) return dateOnly[1];
  if (ISO_WITH_TZ_RE.test(raw)) {
    const normalized = raw.replace(" ", "T").replace(SHORT_OFFSET_RE, "$1$2:00");
    const ms = Date.parse(normalized);
    if (Number.isNaN(ms)) return null;
    return new Date(ms + BANGKOK_OFFSET_MS).toISOString().slice(0, 10);
  }
  const naive = raw.match(ISO_NAIVE_DATE_RE);
  return naive ? naive[1] : null;
}

/** Fail-closed date comparison: true when either date is unparseable/missing or both match. */
export function receiptDatesMatchOrUnknown(
  a: string | null | undefined,
  b: string | null | undefined,
): boolean {
  const dateA = extractReceiptWallDate(a);
  const dateB = extractReceiptWallDate(b);
  if (!dateA || !dateB) return true;
  return dateA === dateB;
}

function parseReceiptWallDatetimeMs(input: string | null | undefined): number | null {
  if (input == null) return null;
  const raw = String(input).trim();
  if (!raw || !/[T ]\d{2}:\d{2}/.test(raw)) return null;
  if (ISO_WITH_TZ_RE.test(raw)) {
    const normalized = raw.replace(" ", "T").replace(SHORT_OFFSET_RE, "$1$2:00");
    const ms = Date.parse(normalized);
    return Number.isNaN(ms) ? null : ms;
  }
  const m = raw.match(ISO_WALL_DATETIME_RE);
  if (!m) return null;
  const sec = m[3] ?? "00";
  const ms = Date.parse(`${m[1]}T${m[2]}:${sec}+07:00`);
  return Number.isNaN(ms) ? null : ms;
}

/**
 * True when both sides have clock times within ±10m, or when clock time is missing
 * (falling back to fail-closed same-date check when `scopeByReceiptDate` is true).
 */
export function receiptTimesWithinShortNumberWindow(
  a: string | null | undefined,
  b: string | null | undefined,
  scopeByReceiptDate = false,
): boolean {
  const msA = parseReceiptWallDatetimeMs(a);
  const msB = parseReceiptWallDatetimeMs(b);
  if (msA == null || msB == null) {
    return scopeByReceiptDate ? receiptDatesMatchOrUnknown(a, b) : true;
  }
  const diffMs = Math.abs(msA - msB);
  return diffMs <= RECEIPT_SHORT_NUMBER_WINDOW_MINUTES * 60 * 1000;
}

/**
 * Same-batch receipt-number duplicate rule (always same member within a batch).
 * Mirrors `fn_receipt_upload_duplicate_matches`:
 * - Short (1–4 pure digits): ±10m when both have time; else date-scoped (or same amount) when enabled.
 * - 5+ / alphanumeric: always collides unless `scopeByReceiptDate` is enabled, in which case
 *   same/unknown wall date OR exact same positive net amount collides.
 */
export function sameBatchReceiptNumbersCollide(
  receiptNumber: string | null | undefined,
  dtA: string | null | undefined,
  dtB: string | null | undefined,
  amountA: number | null | undefined,
  amountB: number | null | undefined,
  scopeByReceiptDate: boolean,
): boolean {
  const samePositiveAmount =
    typeof amountA === "number" &&
    typeof amountB === "number" &&
    Number.isFinite(amountA) &&
    Number.isFinite(amountB) &&
    amountA > 0 &&
    amountA === amountB;

  if (isShortReceiptNumber(receiptNumber)) {
    const msA = parseReceiptWallDatetimeMs(dtA);
    const msB = parseReceiptWallDatetimeMs(dtB);
    if (msA != null && msB != null) {
      return Math.abs(msA - msB) <= RECEIPT_SHORT_NUMBER_WINDOW_MINUTES * 60 * 1000;
    }
    if (!scopeByReceiptDate) return true;
    return receiptDatesMatchOrUnknown(dtA, dtB) || samePositiveAmount;
  }

  if (!scopeByReceiptDate) return true;
  return receiptDatesMatchOrUnknown(dtA, dtB) || samePositiveAmount;
}

/** Single source of truth matching `fn_merchant_duplicate_scope_by_receipt_date`. */
export async function shouldScopeDuplicatesByReceiptDate(
  supabase: SupabaseClient,
  merchantId: string,
): Promise<boolean> {
  if (!merchantId) return false;
  try {
    const { data, error } = await supabase
      .from("feature_config")
      .select("config")
      .eq("merchant_id", merchantId)
      .eq("feature_key", "upload_receipt")
      .maybeSingle();
    if (error || !data?.config || typeof data.config !== "object") return false;
    return (data.config as Record<string, unknown>).duplicate_check_scope_by_receipt_date === true;
  } catch {
    return false;
  }
}

/** Bangkok-local wall datetime for duplicate key, e.g. 2024-06-04T14:44:00 (null if time missing). */
export function groupReceiptDatetimeKey(group: Record<string, unknown>): string | null {
  const combined = typeof group.receipt_datetime === "string" ? group.receipt_datetime.trim() : "";
  if (combined) return combined;

  const date = typeof group.transaction_date === "string" ? group.transaction_date.trim() : "";
  const rawTime = typeof group.transaction_time === "string" ? group.transaction_time.trim() : "";
  if (!date || !rawTime) return null;

  const time = rawTime.length === 5 ? `${rawTime}:00` : rawTime;
  return `${date}T${time}`;
}

/** Full wall datetime if time exists, else date-only `YYYY-MM-DD` (for date-scoped duplicate checks). */
export function groupReceiptDateOrDatetime(group: Record<string, unknown>): string | null {
  const full = groupReceiptDatetimeKey(group);
  if (full) return full;
  const date = typeof group.transaction_date === "string" ? group.transaction_date.trim() : "";
  return date || null;
}

export function groupStoreId(group: Record<string, unknown>): string | null {
  const store = group.store_id ?? group.store;
  return store ? String(store) : null;
}

/** Admin approve + preview: match approved rows and other pending uploads (same duplicate key). */
export const ADMIN_DUPLICATE_STATUSES = ["approved", "pending"] as const;

export type FindReceiptDuplicateOptions = {
  shortNumberRequireAmount?: boolean;
  scopeByReceiptDate?: boolean | null;
  userId?: string | null;
};

export async function findReceiptDuplicateMatches(
  supabase: SupabaseClient,
  merchantId: string,
  receiptDatetime: string,
  netAmount: number,
  storeId: string | null,
  excludeIds: string[] = [],
  statuses: readonly string[] = ADMIN_DUPLICATE_STATUSES,
  limit = 5,
  receiptNumber: string | null = null,
  options?: FindReceiptDuplicateOptions,
): Promise<{ matches: unknown[]; firstId: string | null }> {
  if (!storeId) {
    return { matches: [], firstId: null };
  }

  const rpcArgs: Record<string, unknown> = {
    p_merchant_id: merchantId,
    p_receipt_datetime: receiptDatetime,
    p_net_amount: netAmount,
    p_store_id: storeId,
    p_exclude_ids: excludeIds.length > 0 ? excludeIds : null,
    p_statuses: [...statuses],
    p_limit: limit,
    p_receipt_number: receiptNumber?.trim() || null,
  };
  if (options?.shortNumberRequireAmount !== undefined) {
    rpcArgs.p_short_number_require_amount = options.shortNumberRequireAmount;
  }
  if (options?.scopeByReceiptDate !== undefined) {
    rpcArgs.p_scope_by_receipt_date = options.scopeByReceiptDate;
  }
  if (options?.userId !== undefined) {
    rpcArgs.p_user_id = options.userId;
  }

  const { data, error } = await supabase.rpc("fn_receipt_upload_duplicate_matches", rpcArgs);

  if (error) {
    console.warn(`duplicate match lookup failed: ${error.message}`);
    return { matches: [], firstId: null };
  }

  const matches = Array.isArray(data) ? data : [];
  const firstId =
    matches.length > 0 && typeof matches[0] === "object" && matches[0] !== null
      ? String((matches[0] as { receipt_upload_id?: string }).receipt_upload_id ?? "") || null
      : null;

  return { matches, firstId: firstId || null };
}

/** @deprecated Use findReceiptDuplicateMatches — kept for call sites that only want approved. */
export async function findApprovedDuplicateMatches(
  supabase: SupabaseClient,
  merchantId: string,
  receiptDatetime: string,
  netAmount: number,
  storeId: string | null,
  excludeIds: string[] = [],
  limit = 5,
): Promise<{ matches: unknown[]; firstId: string | null }> {
  return findReceiptDuplicateMatches(
    supabase,
    merchantId,
    receiptDatetime,
    netAmount,
    storeId,
    excludeIds,
    ["approved"],
    limit,
  );
}
