import {
  collectEnvOpenRouterKeys,
  executeWithOpenRouterKeys,
  OPENROUTER_KEY_COOLDOWN_MS,
  orderOpenRouterKeys,
  redactOpenRouterSecrets,
  resetOpenRouterKeyState,
  resolveOpenRouterKeys,
  type EnvReader,
  type OpenRouterPosted,
} from './openrouter-keys.ts';
import { callOpenRouterChat } from './openrouter.ts';

function envMap(values: Record<string, string>): EnvReader {
  return {
    get(name: string) {
      return values[name];
    },
  };
}

function jsonResponse(status: number, body: unknown): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'Content-Type': 'application/json' },
  });
}

function posted(status: number, ok = status >= 200 && status < 300): OpenRouterPosted {
  return {
    ok,
    status,
    json: ok ? { choices: [{ message: { content: 'ok' } }] } : { error: { message: `status ${status}` } },
    text: ok ? 'ok' : `status ${status}`,
  };
}

Deno.test('collectEnvOpenRouterKeys keeps priority order and drops duplicate values', () => {
  const keys = collectEnvOpenRouterKeys(envMap({
    OPENROUTER_API_KEY: 'key-primary',
    OPENROUTER_FALLBACK_API_KEY: 'key-fallback',
    OPENROUTER_FALLBACK_API_KEYS: 'key-fallback, key-listed, key-primary',
    SYNGENTA_ID_OCR_OPENROUTER_API_KEY: 'key-syngenta',
  }));
  if (JSON.stringify(keys.map((row) => row.source)) !== JSON.stringify([
    'primary',
    'fallback_1',
    'fallback_2',
    'syngenta',
  ])) {
    throw new Error(`unexpected sources: ${keys.map((row) => row.source).join(',')}`);
  }
  if (keys.map((row) => row.key).join(',') !== 'key-primary,key-fallback,key-listed,key-syngenta') {
    throw new Error('duplicate keys were not removed');
  }
});

Deno.test('resolveOpenRouterKeys appends runtime secret when it is unique', async () => {
  resetOpenRouterKeyState();
  const keys = await resolveOpenRouterKeys(null, {
    env: envMap({ OPENROUTER_API_KEY: 'key-primary' }),
    loadRuntimeSecret: async () => 'key-runtime',
    useCache: false,
  });
  if (keys.map((row) => row.source).join(',') !== 'primary,runtime_secret') {
    throw new Error(`unexpected sources ${keys.map((row) => row.source).join(',')}`);
  }
});

Deno.test('single key happy path returns the OpenRouter success body', async () => {
  resetOpenRouterKeyState();
  const keys = collectEnvOpenRouterKeys(envMap({ OPENROUTER_API_KEY: 'only-key' }));
  const seen: string[] = [];
  const result = await executeWithOpenRouterKeys(keys, async (row) => {
    seen.push(row.source);
    return posted(200);
  });
  if (!result.ok || seen.join(',') !== 'primary') {
    throw new Error('happy path did not use the single primary key');
  }
});

Deno.test('HTTP 402 fails over to the next key', async () => {
  resetOpenRouterKeyState();
  const keys = collectEnvOpenRouterKeys(envMap({
    OPENROUTER_API_KEY: 'empty-key',
    OPENROUTER_FALLBACK_API_KEY: 'funded-key',
  }));
  const seen: string[] = [];
  const result = await executeWithOpenRouterKeys(keys, async (row) => {
    seen.push(row.source);
    return row.source === 'primary' ? posted(402, false) : posted(200);
  });
  if (!result.ok || seen.join(',') !== 'primary,fallback_1') {
    throw new Error(`402 failover did not reach fallback: ${seen.join(',')}`);
  }
});

Deno.test('HTTP 401 and 403 also fail over without logging key material', async () => {
  resetOpenRouterKeyState();
  const keys = collectEnvOpenRouterKeys(envMap({
    OPENROUTER_API_KEY: 'revoked-key',
    OPENROUTER_FALLBACK_API_KEY: 'good-key',
  }));
  const logs: string[] = [];
  const result = await executeWithOpenRouterKeys(
    keys,
    async (row) => row.source === 'primary' ? posted(401, false) : posted(200),
    { log: (msg) => logs.push(msg) },
  );
  if (!result.ok) throw new Error('401 did not fail over');
  const joined = logs.join('\n');
  if (joined.includes('revoked-key') || joined.includes('good-key')) {
    throw new Error('log leaked a raw API key');
  }
  if (!joined.includes('primary')) throw new Error('log omitted the safe source label');
});

