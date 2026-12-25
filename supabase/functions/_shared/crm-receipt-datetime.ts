/**
 * OCR / admin receipt times are Bangkok wall-clock without an offset
 * (e.g. `2026-08-03T21:34:00`). Postgres session TZ is UTC, so casting that
 * string to timestamptz treats the clock face as UTC and shifts evening
 * receipts to the next Bangkok calendar day (breaks daily purchase quotas).
 *
 * Append +07:00 for naive values; leave explicit Z / offsets unchanged.
 * Date-only → noon Bangkok (same convention as native sync).
 */
export function asBangkokTimestamptz(input: string | null | undefined): string | null {
  if (input == null) return null;
  const raw = String(input).trim();
  if (!raw) return null;
  if (/([zZ]|[+-]\d{2}:?\d{2})$/.test(raw)) return raw;
  if (/^\d{4}-\d{2}-\d{2}$/.test(raw)) return `${raw}T12:00:00+07:00`;
  const m = raw.match(/^(\d{4}-\d{2}-\d{2})[T ](\d{2}:\d{2})(?::(\d{2}))?(?:\.\d+)?/);
  if (!m) return raw;
  const sec = m[3] ?? '00';
  return `${m[1]}T${m[2]}:${sec}+07:00`;
}

const BANGKOK_OFFSET_MS = 7 * 60 * 60 * 1000;

/**
 * Convert a real UTC/offset instant (e.g. Postgres `created_at`) to Bangkok
 * wall-clock ISO (`YYYY-MM-DDTHH:mm:ss+07:00`).
 *
 * `fn_parse_receipt_timestamptz` strips offsets and interprets the clock face as
 * Bangkok wall time, so passing raw UTC `+00:00` shifts timestamps 7h earlier
 * (and 00:00–06:59 Bangkok uploads onto the previous calendar day).
 * Thailand (`Asia/Bangkok`) is fixed UTC+07:00 with no DST.
 */
export function utcInstantToBangkokTimestamptz(
  input: string | Date | null | undefined,
): string | null {
  if (input == null) return null;
  let d: Date;
  if (input instanceof Date) {
    d = input;
  } else {
    const normalized = String(input)
      .trim()
      .replace(/^(\d{4}-\d{2}-\d{2}) /, '$1T')
      .replace(/([+-]\d{2})$/, '$1:00');
    if (!normalized) return null;
    d = new Date(normalized);
  }
  if (Number.isNaN(d.getTime())) return null;
  const bkk = new Date(d.getTime() + BANGKOK_OFFSET_MS);
  const pad = (n: number) => String(n).padStart(2, '0');
  return `${bkk.getUTCFullYear()}-${pad(bkk.getUTCMonth() + 1)}-${pad(bkk.getUTCDate())}T${pad(bkk.getUTCHours())}:${pad(bkk.getUTCMinutes())}:${pad(bkk.getUTCSeconds())}+07:00`;
}

/** Bangkok calendar date (`YYYY-MM-DD`) from a real UTC/offset instant. */
export function utcInstantToBangkokDate(
  input: string | Date | null | undefined,
): string | null {
  const ts = utcInstantToBangkokTimestamptz(input);
  return ts ? ts.slice(0, 10) : null;
}

/** Build Old CRM receipt date/time fields from OCR ISO datetime (snake_case, no midnight fallback). */
export function buildCrmReceiptDatetimeFields(dt: string | null | undefined): {
  receipt_date: string;
  receipt_time?: string;
  receipt_datetime?: string;
} {
  const fallbackDate = new Date().toISOString().split('T')[0];
  if (!dt) return { receipt_date: fallbackDate };
  const m = String(dt).trim().match(/^(\d{4}-\d{2}-\d{2})(?:T(\d{2}:\d{2}(?::\d{2})?))?/);
  if (!m) return { receipt_date: fallbackDate };
  const receipt_date = m[1];
  const rawTime = m[2] ? (m[2].length === 5 ? `${m[2]}:00` : m[2]) : '';
  if (!rawTime) return { receipt_date };
  return {
    receipt_date,
    receipt_time: rawTime,
    receipt_datetime: `${receipt_date}T${rawTime}`,
  };
}

