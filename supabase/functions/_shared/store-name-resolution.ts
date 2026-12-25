/** Store name resolution from LLM store identification → store_master row.
 * Identity key is store_code (not external_ref). external_ref is metadata only.
 */

export const STORE_SELECT_WITH_HINTS =
  'id, store_code, store_name, external_ref, mongo_id, benchmark_receipts, hint_receipt_storename, substore_hints, active_status';

export interface ResolvedStore {
  id: string;
  storeCode: string | null;
  storeName: string | null;
  externalRef: string | null;
  mongoId: string | null;
  benchmarkReceipts: string[];
}

/** Sibling candidate for stage-2 substore disambiguation. */
export interface SubstoreSibling {
  store: ResolvedStore;
  substoreHints: string;
  storeName: string | null;
  storeCode: string;
  receiptHintPrimary: string;
  receiptHintAliases: string[];
}

export type StoreIdentificationResolveResult =
  | { kind: 'resolved'; store: ResolvedStore; matchConfidence: number | null }
  | { kind: 'needs_substore'; siblings: SubstoreSibling[] }
  | { kind: 'unresolved' };

/** Minimum token-sort ratio for sibling brand grouping on store_name. */
const FUZZY_SIBLING_MIN = 0.92;

/** Match confidence when only the company name is printed and it points to one possible store. */
const COMPANY_ONLY_MATCH_CONFIDENCE = 0.5;

type LogFn = (msg: string) => void;

const storeListCache = new Map<string, any[]>();

/** Minimum token-sort ratio for a fuzzy hint match. */
const FUZZY_HINT_MIN = 0.88;
/** Minimum ratio when the shorter key is embedded in the longer (blocks FUKU→KOFUKU). */
const SAFE_SUBSTRING_RATIO = 0.86;
/**
 * Short keys only: letter-bag equality after sort is not enough (blocks CoCo→CC-OO).
 * Longer names still use token-sort fuzzy for OCR noise.
 */
const SHORT_ANAGRAM_MAX_LEN = 6;
/** Exact normalized hint key match. */
const SCORE_EXACT = 100_000;
/** Winning score must beat runner-up by at least this margin. */
const MIN_WIN_MARGIN = 5_000;

function stripThaiToneMarks(s: string): string {
  return s.normalize('NFC').replace(/[\u0e31-\u0e3a\u0e47-\u0e4e]/g, '');
}

/** Space/punctuation/tone-insensitive key for matching printed vs directory names. */
export function normStoreNameKey(s: string): string {
  return stripThaiToneMarks(s).toLowerCase().replace(/[^a-z0-9\u0e00-\u0e7f]+/g, '');
}

/** Token-sort ratio (0–1) for fuzzy brand matching. */
export function tokenSortRatio(a: string, b: string): number {
  const sa = normStoreNameKey(a).split('').sort().join('');
  const sb = normStoreNameKey(b).split('').sort().join('');
  if (!sa || !sb) return 0;
  if (sa === sb) return 1;
  const dist = levenshtein(sa, sb);
  return 1 - dist / Math.max(sa.length, sb.length);
}

function levenshtein(a: string, b: string): number {
  const m = a.length;
  const n = b.length;
  if (m === 0) return n;
  if (n === 0) return m;
  let prev = Array.from({ length: n + 1 }, (_, i) => i);
  for (let i = 1; i <= m; i++) {
    const curr = [i];
    for (let j = 1; j <= n; j++) {
      const cost = a[i - 1] === b[j - 1] ? 0 : 1;
      curr[j] = Math.min(prev[j] + 1, curr[j - 1] + 1, prev[j - 1] + cost);
    }
    prev = curr;
  }
  return prev[n];
}

/** Block weak substring hits (e.g. fuku inside kofuku). */
export function isUnsafeSubstringMatch(shorter: string, longer: string): boolean {
  if (!shorter || !longer || shorter === longer) return false;
  const s = shorter.length <= longer.length ? shorter : longer;
  const l = shorter.length <= longer.length ? longer : shorter;
  if (s.length < 3 || !l.includes(s)) return false;
  return s.length / l.length < SAFE_SUBSTRING_RATIO;
}

