import type { SupabaseClient } from 'https://esm.sh/@supabase/supabase-js@2.38.4';

/** Cool down an exhausted or rejected key so later receipts skip it. */
export const OPENROUTER_KEY_COOLDOWN_MS = 5 * 60 * 1000;

export const OPENROUTER_FAILOVER_STATUSES = new Set([401, 402, 403]);

export type OpenRouterKeyRecord = {
  source: string;
  key: string;
};

export type EnvReader = {
  get(name: string): string | undefined;
};

export type RuntimeSecretLoader = () => Promise<string | null>;

export type OpenRouterPosted = {
  ok: boolean;
  status: number;
  json: unknown;
  text: string;
};

const cooldownUntilByKey = new Map<string, number>();
let cachedKeys: OpenRouterKeyRecord[] | null = null;

function defaultEnv(): EnvReader {
  return {
    get(name: string) {
      return Deno.env.get(name);
    },
  };
}

function trimKey(value: string | undefined | null): string {
  return (value ?? '').trim();
}

function addKey(
  keys: OpenRouterKeyRecord[],
  seen: Set<string>,
  source: string,
  raw: string | undefined | null,
): void {
  const key = trimKey(raw);
  if (!key || seen.has(key)) return;
  seen.add(key);
  keys.push({ source, key });
}

/** Collect env keys in priority order, skipping blanks and duplicate values. */
export function collectEnvOpenRouterKeys(env: EnvReader = defaultEnv()): OpenRouterKeyRecord[] {
  const keys: OpenRouterKeyRecord[] = [];
  const seen = new Set<string>();

  addKey(keys, seen, 'primary', env.get('OPENROUTER_API_KEY'));
  addKey(keys, seen, 'fallback_1', env.get('OPENROUTER_FALLBACK_API_KEY'));

  const listed = env.get('OPENROUTER_FALLBACK_API_KEYS') ?? '';
  let fallbackIndex = trimKey(env.get('OPENROUTER_FALLBACK_API_KEY')) ? 2 : 1;
  for (const part of listed.split(',')) {
    const before = keys.length;
    addKey(keys, seen, `fallback_${fallbackIndex}`, part);
    if (keys.length > before) fallbackIndex += 1;
  }

  addKey(keys, seen, 'syngenta', env.get('SYNGENTA_ID_OCR_OPENROUTER_API_KEY'));
  return keys;
}

export async function loadRuntimeOpenRouterKey(
  supabase: SupabaseClient,
): Promise<string | null> {
  const { data, error } = await supabase.rpc('internal_knowledge_runtime_secret', {
    p_name: 'openrouter_api_key',
  });
  if (error || !data) return null;
  const key = trimKey(String(data));
  return key || null;
}

export async function resolveOpenRouterKeys(
  supabase: SupabaseClient | null,
  options: {
    env?: EnvReader;
    loadRuntimeSecret?: RuntimeSecretLoader;
    extraKeys?: OpenRouterKeyRecord[];
    useCache?: boolean;
  } = {},
): Promise<OpenRouterKeyRecord[]> {
  const useCache = options.useCache !== false && !options.extraKeys?.length;
  if (useCache && cachedKeys) return cachedKeys;

  const env = options.env ?? defaultEnv();
  const keys: OpenRouterKeyRecord[] = [];
  const seen = new Set<string>();

  for (const extra of options.extraKeys ?? []) {
    addKey(keys, seen, extra.source, extra.key);
  }
  for (const row of collectEnvOpenRouterKeys(env)) {
    addKey(keys, seen, row.source, row.key);
  }

  const loadRuntime = options.loadRuntimeSecret ??
    (supabase ? () => loadRuntimeOpenRouterKey(supabase) : async () => null);
  const runtimeKey = await loadRuntime();
  addKey(keys, seen, 'runtime_secret', runtimeKey);

  if (keys.length === 0) {
    throw new Error('OpenRouter API key is not configured');
  }

  if (useCache) cachedKeys = keys;
  return keys;
}

export function resetOpenRouterKeyState(): void {
  cooldownUntilByKey.clear();
  cachedKeys = null;
}

export function markOpenRouterKeyCooldown(
  key: string,
  now = Date.now(),
  cooldownMs = OPENROUTER_KEY_COOLDOWN_MS,
): void {
  cooldownUntilByKey.set(key, now + cooldownMs);
}

export function clearOpenRouterKeyCooldown(key: string): void {
  cooldownUntilByKey.delete(key);
}

export function isOpenRouterKeyCoolingDown(key: string, now = Date.now()): boolean {
  return (cooldownUntilByKey.get(key) ?? 0) > now;
}

/** Prefer healthy keys; if every key is cooling down, retry them so a top-up can recover. */
export function orderOpenRouterKeys(
  keys: OpenRouterKeyRecord[],
  now = Date.now(),
): OpenRouterKeyRecord[] {
  const healthy = keys.filter((row) => !isOpenRouterKeyCoolingDown(row.key, now));
  return healthy.length > 0 ? healthy : keys;
}

export function redactOpenRouterSecrets(text: string, keys: OpenRouterKeyRecord[]): string {
  let out = text;
  for (const row of keys) {
    if (row.key) out = out.split(row.key).join('[redacted]');
  }
  return out;
}

export function openRouterExhaustedError(
  status: number,
  sources: string[],
  detail?: string,
): Error {
  const tried = sources.length > 0 ? sources.join(', ') : 'none';
  const suffix = detail ? `: ${detail}` : '';
  return new Error(`OpenRouter ${status}: all configured keys failed (tried: ${tried})${suffix}`);
}

export async function executeWithOpenRouterKeys<T extends OpenRouterPosted>(
  keys: OpenRouterKeyRecord[],
  attempt: (key: OpenRouterKeyRecord) => Promise<T>,
  options: {
    now?: () => number;
    cooldownMs?: number;
    log?: (msg: string) => void;
  } = {},
): Promise<T> {
  if (keys.length === 0) {
    throw new Error('OpenRouter API key is not configured');
  }

  const now = options.now ?? Date.now;
  const cooldownMs = options.cooldownMs ?? OPENROUTER_KEY_COOLDOWN_MS;
  const log = options.log ?? ((msg: string) => console.log(msg));
  const ordered = orderOpenRouterKeys(keys, now());
  const tried: string[] = [];
  let lastFailover: T | null = null;

  for (const row of ordered) {
    tried.push(row.source);
    const posted = await attempt(row);
    if (posted.ok) {
      clearOpenRouterKeyCooldown(row.key);
      return posted;
    }
    if (OPENROUTER_FAILOVER_STATUSES.has(posted.status)) {
      markOpenRouterKeyCooldown(row.key, now(), cooldownMs);
      lastFailover = posted;
      log(`OpenRouter ${posted.status} on key source ${row.source} — trying next configured key`);
      continue;
    }
    return posted;
  }

  const status = lastFailover?.status ?? 402;
  const rawDetail = lastFailover
    ? String(
      (lastFailover.json as { error?: { message?: string } } | null)?.error?.message ||
        lastFailover.text.substring(0, 400),
    )
    : '';
  throw openRouterExhaustedError(status, tried, redactOpenRouterSecrets(rawDetail, keys) || undefined);
}

/** First healthy key, for callers that still need a single key string. */
export async function getPreferredOpenRouterApiKey(
  supabase: SupabaseClient,
): Promise<string> {
  const keys = await resolveOpenRouterKeys(supabase);
  const ordered = orderOpenRouterKeys(keys);
  return ordered[0].key;
}
