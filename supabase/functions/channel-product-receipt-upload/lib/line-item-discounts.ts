import { log } from './utils.ts';

/** Normalize line index from vision JSON. */
function lineIndex(row: Record<string, unknown>, fallback: number): number {
  const raw = row.index;
  if (typeof raw === 'number' && Number.isFinite(raw)) return raw;
  if (typeof raw === 'string' && /^\d+$/.test(raw)) return Number(raw);
  return fallback;
}

function lineKind(row: Record<string, unknown>): string {
  return String(row.kind ?? 'product').trim().toLowerCase();
}

function isProductLine(row: Record<string, unknown>): boolean {
  const kind = lineKind(row);
  if (kind === 'sku_discount' || kind === 'bill_discount') return false;
  return Number(row.amount ?? 0) > 0;
}

function isLineItemDiscount(row: Record<string, unknown>): boolean {
  const kind = lineKind(row);
  if (kind === 'sku_discount') return true;
  if (kind === 'bill_discount') return false;
  const amt = Number(row.amount ?? 0);
  if (!Number.isFinite(amt) || amt >= 0) return false;
  const name = String(row.name ?? '');
  return /discount|ส่วนลด/i.test(name);
}

function discountRefIndex(row: Record<string, unknown>): number | null {
  const ref = row.ref_index;
  if (typeof ref === 'number' && Number.isFinite(ref)) return ref;
  if (typeof ref === 'string' && /^\d+$/.test(ref.trim())) return Number(ref.trim());
  return null;
}

/** Strip DISCOUNT label to match the product name on the line above (Global House / SGH pattern). */
function productNameFromDiscountLine(name: string): string {
  return name
    .trim()
    .replace(/^discount\s*/i, '')
    .replace(/^ส่วนลด\s*/i, '')
    .trim();
}

function namesMatchForDiscount(productName: string, discountName: string): boolean {
  const p = productName.trim().toLowerCase();
  const d = productNameFromDiscountLine(discountName).toLowerCase();
  if (!p || !d) return false;
  return p === d || p.includes(d) || d.includes(p);
}

/**
 * Apply sku_discount / DISCOUNT lines onto product rows (net line amount for admin + evaluate).
 * Drops consumed discount lines from the returned list; keeps bill_discount rows as-is.
 */
export function applyProductLineDiscounts(
  lineItems: Record<string, unknown>[],
): Record<string, unknown>[] {
  if (!lineItems.length) return lineItems;

  const working = lineItems.map((row, i) => ({
    ...row,
    index: lineIndex(row, i),
    kind: lineKind(row),
  }));

  const products = working.filter(isProductLine);
  if (!products.length) return lineItems;

  const byIndex = new Map<number, Record<string, unknown>>();
  for (const p of products) byIndex.set(Number(p.index), p);

  let applied = 0;

  for (let i = 0; i < working.length; i++) {
    const row = working[i];
    if (!isLineItemDiscount(row)) continue;

    const delta = Number(row.amount ?? 0);
    if (!Number.isFinite(delta) || delta >= 0) continue;

    let target: Record<string, unknown> | undefined;

    const ref = discountRefIndex(row);
    if (ref != null) target = byIndex.get(ref);

    if (!target) {
      for (let j = i - 1; j >= 0; j--) {
        if (isProductLine(working[j])) {
          target = byIndex.get(Number(working[j].index));
          break;
        }
      }
    }

    if (!target) {
      const discName = String(row.name ?? '');
      for (const p of products) {
        if (namesMatchForDiscount(String(p.name ?? ''), discName)) {
          target = p;
          break;
        }
      }
    }

    if (!target) continue;

    const prev = Number(target.amount ?? 0);
    const net = Math.round((prev + delta) * 100) / 100;
    target.amount = net > 0 ? net : 0;
    target.line_total = target.amount;
    if (target.gross_amount == null) target.gross_amount = prev;
    target.discount_applied = Math.round((Number(target.discount_applied ?? 0) + Math.abs(delta)) * 100) / 100;
    applied += 1;
  }

  if (applied > 0) {
    log(`Applied ${applied} line-item discount(s) onto product amounts`);
  }

  const out: Record<string, unknown>[] = [];
  for (const row of working) {
    if (isLineItemDiscount(row)) continue;
    if (lineKind(row) === 'bill_discount') {
      out.push(row);
      continue;
    }
    if (!isProductLine(row) && Number(row.amount ?? 0) <= 0) continue;
    out.push(byIndex.get(Number(row.index)) ?? row);
  }

  return out.length ? out : products;
}