/**
 * True when two short keys are pure anagrams (same letters, different order).
 * Blocks CoCo (coco) ↔ CC-OO (ccoo) from scoring as a fuzzy match via character-sort ratio.
 * Accepts raw display names or already-normalized keys.
 */
export function isShortAnagramCollision(a: string, b: string): boolean {
  const k1 = normStoreNameKey(a) || a;
  const k2 = normStoreNameKey(b) || b;
  if (!k1 || !k2 || k1 === k2) return false;
  if (Math.max(k1.length, k2.length) > SHORT_ANAGRAM_MAX_LEN) return false;
  if (Math.min(k1.length, k2.length) < 3) return false;
  const sorted1 = k1.split('').sort().join('');
  const sorted2 = k2.split('').sort().join('');
  return sorted1 === sorted2;
}

export function fmtResolvedStore(s: any): ResolvedStore {
  const bench = Array.isArray(s.benchmark_receipts)
    ? s.benchmark_receipts.filter((u: any) => typeof u === 'string' && u.startsWith('http'))
    : [];
  return {
    id: s.id,
    storeCode: s.store_code,
    storeName: s.store_name,
    externalRef: s.external_ref,
    mongoId: s.mongo_id ?? null,
    benchmarkReceipts: bench,
  };
}

export function isMallLocationName(name: string): boolean {
  const key = normStoreNameKey(name);
  if (!key || key.length < 3) return false;
  const mallKeys = [
    'futurepark', 'futureparkrangsit', 'futurerangsi', 'futurerangsit',
    'zpell', 'spell',
    'ฟิวเจอร์พาร์ค', 'ฟิวเจอร์พาร์ครังสิต', 'สาขาฟิวเจอร์พาร์ค',
  ];
  for (const mk of mallKeys) {
    const nk = normStoreNameKey(mk);
    if (key === nk || (nk.length >= 4 && (key.includes(nk) || nk.includes(key)))) return true;
  }
  if (/future/.test(key) && /(park|rangsit|rangsi)/.test(key)) return true;
  if (/ฟิวเจอร์/.test(key) && /(พาร์ค|พาร์)/.test(key)) return true;
  return false;
}

function identificationLocationSet(storeId: any): Set<string> {
  const locationSet = new Set<string>(
    (Array.isArray(storeId?.location_lines) ? storeId.location_lines : [])
      .filter((x: unknown) => typeof x === 'string')
      .map((x: string) => x.trim())
      .filter(Boolean),
  );
  if (typeof storeId?.branch_name === 'string' && storeId.branch_name.trim()) {
    locationSet.add(storeId.branch_name.trim());
  }
  return locationSet;
}

function filterIdentificationCandidates(raw: string[], storeId: any): string[] {
  const locationSet = identificationLocationSet(storeId);
  return raw.filter((n) => !isMallLocationName(n) && !locationSet.has(n));
}

/** brand_candidate → store_name → store_name_candidates (no header/legal/branch). */
function collectHintShortlistInputs(storeId: any): string[] {
  const raw: string[] = [];
  const add = (v: unknown) => {
    if (typeof v !== 'string') return;
    const t = v.trim();
    if (!t || raw.includes(t)) return;
    raw.push(t);
  };
  add(storeId?.brand_candidate);
  add(storeId?.store_name);
  if (Array.isArray(storeId?.store_name_candidates)) {
    for (const c of storeId.store_name_candidates) add(c);
  }
  const locationSet = identificationLocationSet(storeId);
  return raw.filter((n) => {
    if (locationSet.has(n)) return false;
    const stripped = stripForContainedMatch(n);
    const key = normStoreNameKey(stripped || n);
    if (key.length < 2) return false;
    if (isMallLocationName(n) && (!stripped || isMallLocationName(stripped))) return false;
    return true;
  });
}

/** Mall / floor / unit tokens stripped before contained hint matching. */
function isLocationOrMallToken(part: string): boolean {
  if (isMallLocationName(part)) return true;
  const k = normStoreNameKey(part);
  if (!k || k.length < 2) return true;
  if (/^(plz|zpl|zpell|spell|shp|als|g)/.test(k) && /\d/.test(k)) return true;
  if (/^pl\d/.test(k)) return true;
  return false;
}

