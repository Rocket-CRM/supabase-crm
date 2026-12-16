/**
 * AMP realtime routers — ported from AmpConsumer (crm-event-processors, chokepoint path).
 *
 * Flow: chokepoint event -> filter (legacy parity) -> POST amp-dispatch-realtime-event
 * (which matches workflow_trigger via fn_get_active_triggers_cached, 600s per-merchant
 * cache, and emits `amp/workflow.trigger` per matching workflow) -> inngest-amp-serve.
 *
 * Parity with AmpConsumer chokepoint handlers:
 * - purchase: fires only when status='completed'. Legacy Redis dedup
 *   amp:purchase_ledger:<purchase_id> (300s) ran AFTER the status filter, so a
 *   non-completed event never consumed the key. Idempotency therefore includes
 *   status so 'created'/'pending' cannot block the later 'completed'.
 * - purchase_item: fires when item_status='completed' (new trigger surface,
 *   no legacy CDC equivalent). Idempotency = item_id + item_status.
 * - wallet: fires only on transaction_type='earn'. Idempotency = wallet_ledger_id
 *   (one AMP dispatch per ledger row; a row's transaction_type never changes).
 * - redemption: fires only on sub-event 'issued' (the redemption moment, same
 *   mapping the notification pipeline uses for reward.redeemed). Idempotency =
 *   redemption_id + sub-event (a redemption row later transitions to used/cancelled).
 * - tier_change: fires unless skip_cdc. Batched per merchant with one cached
 *   trigger lookup per batch (same isolation model as amp-user-router).
 * - user: fires only on user_event_type='create' and !skip_cdc.
 * - form: fires only on status='completed' (from chokepoint_post_form_event on
 *   submit_form_public). Forwards submission_id as record_id plus answers and
 *   timezone-formatted answers_display for message/wait nodes; omits source so
 *   trigger_data.source stays 'form_submissions'. Idempotency = submission_id + status.
 *
 * Burst handling (signup imports and bulk tier backfills can arrive 10K+ at once):
 * - amp-user-router and amp-tier-router use batchEvents keyed by merchant
 *   (batching is incompatible with function idempotency, so in-batch dedup +
 *   OutboxPublisher deterministic event IDs + deterministic amp/workflow.trigger
 *   event IDs in amp-dispatch-realtime-event cover duplicates).
 * - throttle (lossless, FIFO) caps batch starts per merchant per minute.
 * - per-merchant concurrency caps simultaneous dispatcher load without a small
 *   global cap that multi-merchant bursts could saturate.
 *
 * NOT ported (CDC-only, dead since 2026-06-04): amp_workflow_log add_to_audience
 * (audience-add triggers) — no chokepoint topic exists for it yet. See plan §6.
 */

import { inngest } from "./inngest-client.ts";
import { getSupabase } from "./supabase.ts";
import { isTruthy } from "./types.ts";
import type { ChokepointEvent } from "./types.ts";

const SUPABASE_URL = Deno.env.get("SUPABASE_URL")!;
const SERVICE_ROLE_KEY = Deno.env.get("SUPABASE_SERVICE_ROLE_KEY")!;
const DISPATCH_URL = `${SUPABASE_URL}/functions/v1/amp-dispatch-realtime-event`;

interface AmpDispatchPayload {
  trigger_table: string;
  trigger_operation: "INSERT";
  merchant_id: string;
  user_id: string;
  record_id: string;
  record_data: Record<string, unknown>;
}

interface AmpDispatchResult {
  triggers_found: number;
  dispatched: string[];
}

async function dispatchToAmp(payload: AmpDispatchPayload): Promise<AmpDispatchResult> {
  const res = await fetch(DISPATCH_URL, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      Authorization: `Bearer ${SERVICE_ROLE_KEY}`,
    },
    body: JSON.stringify(payload),
  });
  if (!res.ok) {
    throw new Error(`amp-dispatch-realtime-event failed: ${res.status} ${await res.text()}`);
  }
  const body = (await res.json()) as { triggers_found?: number; dispatched?: string[] };
  return { triggers_found: body.triggers_found ?? 0, dispatched: body.dispatched ?? [] };
}

