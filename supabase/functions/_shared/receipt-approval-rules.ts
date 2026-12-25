/**
 * Merchant receipt_approval_rules — applied after OCR validation passes.
 * Rules match store category / attribute / set / global when amount >= min_amount.
 */

export type ReceiptApprovalRule = {
  id: string;
  rule_name: string;
  scope: string;
  attribute_code: string | null;
  min_amount: number;
};

type StoreAssignment = {
  attribute_id: string | null;
  category_id: string | null;
};

export type ApprovalRuleContext = {
  rules: ReceiptApprovalRule[];
  attrsByStoreId: Map<string, StoreAssignment[]>;
  catCodeToId: Map<string, string>;
  attrCodeToId: Map<string, string>;
  setCodeToId: Map<string, string>;
  storeToSets: Map<string, string[]>;
  storeIdByPredictionClass: Map<string, string>;
  reviewReason: string;
};

const REVIEW_TRANSLATIONS: Record<string, string> = {
  en: 'Receipt is being reviewed',
  th: 'ใบเสร็จอยู่ระหว่างตรวจสอบ',
  zh: '收据正在审核中',
  jp: 'レシートは確認中です',
};

function reviewReasonForLang(lang: string): string {
  return REVIEW_TRANSLATIONS[lang] || REVIEW_TRANSLATIONS.en;
}

export function resolveItemStoreId(
  item: { store_master_id?: string | null; prediction_class?: string | null },
  storeIdByPredictionClass: Map<string, string>,
): string | null {
  if (item.store_master_id) return item.store_master_id;
  const code = item.prediction_class;
  if (!code) return null;
  return storeIdByPredictionClass.get(code) ?? null;
}

function itemMatchesRule(
  storeId: string | null,
  amount: number,
  rule: ReceiptApprovalRule,
  ctx: ApprovalRuleContext,
): boolean {
  if (amount < rule.min_amount) return false;

  if (rule.scope === 'global') return true;

  if (!storeId) return false;
  const attrs = ctx.attrsByStoreId.get(storeId) || [];

  if (rule.scope === 'attribute' && rule.attribute_code) {
    const resolvedId = ctx.attrCodeToId.get(rule.attribute_code);
    return !!resolvedId && attrs.some((a) => a.attribute_id === resolvedId);
  }

  if (rule.scope === 'category' && rule.attribute_code) {
    const resolvedId = ctx.catCodeToId.get(rule.attribute_code);
    return !!resolvedId && attrs.some((a) => a.category_id === resolvedId);
  }

  if (rule.scope === 'set' && rule.attribute_code) {
    const resolvedId = ctx.setCodeToId.get(rule.attribute_code);
    const storeSets = ctx.storeToSets.get(storeId) || [];
    return !!resolvedId && storeSets.includes(resolvedId);
  }

  return false;
}

export function findMatchingApprovalRule(
  item: {
    store_master_id?: string | null;
    prediction_class?: string | null;
    net_amount_after_discount?: number | null;
  },
  ctx: ApprovalRuleContext,
): ReceiptApprovalRule | null {
  const storeId = resolveItemStoreId(item, ctx.storeIdByPredictionClass);
  const amount = item.net_amount_after_discount || 0;

  for (const rule of ctx.rules) {
    if (itemMatchesRule(storeId, amount, rule, ctx)) return rule;
  }
  return null;
}

