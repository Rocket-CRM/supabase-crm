import type { OcrCampaignConfig } from './ocr-campaign-config.ts';
import { collectImageMarkerTexts } from './ocr-campaign-config.ts';
import { log } from './utils.ts';

export type ImageMarkerEntry = {
  text: string;
  confidence: number;
  source?: string;
};

function normHaystack(parts: Array<string | null | undefined>): string {
  return parts
    .filter((p): p is string => typeof p === 'string' && p.trim().length > 0)
    .join('\n')
    .toUpperCase();
}

function readMarkers(raw: Record<string, unknown>): ImageMarkerEntry[] {
  if (!Array.isArray(raw.image_markers)) return [];
  const out: ImageMarkerEntry[] = [];
  for (const row of raw.image_markers) {
    if (!row || typeof row !== 'object') continue;
    const text = String((row as Record<string, unknown>).text ?? '').trim();
    if (!text) continue;
    const confRaw = (row as Record<string, unknown>).confidence;
    const confidence = typeof confRaw === 'number' && Number.isFinite(confRaw) ? confRaw : 0.5;
    const source = (row as Record<string, unknown>).source;
    out.push({
      text,
      confidence,
      source: typeof source === 'string' ? source : undefined,
    });
  }
  return out;
}

function markerAlreadyCovers(markers: ImageMarkerEntry[], primary: string): boolean {
  const needle = primary.trim().toLowerCase();
  if (!needle) return false;
  return markers.some((m) => m.text.toLowerCase().includes(needle));
}

/** Longest non-empty sale OCR wins; fills gaps when vision JSON omitted header stamps. */
export function mergedSaleSectionOcr(
  ...parts: Array<string | null | undefined>
): string {
  let best = '';
  for (const part of parts) {
    const s = typeof part === 'string' ? part.trim() : '';
    if (s.length > best.length) best = s;
  }
  return best;
}

/**
 * When the model skips image_markers, infer from configured sticker texts + merged receipt text.
 */
export function backfillImageMarkers(
  raw: Record<string, unknown>,
  markerTexts: string[],
  extraHaystackParts: Array<string | null | undefined> = [],
): ImageMarkerEntry[] {
  const markers = readMarkers(raw);
  const haystack = normHaystack([
    typeof raw.sale_section_ocr === 'string' ? raw.sale_section_ocr : '',
    ...extraHaystackParts,
  ]);

  for (const configured of markerTexts) {
    const primary = configured.trim();
    if (!primary) continue;
    if (markerAlreadyCovers(markers, primary)) continue;
    if (!haystack.includes(primary.toUpperCase())) continue;
    markers.push({ text: primary, confidence: 0.82, source: 'text_backfill' });
    log(`Image marker backfill: "${primary}" from merged sale OCR text`);
  }

  raw.image_markers = markers.map(({ text, confidence, source }) => ({
    text,
    confidence,
    ...(source ? { source } : {}),
  }));
  return markers;
}

export function buildVisionContextForCampaigns(
  llmRaw: Record<string, unknown> | null,
  args: {
    saleSectionOcr?: string | null;
    branchName?: string | null;
    channelClass?: string | null;
    markerTexts?: string[];
    campaigns?: OcrCampaignConfig[];
  },
): Record<string, unknown> | null {
  const markerTexts = args.markerTexts?.length
    ? args.markerTexts
    : collectImageMarkerTexts(args.campaigns ?? []);

  const base = llmRaw ? { ...llmRaw } : {};
  const mergedSale = mergedSaleSectionOcr(
    typeof base.sale_section_ocr === 'string' ? base.sale_section_ocr : '',
    args.saleSectionOcr,
  );
  if (mergedSale) base.sale_section_ocr = mergedSale;

  if (markerTexts.length) {
    backfillImageMarkers(base, markerTexts, [
      args.saleSectionOcr,
      args.branchName,
      args.channelClass,
    ]);
  }

  return Object.keys(base).length ? base : null;
}

export function primaryMarkerTriggerHit(
  campaign: OcrCampaignConfig,
  visionRaw: Record<string, unknown> | null,
  extraHaystackParts: Array<string | null | undefined> = [],
): boolean {
  const primary = campaign.trigger?.match?.primary_text?.trim();
  if (!primary) return false;

  const markers = readMarkers(visionRaw ?? {});
  const primaryNorm = primary.toLowerCase();
  if (markers.some((m) => m.text.toLowerCase().includes(primaryNorm))) return true;

  const haystack = normHaystack([
    typeof visionRaw?.sale_section_ocr === 'string' ? visionRaw.sale_section_ocr : '',
    ...extraHaystackParts,
  ]);
  return haystack.includes(primary.toUpperCase());
}