function stripForContainedMatch(name: string): string {
  const parts = name.trim().split(/[\s/\\\-–—|]+/).filter(Boolean);
  const kept = parts.filter((p) => !isLocationOrMallToken(p));
  let s = kept.join(' ').trim();
  s = s.replace(/^\d+[\s.]*/, '');
  s = s.replace(/^shop\s+/i, '');
  return s.trim();
}

function isContainedHintKeyMatch(readKey: string, hintKey: string): boolean {
  if (!readKey || !hintKey || readKey === hintKey) return false;
  if (isShortAnagramCollision(readKey, hintKey)) return false;
  const shorter = readKey.length <= hintKey.length ? readKey : hintKey;
  const longer = readKey.length <= hintKey.length ? hintKey : readKey;
  if (shorter.length < 3) return false;
  if (!longer.includes(shorter)) return false;
  if (isUnsafeSubstringMatch(shorter, longer)) return false;
  return true;
}

function storesWithExactHintMatch(all: any[], input: string): any[] {
  const readKey = normStoreNameKey(input);
  if (readKey.length < 2) return [];
  const hits: any[] = [];
  const seenCode = new Set<string>();
  for (const s of all) {
    const code = storeCodeKey(s);
    if (!code || seenCode.has(code)) continue;
    if (hintNameKeys(s).includes(readKey)) {
      seenCode.add(code);
      hits.push(s);
    }
  }
  return hits;
}

function storesWithContainedHintMatch(all: any[], input: string): any[] {
  const stripped = stripForContainedMatch(input);
  const readKeys = [...new Set(
    [normStoreNameKey(input), normStoreNameKey(stripped)].filter((k) => k.length >= 2),
  )];
  const hits: any[] = [];
  const seenCode = new Set<string>();
  for (const s of all) {
    const code = storeCodeKey(s);
    if (!code || seenCode.has(code)) continue;
    const hints = hintNameKeys(s);
    let matched = false;
    for (const hk of hints) {
      for (const rk of readKeys) {
        if (rk === hk) {
          matched = true;
          break;
        }
        if (isContainedHintKeyMatch(rk, hk)) {
          matched = true;
          break;
        }
      }
      if (matched) break;
    }
    if (matched) {
      seenCode.add(code);
      hits.push(s);
    }
  }
  return hits;
}

/** Call 1's confidence in reading the printed brand name (0 when no brand is printed). */
export function brandNameConfidence(storeId: any): number | null {
  const conf = storeId?._confidence?.store_name;
  return typeof conf === 'number' ? conf : null;
}

/**
 * How sure we are of the resolved store.
 * Brand printed → how well it was read. Only a company name printed → that score is 0
 * because there was no brand to read, so judge by how many stores it could be instead.
 */
function storeMatchConfidence(
  storeId: any,
  matchedBy: 'brand' | 'legal_entity',
  store: any,
  all: any[],
): number | null {
  const brandPrinted = !!(storeId?.brand_candidate?.trim?.() || storeId?.store_name?.trim?.());
  if (matchedBy === 'brand' || brandPrinted) return brandNameConfidence(storeId);
  return findBrandSiblings(store, all).length === 1 ? COMPANY_ONLY_MATCH_CONFIDENCE : 0;
}

function hintReceiptDisplayFields(s: any): { primary: string; aliases: string[] } {
  const h = s?.hint_receipt_storename;
  if (!h || typeof h !== 'object') return { primary: '', aliases: [] };
  const status = h.official_match?.status;
  if (status !== 'confirmed' && status !== 'plausible') return { primary: '', aliases: [] };
  const primary = typeof h.primary_name === 'string' ? h.primary_name.trim() : '';
  const aliases = (Array.isArray(h.aliases) ? h.aliases : [])
    .filter((a: unknown) => typeof a === 'string' && a.trim())
    .map((a: string) => a.trim());
  return { primary, aliases };
}