export async function loadApprovalRuleContext(
  sb: any,
  merchantId: string,
  lang: string,
  items: Array<{ store_master_id?: string | null; prediction_class?: string | null }>,
): Promise<ApprovalRuleContext | null> {
  const { data: rules } = await sb
    .from('receipt_approval_rules')
    .select('id, rule_name, scope, attribute_code, min_amount')
    .eq('merchant_id', merchantId)
    .eq('active', true);

  if (!rules || rules.length === 0) return null;

  const predictionClasses = [
    ...new Set(items.map((i) => i.prediction_class).filter(Boolean)),
  ] as string[];

  const storeIdByPredictionClass = new Map<string, string>();
  const storeIds = new Set<string>();

  for (const item of items) {
    if (item.store_master_id) storeIds.add(item.store_master_id);
  }

  if (predictionClasses.length > 0) {
    const { data: storesByCode } = await sb
      .from('store_master')
      .select('id, store_code, external_ref')
      .eq('merchant_id', merchantId)
      .in('store_code', predictionClasses);
    const { data: storesByRef } = await sb
      .from('store_master')
      .select('id, store_code, external_ref')
      .eq('merchant_id', merchantId)
      .in('external_ref', predictionClasses);

    const stores = [...(storesByCode || []), ...(storesByRef || [])].filter(
      (s, i, a) => a.findIndex((x) => x.id === s.id) === i,
    );

    for (const store of stores) {
      storeIds.add(store.id);
      storeIdByPredictionClass.set(store.store_code, store.id);
      if (store.external_ref) storeIdByPredictionClass.set(store.external_ref, store.id);
    }
  }

  const storeIdList = [...storeIds];
  const attrsByStoreId = new Map<string, StoreAssignment[]>();

  if (storeIdList.length > 0) {
    const { data: assignments } = await sb
      .from('store_attribute_assignments')
      .select('store_id, attribute_id, category_id')
      .in('store_id', storeIdList);

    if (assignments) {
      for (const a of assignments) {
        if (!attrsByStoreId.has(a.store_id)) attrsByStoreId.set(a.store_id, []);
        attrsByStoreId.get(a.store_id)!.push({
          attribute_id: a.attribute_id,
          category_id: a.category_id,
        });
      }
    }
  }

  const catCodeToId = new Map<string, string>();
  const attrCodeToId = new Map<string, string>();
  const setCodeToId = new Map<string, string>();

  const catCodes = rules
    .filter((r: ReceiptApprovalRule) => r.scope === 'category' && r.attribute_code)
    .map((r: ReceiptApprovalRule) => r.attribute_code as string);
  const attrCodes = rules
    .filter((r: ReceiptApprovalRule) => r.scope === 'attribute' && r.attribute_code)
    .map((r: ReceiptApprovalRule) => r.attribute_code as string);
  const setCodes = rules
    .filter((r: ReceiptApprovalRule) => r.scope === 'set' && r.attribute_code)
    .map((r: ReceiptApprovalRule) => r.attribute_code as string);

  if (catCodes.length > 0) {
    const { data: cats } = await sb
      .from('store_attribute_categories')
      .select('id, attribute_category_code')
      .eq('merchant_id', merchantId)
      .in('attribute_category_code', catCodes);
    if (cats) cats.forEach((c: any) => catCodeToId.set(c.attribute_category_code, c.id));
  }

  if (attrCodes.length > 0) {
    const { data: attrs } = await sb
      .from('store_attributes')
      .select('id, attribute_code')
      .eq('merchant_id', merchantId)
      .in('attribute_code', attrCodes);
    if (attrs) attrs.forEach((a: any) => attrCodeToId.set(a.attribute_code, a.id));
  }

  const storeToSets = new Map<string, string[]>();
  if (setCodes.length > 0) {
    const { data: sets } = await sb
      .from('store_attribute_sets')
      .select('id, set_code')
      .eq('merchant_id', merchantId)
      .in('set_code', setCodes);
    if (sets) sets.forEach((s: any) => setCodeToId.set(s.set_code, s.id));

    for (const storeId of storeIdList) {
      const { data: storeSets } = await sb.rpc('get_store_attribute_sets', { store_id: storeId });
      storeToSets.set(storeId, Array.isArray(storeSets) ? storeSets : []);
    }
  }

  return {
    rules,
    attrsByStoreId,
    catCodeToId,
    attrCodeToId,
    setCodeToId,
    storeToSets,
    storeIdByPredictionClass,
    reviewReason: reviewReasonForLang(lang),
  };
}

function applyRuleFlag(item: any, rule: ReceiptApprovalRule, reviewReason: string): void {
  item.approval_required = true;
  item.approval_rule_name = rule.rule_name;
  item.failures = [...(item.failures || []), 'approval_required'];
  item.failures_translated = [
    ...(item.failures_translated || []),
    `${reviewReason}: ${rule.rule_name}`,
  ];
  if (!item.error_reason) {
    item.error_reason = 'approval_required';
    item.error_reason_translated = `${reviewReason}: ${rule.rule_name}`;
  }
}

/** Split pass-group items into auto-approve vs manual review (upload preview). */
export async function splitItemsByApprovalRules(
  sb: any,
  merchantId: string,
  items: any[],
  lang: string = 'en',
): Promise<{ approved: any[]; review: any[] }> {
  const ctx = await loadApprovalRuleContext(sb, merchantId, lang, items);
  if (!ctx) return { approved: items, review: [] };

  const approved: any[] = [];
  const review: any[] = [];

  for (const item of items) {
    const matchedRule = findMatchingApprovalRule(item, ctx);
    if (matchedRule) {
      applyRuleFlag(item, matchedRule, ctx.reviewReason);
      review.push(item);
    } else {
      approved.push(item);
    }
  }

  return { approved, review };
}

/** Flag items in place (receipt-preview-v2 / eval). Skips items already errored or flagged. */
export async function flagItemsByApprovalRules(
  sb: any,
  merchantId: string,
  items: any[],
  lang: string = 'en',
): Promise<number> {
  const eligible = items.filter((i) => !i.error && !i.approval_required);
  const ctx = await loadApprovalRuleContext(sb, merchantId, lang, eligible);
  if (!ctx) return 0;

  let reviewCount = 0;
  for (const item of items) {
    if (item.error || item.approval_required) continue;
    const matchedRule = findMatchingApprovalRule(item, ctx);
    if (matchedRule) {
      applyRuleFlag(item, matchedRule, ctx.reviewReason);
      reviewCount++;
    }
  }
  return reviewCount;
}
