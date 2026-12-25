/** Extract branch place name from full receipt OCR text (before store match / Jev). */

function compact(value: string): string {
  return value.trim().toLowerCase().replace(/[\s._\-()（）:：]/g, '');
}

function cleanBranchFragment(raw: string): string {
  let text = raw.trim().replace(/^[()（）\s]+|[()（）\s]+$/g, '');
  text = text.replace(/^สาขา\s*[:：]?\s*/u, '').trim();
  text = text.replace(/\s*เลขที่.*$/u, '').trim();
  text = text.replace(/\s*วันที่.*$/u, '').trim();
  return text.trim();
}

const BRANCH_PATTERNS: RegExp[] = [
  /(?:^|\n)\s*สาขา\s*[:：]?\s*([^\n]+)/u,
  /\(สาขา\s*([^)]+)\)/u,
  /(?:^|\n)\s*สาข\s*([^\n]+)/u,
];

/** First plausible branch line from sale_section_ocr (e.g. "สาขา สกลนคร"). */
export function extractBranchFromSaleSectionOcr(saleSectionOcr: string): string | null {
  const text = saleSectionOcr.trim();
  if (!text) return null;

  for (const pattern of BRANCH_PATTERNS) {
    const match = text.match(pattern);
    if (!match?.[1]) continue;
    const cleaned = cleanBranchFragment(match[1]);
    if ([...compact(cleaned)].length >= 2) return cleaned;
  }
  return null;
}

/**
 * Prefer a complete branch from OCR when vision branch_name is missing or truncated
 * (e.g. vision "สกล" + OCR "สาขา สกลนคร" → "สกลนคร").
 */
export function effectiveBranchForStoreMatch(
  visionBranch: string | null | undefined,
  saleSectionOcr: string | null | undefined,
): string | null {
  const vision = visionBranch?.trim() || '';
  const fromOcr = extractBranchFromSaleSectionOcr(saleSectionOcr ?? '');

  if (!fromOcr && !vision) return null;
  if (!fromOcr) return vision;
  if (!vision) return fromOcr;

  const v = compact(vision);
  const o = compact(fromOcr);
  if (v === o) return vision;
  if (o.includes(v) && o.length > v.length) return fromOcr;
  if (v.includes(o) && v.length >= o.length) return vision;
  if (v.length <= 4 && o.length > v.length) return fromOcr;

  return vision;
}