function tryHintShortlist(
  storeId: any,
  all: any[],
  log: LogFn,
): StoreIdentificationResolveResult | null {
  const inputs = collectHintShortlistInputs(storeId);
  if (inputs.length === 0) return null;

  let shortlist: any[] | null = null;
  let mode: 'exact' | 'contained' | null = null;

  for (const input of inputs) {
    const hits = storesWithExactHintMatch(all, input);
    if (hits.length > 0) {
      shortlist = hits;
      mode = 'exact';
      log(`resolveStore hint shortlist (${mode}): "${input}" → ${hits.length} store(s)`);
      break;
    }
  }

  if (!shortlist) {
    for (const input of inputs) {
      const hits = storesWithContainedHintMatch(all, input);
      if (hits.length > 0) {
        shortlist = hits;
        mode = 'contained';
        log(`resolveStore hint shortlist (${mode}): "${input}" → ${hits.length} store(s)`);
        break;
      }
    }
  }

  if (!shortlist || shortlist.length === 0) return null;

  const eligible = shortlist.filter((s) => storeCodeKey(s));
  if (eligible.length === 0) return null;

  if (eligible.length === 1) {
    const anchor = eligible[0];
    const substoreSiblings = storesNeedingSubstoreDisambiguation(anchor, all);
    if (substoreSiblings) {
      log(
        `resolveStore hint shortlist: needs_substore brand="${directoryBrandRaw(anchor.store_name)}" ` +
          `siblings=${substoreSiblings.length}`,
      );
      return { kind: 'needs_substore', siblings: substoreSiblings };
    }
    log(`resolveStore hint shortlist: resolved → ${anchor.store_name}`);
    return { kind: 'resolved', store: fmtResolvedStore(anchor), matchConfidence: brandNameConfidence(storeId) };
  }

  const siblings = toSubstoreSiblings(eligible);
  log(
    `resolveStore hint shortlist: needs_substore candidates=${siblings.map((x) => x.storeCode).join(',')}`,
  );
  return { kind: 'needs_substore', siblings };
}

export function collectBrandNameCandidates(storeId: any): string[] {
  if (!storeId) return [];
  const raw: string[] = [];
  const add = (v: unknown) => {
    if (typeof v !== 'string') return;
    const t = v.trim();
    if (!t || raw.includes(t)) return;
    raw.push(t);
  };
  add(storeId.brand_candidate);
  add(storeId.store_name);
  if (Array.isArray(storeId.header_lines)) {
    for (const line of storeId.header_lines) add(line);
  }
  if (Array.isArray(storeId.store_name_candidates)) {
    for (const c of storeId.store_name_candidates) add(c);
  }
  return filterIdentificationCandidates(raw, storeId);
}

export function collectLegalEntityCandidates(storeId: any): string[] {
  if (!storeId) return [];
  const raw: string[] = [];
  const add = (v: unknown) => {
    if (typeof v !== 'string') return;
    const t = v.trim();
    if (!t || raw.includes(t)) return;
    raw.push(t);
  };
  if (Array.isArray(storeId.legal_entity_lines)) {
    for (const line of storeId.legal_entity_lines) add(line);
  }
  return filterIdentificationCandidates(raw, storeId);
}

async function getAllStores(sb: any, mid: string): Promise<any[]> {
  const cached = storeListCache.get(mid);
  if (cached) return cached;
  const rows: any[] = [];
  let complete = false;
  for (let from = 0; ; from += 1000) {
    let page: any[] | null = null;
    for (let attempt = 0; attempt < 2 && !page; attempt++) {
      const { data, error } = await sb
        .from('store_master')
        .select(STORE_SELECT_WITH_HINTS)
        .eq('merchant_id', mid)
        .order('id')
        .range(from, from + 999);
      if (!error && data) page = data;
    }
    if (!page) break;
    rows.push(...page);
    if (page.length < 1000) {
      complete = true;
      break;
    }
  }
  const activeOnly = rows.filter((r) => r.active_status !== false);
  if (complete) storeListCache.set(mid, activeOnly);
  return activeOnly;
}

function hintNameKeys(s: any): string[] {
  const h = s?.hint_receipt_storename;
  if (!h || typeof h !== 'object') return [];
  const status = h.official_match?.status;
  if (status !== 'confirmed' && status !== 'plausible') return [];
  const names = [h.primary_name, ...(Array.isArray(h.aliases) ? h.aliases : [])];
  const keys: string[] = [];
  for (const n of names) {
    if (typeof n !== 'string' || !n.trim()) continue;
    const k = normStoreNameKey(n);
    if (k.length >= 2 && !keys.includes(k)) keys.push(k);
  }
  return keys;
}