// fn-scope total cap + per-merchant cap so one merchant's burst can't starve others.
const AMP_CONCURRENCY = [
  { limit: 10 },
  { key: "event.data.merchant_id", limit: 5 },
];

export const ampPurchaseRouter = inngest.createFunction(
  {
    id: "amp-purchase-router",
    retries: 3,
    concurrency: AMP_CONCURRENCY,
    idempotency: 'event.data.purchase_id + ":" + event.data.status',
  },
  { event: "crm/purchase.event" },
  async ({ event, step }) => {
    const data = event.data as ChokepointEvent;
    if (data.status !== "completed") {
      return { routed: false, reason: "filter_not_met", status: data.status };
    }
    if (!data.user_id || !data.merchant_id || !data.purchase_id) {
      return { routed: false, reason: "missing_required_fields" };
    }
    const result = (await step.run("dispatch-amp", () =>
      dispatchToAmp({
        trigger_table: "purchase_ledger",
        trigger_operation: "INSERT",
        merchant_id: data.merchant_id!,
        user_id: data.user_id!,
        record_id: data.purchase_id!,
        record_data: { status: data.status, event: data.event, source: data.source },
      }),
    )) as AmpDispatchResult;
    return { routed: true, ...result };
  },
);

export const ampPurchaseItemRouter = inngest.createFunction(
  {
    id: "amp-purchase-item-router",
    retries: 3,
    concurrency: AMP_CONCURRENCY,
    idempotency: 'event.data.item_id + ":" + event.data.item_status',
  },
  { event: "crm/purchase_item.event" },
  async ({ event, step }) => {
    const data = event.data as ChokepointEvent;
    if (data.item_status !== "completed") {
      return { routed: false, reason: "filter_not_met", item_status: data.item_status };
    }
    if (!data.user_id || !data.merchant_id || !data.item_id) {
      return { routed: false, reason: "missing_required_fields" };
    }
    const result = (await step.run("dispatch-amp", () =>
      dispatchToAmp({
        trigger_table: "purchase_items_ledger",
        trigger_operation: "INSERT",
        merchant_id: data.merchant_id!,
        user_id: data.user_id!,
        record_id: data.item_id!,
        record_data: {
          purchase_id: data.purchase_id,
          item_status: data.item_status,
          event: data.event,
          source: data.source,
        },
      }),
    )) as AmpDispatchResult;
    return { routed: true, ...result };
  },
);

export const ampWalletRouter = inngest.createFunction(
  {
    id: "amp-wallet-router",
    retries: 3,
    concurrency: AMP_CONCURRENCY,
    idempotency: "event.data.wallet_ledger_id",
  },
  { event: "crm/wallet.event" },
  async ({ event, step }) => {
    const data = event.data as ChokepointEvent;
    if (data.transaction_type !== "earn") {
      return { routed: false, reason: "filter_not_met", transaction_type: data.transaction_type };
    }
    if (!data.user_id || !data.merchant_id || !data.wallet_ledger_id) {
      return { routed: false, reason: "missing_required_fields" };
    }
    const result = (await step.run("dispatch-amp", () =>
      dispatchToAmp({
        trigger_table: "wallet_ledger",
        trigger_operation: "INSERT",
        merchant_id: data.merchant_id!,
        user_id: data.user_id!,
        record_id: data.wallet_ledger_id!,
        record_data: {
          amount: data.amount,
          currency: data.currency,
          transaction_type: data.transaction_type,
          source_type: data.source_type,
          description: data.description,
        },
      }),
    )) as AmpDispatchResult;
    return { routed: true, ...result };
  },
);

