import type { SupabaseClient } from 'https://esm.sh/@supabase/supabase-js@2.38.4';
import { backfillImageMarkers } from './image-markers.ts';
import { callReceiptLlm, type CallReceiptLlmOptions } from './receipt-llm.ts';
import { hasAutoApproveImageMarkerCampaign } from './ocr-campaign-config.ts';
import type { ChannelFirstReadConfig } from './ocr-jev-hints.ts';
import type { RequestBudget } from './request-budget.ts';
import { VISION_CALL_RESERVE_MS } from './request-budget.ts';
import { log } from './utils.ts';
import type { RoboflowLineProduct, RoboflowResult } from './types.ts';
import type { OcrCampaignConfig } from './ocr-campaign-config.ts';

export type LlmReceiptOcrOptions = {
  configuredChannels: ChannelFirstReadConfig[];
  channelMinConfidence: number;
  /** Campaign sticker/stamp texts to detect (from merchant OCR rules). */
  imageMarkerTexts?: string[];
  budget?: RequestBudget;
  merchantCampaigns?: OcrCampaignConfig[];
};

export function campaignMarkersSatisfied(
  raw: Record<string, unknown> | null | undefined,
  markerTexts: string[],
): boolean {
  if (!raw || !markerTexts.length) return false;
  return markerConfiguredTextsSatisfied(raw, markerTexts);
}

function buildImageMarkerPromptSection(markerTexts: string[]): string {
  if (!markerTexts.length) return '';
  const list = markerTexts.map((t) => `- ${t}`).join('\n');
  return `

## Campaign stickers / stamps (header area — REQUIRED scan)
Before line items, inspect the **top ~35%** of the receipt image for **stickers, rubber stamps, or boxed promos** (often red/blue, overlapping the header). These are NOT printed invoice lines.
Configured texts to detect (match if the stamp contains the text, e.g. "JRK HOMEPRO" counts as JRK):
${list}
Rules:
- If any configured text appears on a stamp/sticker, add \`image_markers\` with the **full visible stamp text** and confidence ≥ 0.75.
- Also copy stamp words into \`header_ocr\` (verbatim) so downstream rules can see them.
- Only use an empty \`image_markers\` array after you have checked the header area.`;
}

function markerConfiguredTextsSatisfied(
  raw: Record<string, unknown>,
  markerTexts: string[],
): boolean {
  if (!markerTexts.length) return true;
  const markers = Array.isArray(raw.image_markers) ? raw.image_markers : [];
  const blob = JSON.stringify(markers).toUpperCase();
  const header = String(raw.header_ocr ?? raw.sale_section_ocr ?? '').toUpperCase();
  return markerTexts.every((t) => {
    const needle = t.trim().toUpperCase();
    return needle.length > 0 && (blob.includes(needle) || header.includes(needle));
  });
}

function visionExtractIncomplete(raw: Record<string, unknown>): boolean {
  const hasReceiptNumber = Boolean(String(raw.receipt_number ?? '').trim());
  const lines = Array.isArray(raw.line_items) ? raw.line_items : [];
  const productLines = lines.filter((row) => {
    if (!row || typeof row !== 'object') return false;
    const item = row as Record<string, unknown>;
    return item.kind === 'product' && Number(item.amount ?? 0) > 0;
  });
  return !hasReceiptNumber || productLines.length === 0;
}