Deno.test('all exhausted keys throw a source-only error', async () => {
  resetOpenRouterKeyState();
  const keys = collectEnvOpenRouterKeys(envMap({
    OPENROUTER_API_KEY: 'empty-a',
    OPENROUTER_FALLBACK_API_KEY: 'empty-b',
  }));
  let thrown: Error | null = null;
  try {
    await executeWithOpenRouterKeys(keys, async () => posted(402, false));
  } catch (err) {
    thrown = err as Error;
  }
  if (!thrown) throw new Error('expected exhausted keys to throw');
  if (!thrown.message.includes('tried: primary, fallback_1')) {
    throw new Error(`unexpected error: ${thrown.message}`);
  }
  if (thrown.message.includes('empty-a') || thrown.message.includes('empty-b')) {
    throw new Error('exhausted error leaked a raw API key');
  }
});

Deno.test('402 cooldown skips the empty key until the TTL expires', async () => {
  resetOpenRouterKeyState();
  const keys = collectEnvOpenRouterKeys(envMap({
    OPENROUTER_API_KEY: 'empty-key',
    OPENROUTER_FALLBACK_API_KEY: 'funded-key',
  }));
  let now = 1_000_000;
  const firstSeen: string[] = [];
  await executeWithOpenRouterKeys(
    keys,
    async (row) => {
      firstSeen.push(row.source);
      return row.source === 'primary' ? posted(402, false) : posted(200);
    },
    { now: () => now },
  );

  const secondSeen: string[] = [];
  await executeWithOpenRouterKeys(
    keys,
    async (row) => {
      secondSeen.push(row.source);
      return posted(200);
    },
    { now: () => now + 1_000 },
  );
  if (secondSeen.join(',') !== 'fallback_1') {
    throw new Error(`cooldown did not skip primary: ${secondSeen.join(',')}`);
  }

  now += OPENROUTER_KEY_COOLDOWN_MS + 1;
  const recovered = orderOpenRouterKeys(keys, now);
  if (recovered.map((row) => row.source).join(',') !== 'primary,fallback_1') {
    throw new Error('primary key did not recover after TTL');
  }
});

Deno.test('callOpenRouterChat retries the next key after HTTP 402', async () => {
  resetOpenRouterKeyState();
  const originalFetch = globalThis.fetch;
  const originalGet = Deno.env.get.bind(Deno.env);
  const env: Record<string, string> = {
    OPENROUTER_API_KEY: 'chat-empty',
    OPENROUTER_FALLBACK_API_KEY: 'chat-funded',
  };
  Deno.env.get = ((name: string) => env[name] ?? originalGet(name)) as typeof Deno.env.get;

  const authHeaders: string[] = [];
  globalThis.fetch = (async (_input: RequestInfo | URL, init?: RequestInit) => {
    const headers = new Headers(init?.headers);
    const auth = headers.get('Authorization') ?? '';
    authHeaders.push(auth);
    if (auth.includes('chat-empty')) {
      return jsonResponse(402, { error: { message: 'This request requires more credits' } });
    }
    return jsonResponse(200, {
      model: 'google/gemini-3.8-flash',
      choices: [{ message: { content: '{"ok":true}' } }],
    });
  }) as typeof fetch;

  try {
    const supabase = {
      rpc: async () => ({ data: null, error: { message: 'unused' } }),
    };
    const result = await callOpenRouterChat(supabase as never, {
      model: 'google/gemini-3.8-flash',
      messages: [{ role: 'user', content: 'read receipt' }],
    });
    if (result.text !== '{"ok":true}') {
      throw new Error(`unexpected chat text ${result.text}`);
    }
    if (authHeaders.length !== 2) {
      throw new Error(`expected two OpenRouter calls, got ${authHeaders.length}`);
    }
  } finally {
    globalThis.fetch = originalFetch;
    Deno.env.get = originalGet;
    resetOpenRouterKeyState();
  }
});

Deno.test('redactOpenRouterSecrets strips key values from error text', () => {
  const redacted = redactOpenRouterSecrets('bad key-secret-value here', [
    { source: 'primary', key: 'key-secret-value' },
  ]);
  if (redacted.includes('key-secret-value') || !redacted.includes('[redacted]')) {
    throw new Error('failed to redact key material');
  }
});