export const ampRedemptionRouter = inngest.createFunction(
  {
    id: "amp-redemption-router",
    retries: 3,
    concurrency: AMP_CONCURRENCY,
    idempotency: 'event.data.redemption_id + ":" + event.data.event',
  },
  { event: "crm/redemption.event" },
  async ({ event, step }) => {
    const data = event.data as ChokepointEvent;
    // The redemption moment is 'issued' — the same sub-event the notification
    // pipeline maps to reward.redeemed. Usage / cancellation lifecycle changes
    // are not new redemption entries.
    if (data.event !== "issued") {
      return { routed: false, reason: "filter_not_met", event: data.event };
    }
    if (!data.user_id || !data.merchant_id || !data.redemption_id) {
      return { routed: false, reason: "missing_required_fields" };
    }
    const result = (await step.run("dispatch-amp", () =>
      dispatchToAmp({
        trigger_table: "reward_redemptions_ledger",
        trigger_operation: "INSERT",
        merchant_id: data.merchant_id!,
        user_id: data.user_id!,
        record_id: data.redemption_id!,
        record_data: {
          event: data.event,
          redemption_id: data.redemption_id,
          redemption_code: data.redemption_code,
          reward_id: data.reward_id,
          redeemed_at: data.redeemed_at,
          redeemed_status: data.redeemed_status,
          qty: data.qty,
          points_deducted: data.points_deducted,
          source_type: data.source_type,
          source_id: data.source_id,
          promo_code: data.promo_code,
          cancelled: data.cancelled,
        },
      }),
    )) as AmpDispatchResult;
    return { routed: true, ...result };
  },
);

interface CachedTrigger {
  id?: string;
  workflow_id?: string;
  trigger_table?: string;
  trigger_operation?: string;
  trigger_conditions?: Record<string, unknown> | string | null;
  workflow_is_active?: boolean;
  workflow_run_mode?: string;
}

async function getActiveTriggersForTable(
  merchantId: string,
  triggerTable: string,
  triggerOperation: "INSERT",
): Promise<CachedTrigger[]> {
  const supabase = getSupabase();
  const { data: cachedResult, error } = await supabase.rpc(
    "fn_get_active_triggers_cached",
    {
      p_merchant_id: merchantId,
      p_trigger_table: triggerTable,
      p_trigger_operation: triggerOperation,
    },
  );
  if (error) {
    throw new Error(
      `fn_get_active_triggers_cached failed for ${merchantId}: ${error.message}`,
    );
  }
  if (!cachedResult) return [];
  const parsed = typeof cachedResult === "string"
    ? JSON.parse(cachedResult)
    : cachedResult;
  const triggers = (parsed?.data || (Array.isArray(parsed) ? parsed : [])) as CachedTrigger[];
  return triggers.filter((t) =>
    Boolean(t.workflow_is_active) &&
    t.trigger_table === triggerTable &&
    t.trigger_operation === triggerOperation &&
    t.workflow_run_mode !== "manual_only"
  );
}

function matchesAnyTrigger(
  triggers: CachedTrigger[],
  recordData: Record<string, unknown>,
): boolean {
  for (const t of triggers) {
    if (!t.trigger_conditions) return true;
    let conditions: Record<string, unknown>;
    try {
      conditions = typeof t.trigger_conditions === "string"
        ? JSON.parse(t.trigger_conditions)
        : t.trigger_conditions;
    } catch {
      // Fail open on unexpected condition format; amp-dispatch-realtime-event decides.
      return true;
    }
    if (!conditions || typeof conditions !== "object") return true;
    let allMatched = true;
    for (const [key, value] of Object.entries(conditions)) {
      if (recordData[key] !== value && String(recordData[key]) !== String(value)) {
        allMatched = false;
        break;
      }
    }
    if (allMatched) return true;
  }
  return false;
}

/**
 * Tier-change router — burst-shaped (every signup emits `initial`, and ops/daily
 * tier jobs can emit tens of thousands of rows for a merchant at once).
 *
 * Batched + concurrency-isolated per merchant (matching ampUserRouter) so one
 * merchant's bulk tier run cannot saturate a global cap or stall other merchants'
 * real-time tier automations. Per batch, active triggers are fetched ONCE via
 * fn_get_active_triggers_cached (600s Redis cache) so non-matching rows (`initial`,
 * `manual` backfills, and merchants with no tier triggers) short-circuit without
 * calling amp-dispatch-realtime-event.
 */