async function supplementReceiptFieldsIfMissing(
  supabase: SupabaseClient,
  imageUrl: string,
  raw: Record<string, unknown>,
  llmOptions?: CallReceiptLlmOptions,
): Promise<void> {
  if (!visionExtractIncomplete(raw)) return;

  const prompt = `# Receipt field recovery (missing data from prior pass)

Read the receipt image and return STRICT JSON only for fields that are visible:
{
  "receipt_number": "<string|null>",
  "receipt_datetime": "<ISO8601|null>",
  "store_name": "<string|null>",
  "branch_name": "<string|null>",
  "channel_class": "<string|null>",
  "grand_total": <number|null>,
  "header_ocr": "<header text, \\n separated>",
  "line_items": [
    { "index": 0, "name": "...", "amount": 100, "kind": "product" }
  ]
}

Rules:
- Transcribe product names verbatim from the receipt.
- Include every printed product line with positive amount.
- Do not omit receipt number or date if printed on the header.`;

  const llm = await callReceiptLlm(supabase, prompt, imageUrl, llmOptions);
  if (!llm.result) {
    log(`Receipt field supplement skipped: ${llm.error ?? 'no result'}`);
    return;
  }

  for (const key of [
    'receipt_number',
    'receipt_datetime',
    'store_name',
    'branch_name',
    'channel_class',
    'grand_total',
    'header_ocr',
  ] as const) {
    const existing = raw[key];
    const incoming = llm.result[key];
    if ((existing == null || existing === '') && incoming != null && incoming !== '') {
      raw[key] = incoming;
    }
  }

  const existingLines = Array.isArray(raw.line_items) ? raw.line_items : [];
  const incomingLines = Array.isArray(llm.result.line_items) ? llm.result.line_items : [];
  if (!existingLines.length && incomingLines.length) {
    raw.line_items = incomingLines;
  }
  log('Receipt field supplement merged missing header/lines');
}

async function supplementHeaderImageMarkers(
  supabase: SupabaseClient,
  imageUrl: string,
  raw: Record<string, unknown>,
  markerTexts: string[],
  llmOptions?: CallReceiptLlmOptions,
): Promise<void> {
  if (!markerTexts.length || markerConfiguredTextsSatisfied(raw, markerTexts)) return;

  const list = markerTexts.map((t) => `- ${t}`).join('\n');
  const prompt = `# Header stamp / sticker scan only

Inspect the **top 35%** of this receipt image for rubber stamps or promotional stickers (not printed line items).

Return STRICT JSON only:
{
  "image_markers": [{ "text": "<full visible stamp text>", "confidence": 0.0-1.0 }],
  "header_stamp_ocr": "<verbatim stamp text or empty string>"
}

Configured texts (match if stamp contains them):
${list}

If no stamp is visible after checking the header, return "image_markers": [] and "header_stamp_ocr": "".`;

  const llm = await callReceiptLlm(supabase, prompt, imageUrl, llmOptions);
  if (!llm.result) {
    log(`Header marker supplement skipped: ${llm.error ?? 'no result'}`);
    return;
  }

  const supplemental = Array.isArray(llm.result.image_markers) ? llm.result.image_markers : [];
  const existing = Array.isArray(raw.image_markers) ? [...raw.image_markers] : [];
  raw.image_markers = [...existing, ...supplemental];

  const headerStamp = typeof llm.result.header_stamp_ocr === 'string'
    ? llm.result.header_stamp_ocr.trim()
    : '';
  if (headerStamp) {
    const prior = typeof raw.header_ocr === 'string' ? raw.header_ocr.trim() : '';
    raw.header_ocr = prior ? `${headerStamp}\n${prior}` : headerStamp;
  }

  backfillImageMarkers(raw, markerTexts, [headerStamp]);
  log(`Header marker supplement: markers=${JSON.stringify(raw.image_markers)}`);
}

function buildConfiguredChannelsBlock(channels: ChannelFirstReadConfig[]): string {
  if (!channels.length) {
    return `1. id: (none configured) — use channel_class only`;
  }
  return channels.map((ch, index) => {
    const lines = [
      `${index + 1}. id: ${ch.id}`,
      `   code: ${ch.code}`,
      `   name: ${ch.name}`,
    ];
    if (ch.printed_names) {
      lines.push(`   printed on receipts as: ${ch.printed_names}`);
    }
    if (ch.reading_hints.length) {
      lines.push('   reading hints for this channel:');
      for (const hint of ch.reading_hints) {
        lines.push(`   - ${hint.key}: ${hint.value}`);
      }
    }
    return lines.join('\n');
  }).join('\n\n');
}