/** Non-empty store_code — the only identity used for matching eligibility. */
function storeCodeKey(s: any): string | null {
  const code = s?.store_code;
  return typeof code === 'string' && code.trim() ? code.trim() : null;
}

/** Brand part of directory store_name — text before ` / ` or ` - `. */
export function directoryBrandRaw(storeName: string | null | undefined): string {
  if (!storeName?.trim()) return '';
  const name = storeName.trim();
  const slashSpaced = name.indexOf(' / ');
  if (slashSpaced >= 0) return name.slice(0, slashSpaced).trim();
  const slashTight = name.indexOf('/');
  if (slashTight >= 0) return name.slice(0, slashTight).trim();
  const dash = name.indexOf(' - ');
  if (dash >= 0) return name.slice(0, dash).trim();
  return name;
}

function directoryBrandKey(storeName: string): string {
  return normStoreNameKey(directoryBrandRaw(storeName));
}

function substoreHintsText(s: any): string | null {
  const raw = s?.substore_hints;
  if (typeof raw !== 'string') return null;
  const t = raw.trim();
  return t.length > 0 ? t : null;
}

/** True when two directory brand strings are the same brand family. */
export function brandsAreSiblings(a: string, b: string): boolean {
  const ka = normStoreNameKey(a);
  const kb = normStoreNameKey(b);
  if (!ka || !kb || ka.length < 2 || kb.length < 2) return false;
  if (ka === kb) return true;
  if (isUnsafeSubstringMatch(ka, kb)) return false;
  if (isShortAnagramCollision(ka, kb)) return false;
  return tokenSortRatio(a, b) >= FUZZY_SIBLING_MIN;
}

/** All store_master rows in the same brand family as the anchor (fuzzy on store_name brand). */
export function findBrandSiblings(anchorStore: any, allStores: any[]): any[] {
  const anchorBrand = directoryBrandRaw(anchorStore?.store_name);
  if (!anchorBrand) return [];
  const out: any[] = [];
  const seen = new Set<string>();
  for (const s of allStores) {
    const code = storeCodeKey(s);
    if (!code || seen.has(code)) continue;
    const brand = directoryBrandRaw(s.store_name);
    if (!brand || !brandsAreSiblings(anchorBrand, brand)) continue;
    seen.add(code);
    out.push(s);
  }
  return out;
}

export function toSubstoreSiblings(rows: any[]): SubstoreSibling[] {
  const out: SubstoreSibling[] = [];
  for (const s of rows) {
    const code = storeCodeKey(s);
    if (!code) continue;
    const hints = substoreHintsText(s);
    const receiptHints = hintReceiptDisplayFields(s);
    out.push({
      store: fmtResolvedStore(s),
      substoreHints: hints ?? '',
      storeName: typeof s.store_name === 'string' ? s.store_name : null,
      storeCode: code,
      receiptHintPrimary: receiptHints.primary,
      receiptHintAliases: receiptHints.aliases,
    });
  }
  return out;
}

/** Family needs stage-2 when 2+ siblings and at least one has substore_hints. */
export function storesNeedingSubstoreDisambiguation(anchorStore: any, allStores: any[]): SubstoreSibling[] | null {
  const siblings = findBrandSiblings(anchorStore, allStores);
  if (siblings.length < 2) return null;
  if (!siblings.some((s) => substoreHintsText(s))) return null;
  return toSubstoreSiblings(siblings);
}

/** Format sibling block injected into the substore disambiguation prompt. */
export function formatSubstoreCandidatesBlock(siblings: SubstoreSibling[]): string {
  return siblings
    .map((s, i) => {
      const hint = s.substoreHints.trim() || '(no substore_hints on this row)';
      const aliasLine = s.receiptHintAliases.length > 0
        ? `  receipt_hint_aliases: ${s.receiptHintAliases.join(', ')}`
        : '  receipt_hint_aliases: (none)';
      return [
        `Candidate ${i + 1}:`,
        `  store_code: ${s.storeCode}`,
        `  store_name: ${s.storeName ?? ''}`,
        `  receipt_hint_primary: ${s.receiptHintPrimary || '(none)'}`,
        aliasLine,
        `  substore_hints: ${hint}`,
      ].join('\n');
    })
    .join('\n\n');
}