export const ampTierRouter = inngest.createFunction(
  {
    id: "amp-tier-router",
    retries: 3,
    batchEvents: { maxSize: 100, timeout: "2s", key: "event.data.merchant_id" },
    throttle: { limit: 60, period: "60s", key: "event.data.merchant_id" },
    concurrency: [{ key: "event.data.merchant_id", limit: 5 }],
  },
  { event: "crm/tier_change.event" },
  async ({ event, events, step }) => {
    // Graceful compatibility across the deploy -> Inngest re-sync window.
    const rawEvents = Array.isArray(events) && events.length > 0
      ? events
      : event
      ? [event]
      : [];

    const seen = new Set<string>();
    const byMerchant = new Map<string, ChokepointEvent[]>();
    let candidateCount = 0;

    for (const e of rawEvents) {
      const d = e.data as ChokepointEvent;
      if (isTruthy(d.skip_cdc)) continue;
      if (!d.user_id || !d.merchant_id || !d.tier_change_ledger_id) continue;
      if (seen.has(d.tier_change_ledger_id)) continue;
      seen.add(d.tier_change_ledger_id);
      candidateCount++;
      const list = byMerchant.get(d.merchant_id) || [];
      list.push(d);
      byMerchant.set(d.merchant_id, list);
    }

    if (candidateCount === 0) {
      return { routed: false, reason: "no_qualifying_events", batch_size: rawEvents.length };
    }

    const summary = (await step.run("dispatch-batch", async () => {
      let matched = 0;
      let skippedNoTrigger = 0;
      let dispatched = 0;
      let failed = 0;
      let triggersFound = 0;
      const firstErrors: string[] = [];

      for (const [merchantId, items] of byMerchant.entries()) {
        const activeTriggers = await getActiveTriggersForTable(
          merchantId,
          "tier_change_ledger",
          "INSERT",
        );
        if (activeTriggers.length === 0) {
          skippedNoTrigger += items.length;
          continue;
        }

        const toDispatch: Array<{ item: ChokepointEvent; recordData: Record<string, unknown> }> = [];
        for (const d of items) {
          const recordData: Record<string, unknown> = {
            id: d.tier_change_ledger_id,
            user_id: d.user_id,
            merchant_id: d.merchant_id,
            from_tier_id: d.from_tier_id,
            to_tier_id: d.to_tier_id,
            change_type: d.change_type,
            change_reason: d.change_reason,
            metadata: d.metadata,
            skip_cdc: d.skip_cdc,
            created_at: d.occurred_at,
          };
          if (matchesAnyTrigger(activeTriggers, recordData)) {
            toDispatch.push({ item: d, recordData });
          } else {
            skippedNoTrigger++;
          }
        }

        matched += toDispatch.length;
        const CHUNK = 10;
        for (let i = 0; i < toDispatch.length; i += CHUNK) {
          const chunk = toDispatch.slice(i, i + CHUNK);
          const results = await Promise.allSettled(
            chunk.map(({ item: d, recordData }) =>
              dispatchToAmp({
                trigger_table: "tier_change_ledger",
                trigger_operation: "INSERT",
                merchant_id: d.merchant_id!,
                user_id: d.user_id!,
                record_id: d.tier_change_ledger_id!,
                record_data: recordData,
              }),
            ),
          );
          for (const r of results) {
            if (r.status === "fulfilled") {
              dispatched++;
              triggersFound += r.value.triggers_found;
            } else {
              failed++;
              const msg = r.reason instanceof Error ? r.reason.message : String(r.reason);
              if (firstErrors.length < 3) firstErrors.push(msg);
              console.error("[amp-tier-router] dispatch failed:", r.reason);
            }
          }
        }
      }

      if (failed > 0) {
        throw new Error(
          `[amp-tier-router] ${failed}/${matched} dispatches failed: ${firstErrors.join("; ")}`,
        );
      }

      return {
        matched,
        skipped_no_trigger: skippedNoTrigger,
        dispatched,
        failed,
        triggers_found: triggersFound,
      };
    })) as {
      matched: number;
      skipped_no_trigger: number;
      dispatched: number;
      failed: number;
      triggers_found: number;
    };

    return {
      routed: summary.dispatched > 0,
      batch_size: rawEvents.length,
      candidates: candidateCount,
      ...summary,
    };
  },
);