function buildReceiptOcrPrompt(
  configuredChannels: ChannelFirstReadConfig[],
  channelMinConfidence: number,
  imageMarkerTexts: string[] = [],
): string {
  const channelsBlock = buildConfiguredChannelsBlock(configuredChannels);
  const thresholdText = channelMinConfidence.toFixed(2);

  return `# RECEIPT OCR — extract structured data from the receipt image

You are an OCR assistant for a loyalty receipt upload pipeline.
Read the receipt image carefully. Return **STRICT JSON only** — no markdown fences.

## Sales channel (decide first)
Inspect the receipt header (brand, legal entity, branch label, logo text) and choose which configured sales channel issued this receipt.

### CONFIGURED SALES CHANNELS
${channelsBlock}

Instructions:
- Set \`channel_id\` to exactly one \`id\` from the list above, or null when you are not sure which channel applies.
- Set \`channel_confidence\` (0–1) for that channel choice.
- Set \`channel_evidence\` to the exact text copied from the receipt that identifies the channel (null if none).
- If \`channel_id\` is null OR \`channel_confidence\` is below ${thresholdText}, read every field using the general rules below only — do **not** apply any channel's reading hints.
- If you chose a channel with confidence ≥ ${thresholdText}, apply **only that channel's reading hints** (they override general rules when they conflict). Never apply another channel's hints.
- Keep \`channel_class\` for compatibility: the chosen channel's \`name\` when \`channel_id\` is set, otherwise the raw printed brand text (or your best label).

## Branch
Set \`branch_name\` to the branch words only. Do not include the label สาขา, parentheses, or the channel brand.

- Header prints the branch in parentheses beside the brand, e.g. \`(สาขารังสิต) BRAND\`. \`branch_name\` is the place inside the parentheses. \`channel_class\` is the brand.
- A line labeled \`สาขา:\` (or \`สาขา :\`). \`branch_name\` is the text after that label. Do not use เลขที่ or เลขที่ใบแจ้งหนี้ as the branch.

If no branch is printed, set \`branch_name\` to null.

## Line items
Read every printed money line. For each line classify \`kind\`:
- \`product\` — purchasable item (positive amount)
- \`sku_discount\` — discount on ONE product; set \`ref_index\` to that product index (negative amount)
- \`bill_discount\` — whole-bill discount (negative amount, no ref_index)

**Line-item discounts (critical):** Many stores (e.g. Global House) print a product line then a following line starting with \`DISCOUNT\` / \`ส่วนลด\` for the **same product name** with a **negative** amount. That is \`sku_discount\`, NOT a separate product. Set \`ref_index\` to the product line index. Copy the discount line name verbatim (including the word DISCOUNT).

Example:
\`{ "index": 2, "name": "จระเข้ กาว...", "amount": 2500, "kind": "product" }\`
\`{ "index": 3, "name": "DISCOUNT จระเข้ กาว...", "amount": -105, "kind": "sku_discount", "ref_index": 2 }\`

Skip non-money lines (headers, tax IDs, thank-you text) unless needed for context.

## Product line names — VERBATIM transcription (CRITICAL)

Copy each product line EXACTLY as printed on the receipt.
Do NOT translate, normalize, abbreviate, infer, or "correct" the name.

Rules for \`line_items[].name\`:
- Transcribe only characters visible on the receipt — same language, casing, spacing, symbols
- Keep any item codes, SKU prefixes, or store-specific identifiers that appear on the line
- Do NOT replace printed text with a brand name, catalog name, or English description
- Do NOT drop leading numbers, codes, or punctuation that are part of the printed line
- Promotion / discount description lines (e.g. buy-X-get-Y, member discount, order promotion) are NOT products — classify as \`sku_discount\` or \`bill_discount\`

## Header OCR (compact — do NOT repeat line items here)
Set \`header_ocr\` to verbatim text from the **top of the receipt only** (store branding, tax ID, address, receipt no., date/time, cashier, stamps). Use \\n between lines. **Do not** copy product lines or totals into \`header_ocr\`.

## Image quality
Set \`is_clear: false\` only if the image is too blurry/cropped to read key fields.

## Output JSON schema
{
  "is_clear": true,
  "clarity_reason": null,
  "channel_id": "<uuid from CONFIGURED SALES CHANNELS or null>",
  "channel_confidence": 0.95,
  "channel_evidence": "<verbatim header text or null>",
  "channel_class": "Channel display name or printed brand",
  "receipt_number": "<string|null>",
  "receipt_datetime": "<ISO8601|null>",
  "store_name": "<string|null>",
  "branch_name": "<string|null>",
  "header_ocr": "<header block only, \\n separated>",
  "line_items": [
    { "index": 0, "name": "...", "amount": 150, "kind": "product" },
    { "index": 1, "name": "DISCOUNT ...", "amount": -10, "kind": "sku_discount", "ref_index": 0 }
  ],
  "grand_total": 270,
  "image_markers": [{ "text": "JRK", "confidence": 0.9 }]
}

Rules:
- Do NOT invent product IDs — product matching happens in a later step.
- \`amount\` = printed amount for that line only.
- Discounts are negative; products are positive.
- Do NOT output \`sale_section_ocr\` — the server builds full receipt text from fields above.
- Return **one JSON object only**. No markdown fences. No text before \`{\` or after \`}\`.${buildImageMarkerPromptSection(imageMarkerTexts)}`;
}

