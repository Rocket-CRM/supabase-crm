/** Pure channel alias + header verification helpers (no runtime imports). */

export type ChannelAliasSource = {
  id: string;
  attribute_name: string;
  attribute_code: string;
};

const HINT_FRAGMENT_SPLIT = /[,;|/:\.\(\)（）—\n]+/;
const BRAND_KEYWORDS_SEGMENT = /keywords[^:\n]*:\s*([\s\S]*?)(?:\.\s|\n|$)/i;

export function normalizeMatchText(value: string): string {
  return value
    .normalize('NFKC')
    .toLowerCase()
    .replace(/[^\p{L}\p{M}\p{N}]/gu, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

export function compactAlias(value: string): string {
  return normalizeMatchText(value).replace(/\s+/g, '');
}

export function splitHintFragments(raw: string | null | undefined): string[] {
  if (!raw?.trim()) return [];
  return raw
    .split(HINT_FRAGMENT_SPLIT)
    .map((part) => part.trim())
    .filter(Boolean);
}

/**
 * Only the brand keyword list names the channel. Branch examples in the same hint carry
 * legal-entity and branch text that other chains print too, so they never become aliases.
 */
export function channelAliasSourceText(storeHint: string | null | undefined): string {
  if (!storeHint?.trim()) return '';
  const segment = storeHint.match(BRAND_KEYWORDS_SEGMENT)?.[1]?.trim();
  return segment || storeHint;
}

function keepAliasFragment(fragment: string): boolean {
  const trimmed = fragment.trim();
  if (!trimmed) return false;
  const wordCount = trimmed.split(/\s+/).filter(Boolean).length;
  if (wordCount > 6) return false;
  if (compactAlias(trimmed).length < 2) return false;
  return true;
}

/** Representative alias strings for one channel, deduped by compact form. */
export function buildChannelAliases(
  channel: ChannelAliasSource,
  storeHint: string | null | undefined,
): string[] {
  const rawParts = [
    channel.attribute_name,
    channel.attribute_code,
    ...splitHintFragments(channelAliasSourceText(storeHint)),
  ];
  const byCompact = new Map<string, string>();
  for (const part of rawParts) {
    const trimmed = part.trim();
    if (!trimmed || !keepAliasFragment(trimmed)) continue;
    const key = compactAlias(trimmed);
    if (!byCompact.has(key)) byCompact.set(key, trimmed);
  }
  return [...byCompact.values()];
}

export function textHasAlias(text: string, alias: string): boolean {
  const normText = normalizeMatchText(text);
  const normAlias = normalizeMatchText(alias);
  if (!normText || !normAlias) return false;

  const compactText = compactAlias(text);
  const compactAliasValue = compactAlias(alias);

  if (compactAliasValue.length <= 3) {
    const escaped = compactAliasValue.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    const pattern = new RegExp(`(?:^|\\s)${escaped}(?:\\s|$)`, 'u');
    return pattern.test(normText);
  }

  if (normText.includes(normAlias)) return true;
  if (compactText.includes(compactAliasValue)) return true;
  return false;
}

/** Compact alias forms found in header texts for one channel's alias list. */
export function presentAliasCompacts(
  aliasStrings: string[],
  texts: string[],
): string[] {
  const found = new Set<string>();
  for (const alias of aliasStrings) {
    for (const text of texts) {
      if (textHasAlias(text, alias)) {
        found.add(compactAlias(alias));
        break;
      }
    }
  }
  return [...found];
}

export function buildAliasesByChannel(
  channels: ChannelAliasSource[],
  storeHintByChannelId: Map<string, string | null>,
): Map<string, string[]> {
  const out = new Map<string, string[]>();
  for (const channel of channels) {
    out.set(
      channel.id,
      buildChannelAliases(channel, storeHintByChannelId.get(channel.id) ?? null),
    );
  }
  return out;
}

/**
 * Channel C is verified when its aliases match the header and every other channel's
 * matched aliases are also aliases of C (shared generic tokens must be covered by C).
 */
export function verifyChannel(
  channel: ChannelAliasSource,
  allChannels: ChannelAliasSource[],
  aliasesByChannel: Map<string, string[]>,
  texts: Array<string | null | undefined>,
): boolean {
  const textList = texts.map((t) => t?.trim()).filter((t): t is string => Boolean(t));
  if (!textList.length) return false;

  const cAliases = aliasesByChannel.get(channel.id) ?? [];
  const presentC = presentAliasCompacts(cAliases, textList);
  if (!presentC.length) return false;

  const cCompactSet = new Set(cAliases.map((a) => compactAlias(a)));

  for (const other of allChannels) {
    if (other.id === channel.id) continue;
    const dAliases = aliasesByChannel.get(other.id) ?? [];
    const presentD = presentAliasCompacts(dAliases, textList);
    for (const compactD of presentD) {
      if (!cCompactSet.has(compactD)) return false;
    }
  }
  return true;
}

/** Printed receipt text only — channel_class is the model's own label, not evidence. */
export function headerEvidenceTexts(fields: {
  channel_evidence?: string | null;
  header_ocr?: string | null;
  branch_name?: string | null;
}): string[] {
  return [
    fields.channel_evidence,
    fields.header_ocr,
    fields.branch_name,
  ].map((t) => t?.trim()).filter((t): t is string => Boolean(t));
}