/**
 * Signup router — the burst-shaped source (bulk imports can create 10K users at once).
 * Batched per merchant; batching is incompatible with function idempotency, so
 * in-batch dedup by user_id + downstream re-enrollment gate cover duplicates.
 * Throughput ceiling per merchant: 100 events/batch x 60 batches/min = 6K signups/min,
 * with at most 5 batches (and 10 parallel dispatcher calls each) in flight.
 */
export const ampUserRouter = inngest.createFunction(
  {
    id: "amp-user-router",
    retries: 3,
    batchEvents: { maxSize: 100, timeout: "5s", key: "event.data.merchant_id" },
    throttle: { limit: 60, period: "60s", key: "event.data.merchant_id" },
    concurrency: [{ key: "event.data.merchant_id", limit: 5 }],
  },
  { event: "crm/user.event" },
  async ({ events, step }) => {
    const seen = new Set<string>();
    const candidates: ChokepointEvent[] = [];
    for (const e of events) {
      const d = e.data as ChokepointEvent;
      if (d.user_event_type !== "create" || isTruthy(d.skip_cdc)) continue;
      if (!d.user_id || !d.merchant_id) continue;
      if (seen.has(d.user_id)) continue;
      seen.add(d.user_id);
      candidates.push(d);
    }

    if (candidates.length === 0) {
      return { routed: false, reason: "no_qualifying_events", batch_size: events.length };
    }

    const summary = (await step.run("dispatch-batch", async () => {
      let dispatched = 0;
      let failed = 0;
      let triggersFound = 0;
      const CHUNK = 10;
      for (let i = 0; i < candidates.length; i += CHUNK) {
        const chunk = candidates.slice(i, i + CHUNK);
        const results = await Promise.allSettled(
          chunk.map((d) => {
            const after = (d.user_after || {}) as Record<string, unknown>;
            return dispatchToAmp({
              trigger_table: "user_accounts",
              trigger_operation: "INSERT",
              merchant_id: d.merchant_id!,
              user_id: d.user_id!,
              record_id: d.user_id!,
              record_data: {
                id: d.user_id,
                merchant_id: d.merchant_id,
                mongo_id: after.mongo_id,
                skip_cdc: d.skip_cdc,
                role: after.role,
                user_type: after.user_type,
                is_active: after.is_active,
                deleted_at: after.deleted_at,
                created_at: d.occurred_at,
              },
            });
          }),
        );
        for (const r of results) {
          if (r.status === "fulfilled") {
            dispatched++;
            triggersFound += r.value.triggers_found;
          } else {
            // Poison safety (legacy parity): log and continue; a lost dispatch is
            // absorbed the same way legacy absorbed a failed offset — do not fail
            // the whole batch over one user.
            failed++;
            console.error("[amp-user-router] dispatch failed:", r.reason);
          }
        }
      }
      return { dispatched, failed, triggers_found: triggersFound };
    })) as { dispatched: number; failed: number; triggers_found: number };

    return {
      routed: true,
      batch_size: events.length,
      candidates: candidates.length,
      ...summary,
    };
  },
);

export const ampFormRouter = inngest.createFunction(
  {
    id: "amp-form-router",
    retries: 3,
    concurrency: AMP_CONCURRENCY,
    idempotency: 'event.data.submission_id + ":" + event.data.status',
  },
  { event: "crm/form.event" },
  async ({ event, step }) => {
    const data = event.data as ChokepointEvent;
    if (data.status !== "completed") {
      return { routed: false, reason: "filter_not_met", status: data.status };
    }
    if (!data.user_id || !data.merchant_id || !data.submission_id || !data.form_id) {
      return { routed: false, reason: "missing_required_fields" };
    }
    const result = (await step.run("dispatch-amp", () =>
      dispatchToAmp({
        trigger_table: "form_submissions",
        trigger_operation: "INSERT",
        merchant_id: data.merchant_id!,
        user_id: data.user_id!,
        record_id: data.submission_id!,
        record_data: {
          id: data.submission_id,
          submission_id: data.submission_id,
          form_id: data.form_id,
          form_code: data.form_code ?? null,
          status: data.status,
          answers: data.answers ?? {},
          answers_display: data.answers_display ?? {},
          created_at: data.occurred_at,
        },
      }),
    )) as AmpDispatchResult;
    return { routed: true, ...result };
  },
);
