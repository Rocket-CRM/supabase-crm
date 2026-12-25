/** Keep Edge responses inside Supabase ~150s gateway; reserve tail for RPC/DB. */
const DEFAULT_WALL_MS = 120_000;

function wallMsFromEnv(): number {
  const raw = Deno.env.get('RECEIPT_UPLOAD_WALL_MS');
  if (!raw) return DEFAULT_WALL_MS;
  const n = Number(raw);
  if (!Number.isFinite(n) || n < 60_000 || n > 140_000) return DEFAULT_WALL_MS;
  return Math.floor(n);
}

export type RequestBudget = {
  deadlineMs: number;
  remainingMs: () => number;
  canAfford: (reserveMs: number) => boolean;
};

export function createRequestBudget(startedMs = Date.now()): RequestBudget {
  const deadlineMs = startedMs + wallMsFromEnv();
  return {
    deadlineMs,
    remainingMs: () => Math.max(0, deadlineMs - Date.now()),
    canAfford: (reserveMs) => deadlineMs - Date.now() >= reserveMs,
  };
}

/** One OpenRouter vision call (fetch image + up to 45s model). */
export const VISION_CALL_RESERVE_MS = 52_000;

/** Jev decisions / text LLM disambiguation. */
export const LLM_DISAMBIG_RESERVE_MS = 35_000;
