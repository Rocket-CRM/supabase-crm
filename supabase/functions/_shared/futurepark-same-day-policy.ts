/** Server-side same-day and future-date receipt policy for Future Park upload/OCR (Bangkok calendar day). */

const BANGKOK_OFFSET_MS = 7 * 60 * 60 * 1000;
const DATE_ONLY_RE = /^(\d{4}-\d{2}-\d{2})$/;
const ISO_WITH_TZ_RE = /^\d{4}-\d{2}-\d{2}[T ]\d{2}:\d{2}.*(?:Z|[+-]\d{2}(?::?\d{2})?)$/i;
const ISO_NAIVE_PREFIX_RE = /^(\d{4}-\d{2}-\d{2})[T ]/;
const SHORT_OFFSET_RE = /([+-])(\d{2})$/;

export const FUTUREPARK_REQUIRE_SAME_DAY_ENV = 'FUTUREPARK_REQUIRE_SAME_DAY_RECEIPT';
export const SAME_DAY_MERCHANTS = ['futurepark'];

export const RECEIPT_FUTURE_DATE_CODE = 'receipt_future_date';
export const RECEIPT_FUTURE_DATE_MESSAGES: Record<string, string> = {
  en: 'Receipt date is in the future',
  th: 'วันที่ในใบเสร็จเป็นวันในอนาคต',
};

/** Today's calendar date in Asia/Bangkok as YYYY-MM-DD. */
export function getTodayBangkok(): string {
  const now = new Date(Date.now() + BANGKOK_OFFSET_MS);
  return now.toISOString().split('T')[0];
}

/**
 * Extract the Asia/Bangkok calendar date (YYYY-MM-DD) from an OCR or stored receipt datetime.
 * - Bare YYYY-MM-DD and naive YYYY-MM-DD[T ]HH:mm... are Bangkok wall dates.
 * - Timestamps with an explicit timezone suffix are converted to Asia/Bangkok first.
 */
export function getReceiptDateBangkok(datetime: string | null | undefined): string | null {
  try {
    const raw = String(datetime || '').trim();
    if (!raw) return null;
    const dateOnly = raw.match(DATE_ONLY_RE);
    if (dateOnly) return dateOnly[1];
    if (ISO_WITH_TZ_RE.test(raw)) {
      const normalized = raw.replace(' ', 'T').replace(SHORT_OFFSET_RE, '$1$2:00');
      const d = new Date(normalized);
      if (isNaN(d.getTime())) return null;
      return new Date(d.getTime() + BANGKOK_OFFSET_MS).toISOString().split('T')[0];
    }
    const withTime = raw.match(ISO_NAIVE_PREFIX_RE);
    if (withTime) return withTime[1];
    const d = new Date(raw);
    if (isNaN(d.getTime())) return null;
    return new Date(d.getTime() + BANGKOK_OFFSET_MS).toISOString().split('T')[0];
  } catch {
    return null;
  }
}

/** True when the receipt's Bangkok calendar date is strictly after today in Bangkok. */
export function isReceiptDateInFutureBangkok(
  datetime: string | null | undefined,
  todayBkk: string = getTodayBangkok(),
): boolean {
  const receiptDate = getReceiptDateBangkok(datetime);
  return Boolean(receiptDate && receiptDate > todayBkk);
}

/** When unset, default true (production: receipt date must be today). Set to false for UAT/testing. */
export function isFutureparkRequireSameDayFromEnv(): boolean {
  const raw = (Deno.env.get(FUTUREPARK_REQUIRE_SAME_DAY_ENV) ?? 'true').trim().toLowerCase();
  return raw !== 'false' && raw !== '0' && raw !== 'no' && raw !== 'off';
}

export function isFutureparkMerchant(merchantCode: string): boolean {
  return SAME_DAY_MERCHANTS.some((m) => merchantCode.toLowerCase().includes(m));
}

export type ResolveCheckDateResult = {
  effectiveCheckDate: boolean;
  envRequireSameDay: boolean;
  clientCheckDate: boolean;
  ignoredClientOverride: boolean;
};

/**
 * Resolves whether same-day validation runs for this request.
 * - Future Park + env require same day: always enforce (ignore client check_date=false).
 * - Future Park + env off: honor client check_date (testing).
 * - Other merchants: pass through client check_date (only affects FP merchants in validators).
 */
export function resolveFutureparkCheckDate(
  merchantCode: string,
  clientCheckDate: boolean,
  opts?: { bypassEnvLock?: boolean },
): ResolveCheckDateResult {
  const envRequireSameDay = isFutureparkRequireSameDayFromEnv();
  const isFp = isFutureparkMerchant(merchantCode);

  if (!isFp) {
    return {
      effectiveCheckDate: clientCheckDate,
      envRequireSameDay,
      clientCheckDate,
      ignoredClientOverride: false,
    };
  }

  if (opts?.bypassEnvLock) {
    return {
      effectiveCheckDate: clientCheckDate,
      envRequireSameDay,
      clientCheckDate,
      ignoredClientOverride: false,
    };
  }

  if (envRequireSameDay) {
    return {
      effectiveCheckDate: true,
      envRequireSameDay,
      clientCheckDate,
      ignoredClientOverride: clientCheckDate === false,
    };
  }

  return {
    effectiveCheckDate: clientCheckDate,
    envRequireSameDay,
    clientCheckDate,
    ignoredClientOverride: false,
  };
}

export function logCheckDateResolution(
  log: (msg: string) => void,
  resolved: ResolveCheckDateResult,
): void {
  log(
    `Same-day policy: ${FUTUREPARK_REQUIRE_SAME_DAY_ENV}=${resolved.envRequireSameDay}, client check_date=${resolved.clientCheckDate}, effective=${resolved.effectiveCheckDate}`,
  );
  if (resolved.ignoredClientOverride) {
    log('Same-day policy: ignored client check_date=false (env requires same-day receipts)');
  }
  if (!resolved.effectiveCheckDate) {
    log('Same-day check DISABLED (effective check_date=false)');
  }
}