/** Map LLM chosen_store_code (or legacy chosen_external_ref) to a sibling store. */
export function pickSiblingByStoreCode(
  siblings: SubstoreSibling[],
  chosen: string | null | undefined,
): ResolvedStore | null {
  if (!chosen || typeof chosen !== 'string') return null;
  const key = chosen.trim();
  if (!key) return null;
  const hit = siblings.find((s) =>
    s.storeCode === key ||
    s.store.storeCode === key ||
    (s.store.externalRef != null && s.store.externalRef === key),
  );
  return hit?.store ?? null;
}

/** @deprecated Use pickSiblingByStoreCode */
export const pickSiblingByExternalRef = pickSiblingByStoreCode;

/** Fuzzy score for one query against one store row (hints preferred over directory). */
export function scoreStoreMatchFuzzy(s: any, queryKey: string, queryClean: string): number {
  const hints = hintNameKeys(s);
  let best = 0;

  for (const hk of hints) {
    if (hk === queryKey) return SCORE_EXACT;
    if (isUnsafeSubstringMatch(queryKey, hk)) continue;
    if (isShortAnagramCollision(queryKey, hk)) continue;
    const ratio = tokenSortRatio(queryClean, hk);
    if (ratio >= FUZZY_HINT_MIN) {
      best = Math.max(best, Math.round(80_000 * ratio));
    }
  }

  const dk = directoryBrandKey(s.store_name || '');
  if (dk && dk === queryKey) best = Math.max(best, 20_000);
  else if (dk && !isUnsafeSubstringMatch(queryKey, dk) && !isShortAnagramCollision(queryKey, dk)) {
    const dr = tokenSortRatio(queryClean, dk);
    if (dr >= FUZZY_HINT_MIN) best = Math.max(best, Math.round(15_000 * dr));
  }

  return best;
}

/** One row per store — max score wins. Stops self-ties when brand + alias hit the same store. */
function collapseScoresByStore<T extends { s: any; score: number }>(rows: T[]): T[] {
  const best = new Map<string, T>();
  for (const row of rows) {
    const code = storeCodeKey(row.s);
    if (!code) continue;
    const prev = best.get(code);
    if (!prev || row.score > prev.score) best.set(code, row);
  }
  return Array.from(best.values()).sort((a, b) => b.score - a.score);
}

function pickBestScoredStore(
  scored: Array<{ s: any; score: number }>,
  queryClean: string,
  log: LogFn,
  context: string,
): any | null {
  const positive = collapseScoresByStore(scored.filter((x) => x.score > 0));
  if (positive.length === 0) {
    log(`${context}: no fuzzy match for "${queryClean}"`);
    return null;
  }
  if (positive.length > 1 && positive[0].score - positive[1].score < MIN_WIN_MARGIN) {
    log(`${context}: ambiguous fuzzy match for "${queryClean}" (${positive[0].score} vs ${positive[1].score}) — skipped`);
    return null;
  }
  log(`${context}: fuzzy pick "${positive[0].s.store_name}" (score=${positive[0].score}) for "${queryClean}"`);
  return positive[0].s;
}

function disambiguateStores(
  stores: any[],
  queryKey: string,
  queryClean: string,
  log: LogFn,
  context: string,
): any | null {
  const eligible = stores.filter((s) => storeCodeKey(s));
  if (eligible.length === 0) return null;
  if (eligible.length === 1) return eligible[0];
  const scored = eligible.map((s) => ({ s, score: scoreStoreMatchFuzzy(s, queryKey, queryClean) }));
  return pickBestScoredStore(scored, queryClean, log, context);
}

