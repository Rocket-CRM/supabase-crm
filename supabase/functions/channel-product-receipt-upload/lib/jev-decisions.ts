import type { SupabaseClient } from 'https://esm.sh/@supabase/supabase-js@2.38.4';
import { loadChannelStoreHintsForJev } from './ocr-jev-hints.ts';
import { callOpenRouterDecisions, decisionModel } from './openrouter.ts';
import { log } from './utils.ts';
import type { RetrieveLine } from './types.ts';

export const JEV_NONE_CHOICE = '_none';

function lineMatchKey(name: string): string {
  return name
    .trim()
    .toLowerCase()
    .replace(/\s+/g, ' ')
    .replace(/^[0-9]+\s*:\s*/, '')
    .replace(/\s*\(\s*จำนวน\s*[0-9]+\s*\)\s*$/, '')
    .trim();
}

export function isJevDecisionsEnabled(): boolean {
  const flag = (Deno.env.get('RECEIPT_USE_JEV_DECISIONS') || 'true').trim().toLowerCase();
  return flag !== 'false' && flag !== '0';
}

export function jevMinConfidence(): number {
  const raw = Deno.env.get('RECEIPT_JEV_MIN_CONFIDENCE');
  if (!raw) return 0.45;
  const n = Number(raw);
  return Number.isFinite(n) ? Math.min(1, Math.max(0, n)) : 0.45;
}

type ChoiceAnswer = {
  type: 'choice';
  choice: string;
  confidence?: number;
  probabilities?: Record<string, number>;
};

function readChoiceAnswer(
  answers: Record<string, unknown> | undefined,
  key: string,
): ChoiceAnswer | null {
  const row = answers?.[key];
  if (!row || typeof row !== 'object') return null;
  const typed = row as ChoiceAnswer;
  if (typed.type !== 'choice' || typeof typed.choice !== 'string') return null;
  return typed;
}

function choicePasses(answer: ChoiceAnswer | null, allowed: Set<string>): string | null {
  if (!answer) return null;
  const pick = answer.choice.trim();
  if (pick === JEV_NONE_CHOICE || !allowed.has(pick)) return null;
  const conf = answer.confidence ?? answer.probabilities?.[pick] ?? 0;
  if (conf < jevMinConfidence()) return null;
  return pick;
}

/** Jev choice over configured sales channels (keys = store_attribute_id). */
export async function jevPickSalesChannel(
  supabase: SupabaseClient,
  merchantId: string,
  channels: Array<{ id: string; attribute_code: string; attribute_name: string }>,
  context: Record<string, unknown>,
): Promise<{ storeAttributeId: string; channelName: string; confidence: number } | null> {
  if (!isJevDecisionsEnabled() || !channels.length) return null;

  const storeHints = await loadChannelStoreHintsForJev(
    supabase,
    merchantId,
    channels.map((c) => c.id),
  );

  const criteria: Record<string, string> = {};
  for (const c of channels) {
    const hint = storeHints.get(c.id);
    const hintBlock = hint
      ? ` Typical receipt/header keywords for this channel: ${hint}`
      : '';
    criteria[c.id] =
      `${c.attribute_name} (code ${c.attribute_code}). Pick only if this channel issued the receipt.${hintBlock}`;
  }

  try {
    const result = await callOpenRouterDecisions(supabase, {
      model: decisionModel(),
      state: { task: 'sales_channel_pick', receipt: context },
      questions: {
        sales_channel: {
          type: 'choice',
          instructions:
            'Which configured sales channel issued this receipt? Use channel_class, branch_name, layout, and receipt text. Match header/brand keywords in sale_section_ocr to the channel criteria hints when channel_class is ambiguous.',
          criteria,
        },
      },
    });

    const answer = readChoiceAnswer(result.answers as Record<string, unknown>, 'sales_channel');
    const allowed = new Set(channels.map((c) => c.id));
    const pickedId = choicePasses(answer, allowed);
    if (!pickedId) {
      log(`Jev channel pick below threshold or none: conf=${answer?.confidence}`);
      return null;
    }
    const hit = channels.find((c) => c.id === pickedId)!;
    const conf = answer?.confidence ?? answer?.probabilities?.[pickedId] ?? jevMinConfidence();
    log(`Jev channel pick: ${hit.attribute_name} (${hit.id}) conf=${conf}`);
    return { storeAttributeId: hit.id, channelName: hit.attribute_name, confidence: conf };
  } catch (e) {
    log(`Jev channel pick error: ${e}`);
    return null;
  }
}