function parseLineProducts(lineItems: unknown): RoboflowLineProduct[] {
  if (!Array.isArray(lineItems)) return [];
  const products: RoboflowLineProduct[] = [];
  for (const item of lineItems) {
    if (!item || typeof item !== 'object') continue;
    const row = item as Record<string, unknown>;
    if (row.kind !== 'product') continue;
    const name = String(row.name ?? '').trim();
    const amount = Number(row.amount);
    if (name && Number.isFinite(amount)) {
      products.push({ name, amount });
    }
  }
  return products.slice(0, 50);
}

function buildSaleSectionFallback(ocr: Record<string, unknown>): string {
  const parts: string[] = [];
  if (ocr.store_name) parts.push(String(ocr.store_name));
  if (ocr.branch_name) parts.push(String(ocr.branch_name));
  if (ocr.receipt_number) parts.push(String(ocr.receipt_number));
  if (ocr.receipt_datetime) parts.push(String(ocr.receipt_datetime));

  const lineItems = ocr.line_items;
  if (Array.isArray(lineItems)) {
    for (const item of lineItems) {
      if (!item || typeof item !== 'object') continue;
      const row = item as Record<string, unknown>;
      const name = String(row.name ?? '').trim();
      const amount = row.amount;
      if (name) parts.push(amount != null ? `${name}\n${amount}` : name);
    }
  }

  if (ocr.grand_total != null) {
    parts.push(`Net Total\n${ocr.grand_total}`);
  }
  return parts.join('\n').substring(0, 6000);
}

/** Full receipt text for downstream match/JEV — header from model + structured body (no duplicate line dump from LLM). */
export function composeSaleSectionOcr(ocr: Record<string, unknown>): string {
  const header = typeof ocr.header_ocr === 'string' ? ocr.header_ocr.trim() : '';
  const legacyFull = typeof ocr.sale_section_ocr === 'string' ? ocr.sale_section_ocr.trim() : '';
  const body = buildSaleSectionFallback(ocr);

  if (legacyFull.length > body.length + 80) {
    return legacyFull.substring(0, 6000);
  }

  if (header && body) {
    return `${header}\n${body}`.substring(0, 6000);
  }
  return (header || body).substring(0, 6000);
}

function normalizeChannelId(
  rawId: unknown,
  allowedIds: Set<string>,
): string | null {
  const id = typeof rawId === 'string' ? rawId.trim() : '';
  if (!id || !allowedIds.has(id)) return null;
  return id;
}

