import type { RoboflowLineProduct, RoboflowResult } from './types.ts';

export const PILOT_DEFAULT_CHANNEL_CLASS = 'Offline Store';

/** New CRM — default test merchant (matches product_master catalog). */
export const NEWCRM_MERCHANT_ID = '09b45463-3812-42fb-9c7f-9d43b6fd3eb9';
export const NEWCRM_DEFAULT_LINE_PRODUCTS: RoboflowLineProduct[] = [
  { name: 'Classic Cotton T-Shirt', amount: 100 },
  { name: 'Premium Polo Shirt', amount: 80 },
  { name: 'Comfort Fit Hoodie', amount: 70 },
];

/** Munasoul pilot — kept for backward-compat tests. */
export const MUNASOUL_MERCHANT_ID = '32790d51-aab4-44de-a74c-19f790120ac7';
export const MUNASOUL_DEFAULT_LINE_PRODUCTS: RoboflowLineProduct[] = [
  { name: 'ครีมบำรุงผิว', amount: 100 },
  { name: 'เซรั่มวิตามินซี', amount: 50 },
  { name: 'โลชั่นบำรุง', amount: 50 },
];

const STUB_PRESETS: Record<string, RoboflowLineProduct[]> = {
  [NEWCRM_MERCHANT_ID]: NEWCRM_DEFAULT_LINE_PRODUCTS,
  [MUNASOUL_MERCHANT_ID]: MUNASOUL_DEFAULT_LINE_PRODUCTS,
};

/** Default stub until Roboflow/LLM channel+line extraction is decided. */
export function getDefaultRoboflowStub(merchantId?: string): RoboflowResult {
  const line_products = (merchantId && STUB_PRESETS[merchantId])
    ?? NEWCRM_DEFAULT_LINE_PRODUCTS;
  const grandTotal = line_products.reduce((sum, line) => sum + line.amount, 0);
  return {
    is_clear: true,
    clarity_reason: null,
    channel_class: PILOT_DEFAULT_CHANNEL_CLASS,
    channel_confidence: 1,
    channel_id: null,
    channel_evidence: null,
    header_ocr: null,
    branch_name: null,
    receipt_datetime: null,
    sale_section_ocr: line_products.map((line) => `${line.name}\n${line.amount}`).join('\n'),
    roboflow_amount: grandTotal,
    line_products,
  };
}

/** Dev stub when USE_OCR_STUB=true (skip LLM OCR). */
export function isOcrStubEnabled(): boolean {
  return Deno.env.get('USE_OCR_STUB') === 'true';
}

/** Live Roboflow only when USE_LIVE_ROBOFLOW=true (legacy). Default path is LLM receipt OCR. */
export function isLiveRoboflowEnabled(): boolean {
  return Deno.env.get('USE_LIVE_ROBOFLOW') === 'true';
}

export function stubToExtracted(robo: RoboflowResult, receiptNumber?: string): Record<string, unknown> {
  const lineItems = robo.line_products.map((p, index) => ({
    index,
    name: p.name,
    amount: p.amount,
    kind: 'product',
    matched_product_id: null,
    match_confidence: 0,
  }));
  const grandTotal = robo.roboflow_amount
    ?? lineItems.reduce((sum, line) => sum + Number(line.amount || 0), 0);
  return {
    receipt_number: receiptNumber ?? `STUB-${crypto.randomUUID().slice(0, 8).toUpperCase()}`,
    grand_total: grandTotal,
    line_items: lineItems,
    _confidence: {
      receipt_number: 0.95,
      receipt_datetime: 0.9,
      line_items: 0.92,
    },
  };
}