/** Jev choice over branch stores in one sales channel (keys = store_id). */
export async function jevPickReceiptStore(
  supabase: SupabaseClient,
  stores: Array<{ id: string; store_code: string; store_name: string; substore_hints: string | null }>,
  context: Record<string, unknown>,
): Promise<string | null> {
  if (!isJevDecisionsEnabled() || !stores.length) return null;

  const criteria: Record<string, string> = { [JEV_NONE_CHOICE]: 'No candidate store matches this branch.' };
  for (const s of stores) {
    const hint = s.substore_hints?.trim();
    criteria[s.id] = hint
      ? `Store ${s.store_name} (${s.store_code}). Hints: ${hint}`
      : `Store ${s.store_name} (${s.store_code}).`;
  }

  try {
    const result = await callOpenRouterDecisions(supabase, {
      model: decisionModel(),
      state: { task: 'receipt_store_pick', receipt: context },
      questions: {
        branch_store: {
          type: 'choice',
          instructions:
            'Which store branch does this receipt belong to? Prefer the full branch place name printed in sale_section_ocr (e.g. lines with สาขา) over a short branch_name when they disagree. Match that place to store_name in the candidate list.',
          criteria,
        },
      },
    });

    const answer = readChoiceAnswer(result.answers as Record<string, unknown>, 'branch_store');
    const allowed = new Set(stores.map((s) => s.id));
    const pickedId = choicePasses(answer, allowed);
    if (!pickedId) return null;
    log(`Jev store pick: ${pickedId} conf=${answer?.confidence}`);
    return pickedId;
  } catch (e) {
    log(`Jev store pick error: ${e}`);
    return null;
  }
}

/** Apply Jev choice per receipt line to set matched_product_id on extracted line_items. */
export async function applyJevProductLineMatches(
  supabase: SupabaseClient,
  extracted: Record<string, unknown>,
  retrieveLines: RetrieveLine[],
  saleSectionOcr: string,
): Promise<Record<string, unknown>> {
  if (!isJevDecisionsEnabled() || !retrieveLines.length) return extracted;

  const lineItems = Array.isArray(extracted.line_items)
    ? [...(extracted.line_items as Record<string, unknown>[])]
    : [];
  if (!lineItems.length) return extracted;

  const questions: Record<string, Record<string, unknown>> = {};
  const questionKeys: string[] = [];

  for (let i = 0; i < retrieveLines.length && i < 24; i++) {
    const row = retrieveLines[i];
    if (row.exact_match?.id) continue;
    const cands = row.candidates ?? [];
    if (!cands.length) continue;

    const criteria: Record<string, string> = {
      [JEV_NONE_CHOICE]: 'No allow-list product matches this printed line well enough.',
    };
    for (const c of cands.slice(0, 12)) {
      criteria[c.id] =
        `Catalog: ${c.name}. Similarity hint ${(c.similarity ?? 0).toFixed(2)}. Must match printed text verbatim intent.`;
    }

    const qKey = `line_${i}`;
    questionKeys.push(qKey);
    questions[qKey] = {
      type: 'choice',
      instructions:
        `Pick the allow-list product_id for receipt line "${row.line_name}". Prefer verbatim name match over similarity alone.`,
      criteria,
    };
  }

  if (!questionKeys.length) return extracted;

  try {
    const result = await callOpenRouterDecisions(supabase, {
      model: decisionModel(),
      state: {
        task: 'product_line_match',
        sale_section_ocr: saleSectionOcr.substring(0, 8000),
        lines: retrieveLines.map((r) => ({
          line_name: r.line_name,
          exact_match: r.exact_match?.id ?? null,
        })),
      },
      questions,
    });

    const answers = result.answers as Record<string, unknown>;

    for (let i = 0; i < retrieveLines.length && i < 24; i++) {
      const row = retrieveLines[i];
      const qKey = `line_${i}`;
      if (!questionKeys.includes(qKey)) continue;

      const allowed = new Set((row.candidates ?? []).map((c) => c.id));
      const answer = readChoiceAnswer(answers, qKey);
      const productId = choicePasses(answer, allowed);
      if (!productId) continue;

      const norm = lineMatchKey(row.line_name);
      for (const item of lineItems) {
        if (item.kind !== 'product') continue;
        const name = lineMatchKey(String(item.name ?? ''));
        if (!norm || !name) continue;
        if (name === norm || name.includes(norm) || norm.includes(name)) {
          item.matched_product_id = productId;
          item.match_confidence = answer?.confidence ?? 0.85;
          item.match_source = 'jev';
          item.matched = true;
        }
      }
    }

    log(`Jev product match: updated lines from ${questionKeys.length} questions`);
  } catch (e) {
    log(`Jev product match error: ${e}`);
  }

  return { ...extracted, line_items: lineItems };
}