/** Map LLM receipt OCR JSON → internal extraction shape (RoboflowResult-compatible). */
export function llmOcrToExtraction(
  ocr: Record<string, unknown>,
  allowedChannelIds: Set<string>,
): RoboflowResult {
  const grandRaw = ocr.grand_total;
  const grandTotal = grandRaw != null && grandRaw !== '' ? Number(grandRaw) : null;

  return {
    is_clear: ocr.is_clear !== false,
    clarity_reason: ocr.is_clear === false
      ? String(ocr.clarity_reason ?? 'Image quality insufficient')
      : null,
    channel_class: typeof ocr.channel_class === 'string' ? ocr.channel_class.trim() || null : null,
    channel_confidence: typeof ocr.channel_confidence === 'number' ? ocr.channel_confidence : null,
    channel_id: normalizeChannelId(ocr.channel_id, allowedChannelIds),
    channel_evidence: typeof ocr.channel_evidence === 'string'
      ? ocr.channel_evidence.trim() || null
      : null,
    header_ocr: typeof ocr.header_ocr === 'string' ? ocr.header_ocr.trim() || null : null,
    branch_name: typeof ocr.branch_name === 'string' ? ocr.branch_name.trim() || null : null,
    receipt_datetime: typeof ocr.receipt_datetime === 'string' ? ocr.receipt_datetime.trim() || null : null,
    sale_section_ocr: composeSaleSectionOcr(ocr),
    roboflow_amount: Number.isFinite(grandTotal) ? grandTotal : null,
    line_products: parseLineProducts(ocr.line_items),
  };
}

/** Default production path — LLM reads receipt image → structured JSON. */
export async function callLlmReceiptOcr(
  supabase: SupabaseClient,
  imageUrl: string,
  fileId: string,
  options: LlmReceiptOcrOptions,
): Promise<{ result: RoboflowResult | null; raw: Record<string, unknown> | null; error: string | null }> {
  const allowedIds = new Set(options.configuredChannels.map((c) => c.id));
  const prompt = buildReceiptOcrPrompt(
    options.configuredChannels,
    options.channelMinConfidence,
    options.imageMarkerTexts ?? [],
  );
  const budget = options.budget;
  const campaigns = options.merchantCampaigns ?? [];
  const primaryLlmOpts: CallReceiptLlmOptions = {
    maxAttempts: budget ? 2 : undefined,
    deadlineMs: budget?.deadlineMs,
  };
  const llm = await callReceiptLlm(supabase, prompt, imageUrl, primaryLlmOpts);

  if (!llm.result) {
    return { result: null, raw: null, error: llm.error ?? 'LLM receipt OCR failed' };
  }

  const markerTexts = options.imageMarkerTexts ?? [];
  if (markerTexts.length) {
    backfillImageMarkers(llm.result, markerTexts);
  }

  const stampAutoApprovePath = hasAutoApproveImageMarkerCampaign(campaigns)
    && markerTexts.length > 0
    && markerConfiguredTextsSatisfied(llm.result, markerTexts);

  const supplementLlmOpts: CallReceiptLlmOptions = {
    maxAttempts: 1,
    deadlineMs: budget?.deadlineMs,
  };
  const canRunVisionSupplement = !budget || budget.canAfford(VISION_CALL_RESERVE_MS);

  if (stampAutoApprovePath) {
    log('Vision supplements skipped: auto-approve campaign marker already satisfied');
  } else if (markerTexts.length && canRunVisionSupplement) {
    await supplementHeaderImageMarkers(
      supabase,
      imageUrl,
      llm.result,
      markerTexts,
      supplementLlmOpts,
    );
  } else if (markerTexts.length && !canRunVisionSupplement) {
    log('Header marker supplement skipped: request time budget');
  }

  if (!stampAutoApprovePath && canRunVisionSupplement) {
    await supplementReceiptFieldsIfMissing(supabase, imageUrl, llm.result, supplementLlmOpts);
  } else if (!stampAutoApprovePath && !canRunVisionSupplement) {
    log('Field supplement skipped: request time budget');
  }

  llm.result.sale_section_ocr = composeSaleSectionOcr(llm.result);

  const extraction = llmOcrToExtraction(llm.result, allowedIds);
  log(
    `LLM OCR ${fileId}: clear=${extraction.is_clear}, channel=${extraction.channel_class ?? 'null'}, `
      + `channel_id=${extraction.channel_id ?? 'null'}, branch=${extraction.branch_name ?? 'null'}, `
      + `products=${extraction.line_products.length}, ocr=${extraction.sale_section_ocr.length}ch`,
  );

  return { result: extraction, raw: llm.result, error: null };
}