export type ParsedReceiptDateTime = {
  receipt_date: string;
  receipt_time: string;
  receipt_datetime: string;
};

/** Inbound duplicate check: require date + time (from fields or receipt_datetime split). */
export function parseInboundReceiptDateTime(body: {
  receipt_date?: unknown;
  receipt_time?: unknown;
  receipt_datetime?: unknown;
}): { ok: true; value: ParsedReceiptDateTime } | { ok: false; missing: string[] } {
  const datetimeRaw = typeof body.receipt_datetime === 'string' ? body.receipt_datetime.trim() : '';

  if (datetimeRaw) {
    const m = datetimeRaw.match(/^(\d{4}-\d{2}-\d{2})(?:T(\d{2}:\d{2}(?::\d{2})?))?/);
    if (!m) return { ok: false, missing: ['receipt_datetime'] };
    const receipt_date = m[1];
    const rawTime = m[2] ? (m[2].length === 5 ? `${m[2]}:00` : m[2]) : '';
    if (!rawTime) return { ok: false, missing: ['receipt_time'] };
    return {
      ok: true,
      value: { receipt_date, receipt_time: rawTime, receipt_datetime: `${receipt_date}T${rawTime}` },
    };
  }

  const receipt_date = typeof body.receipt_date === 'string' ? body.receipt_date.trim() : '';
  const rawTime = typeof body.receipt_time === 'string' ? body.receipt_time.trim() : '';
  const missing: string[] = [];
  if (!receipt_date) missing.push('receipt_date');
  if (!rawTime) missing.push('receipt_time');
  if (missing.length > 0) return { ok: false, missing };
  if (!/^\d{4}-\d{2}-\d{2}$/.test(receipt_date)) return { ok: false, missing: ['receipt_date'] };
  if (!/^\d{2}:\d{2}(:\d{2})?$/.test(rawTime)) return { ok: false, missing: ['receipt_time'] };
  const receipt_time = rawTime.length === 5 ? `${rawTime}:00` : rawTime;
  return {
    ok: true,
    value: { receipt_date, receipt_time, receipt_datetime: `${receipt_date}T${receipt_time}` },
  };
}

/** Split stored OCR ISO datetime into CRM date/time fields (no midnight fallback). */
export function splitReceiptDatetimeFields(dt: string | null | undefined): {
  receipt_date: string | null;
  receipt_time: string | null;
} {
  if (!dt) return { receipt_date: null, receipt_time: null };
  const m = String(dt).trim().match(/^(\d{4}-\d{2}-\d{2})(?:T(\d{2}:\d{2}(?::\d{2})?))?/);
  if (!m) return { receipt_date: null, receipt_time: null };
  const receipt_date = m[1];
  const rawTime = m[2] ? (m[2].length === 5 ? `${m[2]}:00` : m[2]) : '';
  return { receipt_date, receipt_time: rawTime || null };
}

/** CRM template upload: receipt_date + optional receipt_time (HH:mm only); no receipt_datetime. */
export function buildCrmUploadDateFields(
  dt: string | null | undefined,
  fallbackCreatedAt?: string | null,
): {
  receipt_date: string;
  receipt_time?: string;
} {
  const fallbackDate =
    utcInstantToBangkokDate(fallbackCreatedAt) ??
    utcInstantToBangkokDate(new Date())!;
  if (!dt) return { receipt_date: fallbackDate };
  const m = String(dt).trim().match(/^(\d{4}-\d{2}-\d{2})(?:T(\d{2}:\d{2})(?::\d{2})?)?/);
  if (!m) return { receipt_date: fallbackDate };
  const receipt_date = m[1];
  const receipt_time = m[2] || undefined;
  if (!receipt_time) return { receipt_date };
  return { receipt_date, receipt_time };
}
