import { log } from './utils.ts';
import type { RoboflowLineProduct, RoboflowResult } from './types.ts';

const DEFAULT_WORKFLOW_URL =
  'https://serverless.roboflow.com/rocket-crm/workflows/detect-and-classify-new-use-this-2';

function extractStringArray(field: unknown): string {
  if (Array.isArray(field)) {
    return field
      .map((i) => (typeof i === 'string' ? i : (i as { text?: string })?.text || ''))
      .filter(Boolean)
      .join('\n');
  }
  if (typeof field === 'string') return field;
  if (field && typeof field === 'object' && 'text' in field) {
    return String((field as { text: string }).text);
  }
  return '';
}

function parseClarityCheck(output: { output?: string } | null | undefined): {
  is_clear: boolean;
  clarity_reason: string | null;
} {
  try {
    if (!output?.output) return { is_clear: true, clarity_reason: null };
    let s = output.output;
    const m = s.match(/```json\n?([\s\S]*?)\n?```/) || s.match(/```\n?([\s\S]*?)\n?```/);
    if (m) s = m[1];
    const si = s.indexOf('{');
    const ei = s.lastIndexOf('}');
    if (si !== -1 && ei !== -1) s = s.substring(si, ei + 1);
    const p = JSON.parse(s.trim());
    return {
      is_clear: p.is_clear === true,
      clarity_reason: p.is_clear ? null : (p.reason || 'Image quality insufficient'),
    };
  } catch {
    return { is_clear: true, clarity_reason: null };
  }
}

function parseClassification(output: Record<string, unknown>): {
  channel_class: string | null;
  channel_confidence: number | null;
} {
  let channelClass: string | null = null;
  let channelConfidence: number | null = null;

  const cls = output.receipt_classification;
  if (Array.isArray(cls)) {
    for (const item of cls) {
      const row = item as { predictions?: { top?: string; confidence?: number } };
      const pred = row?.predictions;
      if (pred?.top && (channelConfidence === null || (pred.confidence ?? 0) > channelConfidence)) {
        channelClass = pred.top;
        channelConfidence = pred.confidence ?? null;
      }
    }
  }

  if (!channelClass && typeof output.earning_channel_class === 'string') {
    channelClass = output.earning_channel_class;
  }
  if (!channelClass && typeof output.channel_class === 'string') {
    channelClass = output.channel_class;
  }

  return { channel_class: channelClass, channel_confidence: channelConfidence };
}

function parseLineProducts(output: Record<string, unknown>): RoboflowLineProduct[] {
  const raw = output.line_products ?? output.sale_line_products ?? output.product_lines;
  if (!Array.isArray(raw)) return [];

  const products: RoboflowLineProduct[] = [];
  for (const item of raw) {
    if (!item || typeof item !== 'object') continue;
    const row = item as Record<string, unknown>;
    const name = String(row.name ?? row.product_name ?? row.line_name ?? '').trim();
    const amountRaw = row.amount ?? row.line_total ?? row.price;
    const amount = amountRaw != null ? Number(amountRaw) : NaN;
    if (name && Number.isFinite(amount)) {
      products.push({ name, amount });
    }
  }
  return products.slice(0, 50);
}

export async function callRoboflow(imageUrl: string, fileId: string): Promise<{
  result: RoboflowResult | null;
  error: string | null;
}> {
  const apiKey = Deno.env.get('ROBOFLOW_API_KEY');
  const workflowUrl = Deno.env.get('ROBOFLOW_WORKFLOW_URL') || DEFAULT_WORKFLOW_URL;
  if (!apiKey) {
    return { result: null, error: 'ROBOFLOW_API_KEY not configured' };
  }

  try {
    const response = await fetch(`${workflowUrl}?api_key=${apiKey}`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        inputs: {
          image: { type: 'url', value: imageUrl },
        },
      }),
    });

    const rawText = await response.text();
    if (!response.ok) {
      return { result: null, error: `Roboflow HTTP ${response.status}: ${rawText.substring(0, 300)}` };
    }

    const parsed = rawText ? JSON.parse(rawText) : null;
    const output = (Array.isArray(parsed) ? parsed[0] : parsed?.outputs?.[0]) as Record<string, unknown> | undefined;
    if (!output) {
      return { result: null, error: 'Roboflow returned empty output' };
    }

    const { is_clear, clarity_reason } = parseClarityCheck(
      output.anthropic_claude as { output?: string } | undefined,
    );
    const saleSectionOcr = extractStringArray(output.sale_section_ocr || output.sale_amount_ocr).substring(0, 6000);
    const amountRaw = Array.isArray(output.net_amount_after_discount)
      ? String(output.net_amount_after_discount[0] ?? '')
      : (output.net_amount_after_discount ?? null);
    const roboflowAmount = amountRaw ? parseFloat(String(amountRaw).replace(/,/g, '')) : null;
    const { channel_class, channel_confidence } = parseClassification(output);
    const line_products = parseLineProducts(output);

    log(
      `Roboflow ${fileId}: clear=${is_clear}, channel=${channel_class ?? 'null'}, `
        + `lines=${line_products.length}, sale_ocr=${saleSectionOcr.length}ch`,
    );

    return {
      result: {
        is_clear,
        clarity_reason,
        sale_section_ocr: saleSectionOcr,
        roboflow_amount: Number.isFinite(roboflowAmount) ? roboflowAmount : null,
        channel_class,
        channel_confidence,
        channel_id: null,
        channel_evidence: null,
        header_ocr: null,
        branch_name: null,
        receipt_datetime: null,
        line_products,
      },
      error: null,
    };
  } catch (e) {
    return { result: null, error: String(e) };
  }
}