async function getStoreByHint(
  sb: any,
  mid: string,
  clean: string,
  log: LogFn,
): Promise<ResolvedStore | null> {
  const key = normStoreNameKey(clean);
  if (key.length < 2) return null;
  const all = await getAllStores(sb, mid);

  const exact = all.filter((s: any) => hintNameKeys(s).includes(key));
  if (exact.length === 1 && storeCodeKey(exact[0])) {
    log(`getStoreByHint: exact "${clean}" → ${exact[0].store_name}`);
    return fmtResolvedStore(exact[0]);
  }
  if (exact.length > 1) {
    const picked = disambiguateStores(exact, key, clean, log, 'getStoreByHint exact');
    return picked ? fmtResolvedStore(picked) : null;
  }

  const fuzzyHits = all
    .map((s: any) => ({ s, score: scoreStoreMatchFuzzy(s, key, clean) }))
    .filter((x) => x.score >= Math.round(80_000 * FUZZY_HINT_MIN));
  const uniqueCodes = new Set(fuzzyHits.map((x) => storeCodeKey(x.s)).filter(Boolean));
  if (uniqueCodes.size === 1 && storeCodeKey(fuzzyHits[0]?.s)) {
    const picked = pickBestScoredStore(fuzzyHits, clean, log, 'getStoreByHint fuzzy');
    return picked ? fmtResolvedStore(picked) : null;
  }
  if (uniqueCodes.size > 1) {
    const picked = pickBestScoredStore(fuzzyHits, clean, log, 'getStoreByHint fuzzy multi');
    return picked ? fmtResolvedStore(picked) : null;
  }

  return null;
}

export async function getStoreByName(
  sb: any,
  mid: string,
  name: string | null | undefined,
  log: LogFn,
): Promise<ResolvedStore | null> {
  if (!name?.trim()) return null;
  const clean = name.trim();
  if (isMallLocationName(clean)) {
    log(`getStoreByName: skipped mall/location name "${clean}"`);
    return null;
  }

  const key = normStoreNameKey(clean);
  const all = await getAllStores(sb, mid);

  const exact = all.filter((s: any) =>
    s.store_name && s.store_name.toLowerCase() === clean.toLowerCase(),
  );
  if (exact.length === 1 && storeCodeKey(exact[0])) {
    log(`getStoreByName: exact match "${clean}" → ${exact[0].store_name}`);
    return fmtResolvedStore(exact[0]);
  }

  if (key.length >= 4) {
    const normExact = all.filter((s: any) => s.store_name && normStoreNameKey(s.store_name) === key);
    if (normExact.length === 1 && storeCodeKey(normExact[0])) {
      log(`getStoreByName: normalized match "${clean}" → ${normExact[0].store_name}`);
      return fmtResolvedStore(normExact[0]);
    }
  }

  const hintMatch = await getStoreByHint(sb, mid, clean, log);
  if (hintMatch) return hintMatch;

  const scored = all
    .filter((s: any) => storeCodeKey(s))
    .map((s: any) => ({ s, score: scoreStoreMatchFuzzy(s, key, clean) }))
    .filter((x) => x.score > 0);
  const picked = pickBestScoredStore(scored, clean, log, 'getStoreByName fuzzy');
  if (picked && storeCodeKey(picked)) return fmtResolvedStore(picked);

  log(`getStoreByName: no match for "${clean}"`);
  return null;
}

/** Soft weight when a legal-entity line matches hint keys — trade-brand candidates score higher. */
const LEGAL_ENTITY_SCORE_WEIGHT = 0.35;

/**
 * Resolve store from LLM store identification.
 * Returns needs_substore when the brand family has 2+ locations and any substore_hints.
 */
export async function resolveStoreIdentificationResult(
  sb: any,
  mid: string,
  storeId: any,
  log: LogFn,
): Promise<StoreIdentificationResolveResult> {
  const brandNames = collectBrandNameCandidates(storeId);
  const legalNames = collectLegalEntityCandidates(storeId);

  type WeightedCandidate = { name: string; kind: 'brand' | 'legal_entity' };
  const seen = new Set<string>();
  const candidates: WeightedCandidate[] = [];
  const addCandidate = (name: string, kind: WeightedCandidate['kind']) => {
    const trimmed = name?.trim();
    if (!trimmed || isMallLocationName(trimmed)) return;
    const key = normStoreNameKey(trimmed);
    if (key.length < 2 || seen.has(key)) return;
    seen.add(key);
    candidates.push({ name: trimmed, kind });
  };
  for (const n of brandNames) addCandidate(n, 'brand');
  for (const n of legalNames) addCandidate(n, 'legal_entity');

  const all = await getAllStores(sb, mid);

  const hintShortlist = tryHintShortlist(storeId, all, log);
  if (hintShortlist) return hintShortlist;

  if (candidates.length === 0) {
    log(`resolveStore: no candidates (store_name=${storeId?.store_name ?? 'null'})`);
    return { kind: 'unresolved' };
  }

  log(`resolveStore: fuzzy scoring ${candidates.length} candidate(s): ${candidates.slice(0, 6).map((c) => `${c.kind}:${JSON.stringify(c.name)}`).join(', ')}`);
  const ranked: Array<{ s: any; score: number; candidate: string; kind: WeightedCandidate['kind'] }> = [];

  for (const { name, kind } of candidates) {
    const key = normStoreNameKey(name);
    const weight = kind === 'brand' ? 1 : LEGAL_ENTITY_SCORE_WEIGHT;
    for (const s of all) {
      if (!storeCodeKey(s)) continue;
      const raw = scoreStoreMatchFuzzy(s, key, name);
      if (raw <= 0) continue;
      ranked.push({ s, score: raw * weight, candidate: name, kind });
    }
  }

  ranked.sort((a, b) => b.score - a.score);
  const byStore = collapseScoresByStore(ranked);
  if (byStore.length === 0) {
    log(`resolveStore: no fuzzy match (store_name=${storeId?.store_name ?? 'null'})`);
    return { kind: 'unresolved' };
  }

  const best = byStore[0];
  const second = byStore[1];
  const ambiguous = !!(second && best.score - second.score < MIN_WIN_MARGIN);

  // Stage 2: multi-location brand with substore_hints — even if fuzzy already has a winner.
  const substoreSiblings = storesNeedingSubstoreDisambiguation(best.s, all);
  if (substoreSiblings) {
    log(
      `resolveStore: needs_substore brand="${directoryBrandRaw(best.s.store_name)}" ` +
        `siblings=${substoreSiblings.length} codes=${substoreSiblings.map((x) => x.storeCode).join(',')}`,
    );
    return { kind: 'needs_substore', siblings: substoreSiblings };
  }

  // Also check second-place when fuzzy is ambiguous across different brands that each might have families.
  if (ambiguous && second) {
    const secondSubs = storesNeedingSubstoreDisambiguation(second.s, all);
    if (secondSubs) {
      log(
        `resolveStore: needs_substore (via runner-up) brand="${directoryBrandRaw(second.s.store_name)}" ` +
          `siblings=${secondSubs.length}`,
      );
      return { kind: 'needs_substore', siblings: secondSubs };
    }
    log(
      `resolveStore: ambiguous fuzzy tie "${best.candidate ?? '?'}" → ${best.s.store_name} (${best.score}) ` +
        `vs ${second.s.store_name} (${second.score}) — skipped`,
    );
    return { kind: 'unresolved' };
  }

  const winner = ranked.find((r) => storeCodeKey(r.s) === storeCodeKey(best.s) && r.score === best.score) ?? best;
  const matchConfidence = storeMatchConfidence(storeId, winner.kind, winner.s, all);
  log(`resolveStore: fuzzy best ${winner.kind}:"${winner.candidate}" → ${winner.s.store_name} (score=${Math.round(winner.score)}, confidence=${matchConfidence})`);
  return { kind: 'resolved', store: fmtResolvedStore(winner.s), matchConfidence };
}

/** Resolve store from LLM store identification via fuzzy match on cached hint aliases. */
export async function resolveStoreFromIdentification(
  sb: any,
  mid: string,
  storeId: any,
  log: LogFn,
): Promise<ResolvedStore | null> {
  const result = await resolveStoreIdentificationResult(sb, mid, storeId, log);
  return result.kind === 'resolved' ? result.store : null;
}

/** @internal Reset cached store list (for tests). */
export function clearStoreListCacheForTests(): void {
  storeListCache.clear();
}
