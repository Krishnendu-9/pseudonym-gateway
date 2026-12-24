// Every environment variable reaches the setting it is meant for. All the
// values differ, so handing one variable to another's setting fails here
// (main.ts itself is wiring with no tests).

import { describe, expect, it } from 'vitest';
import { loadEnv } from '../../../src/config/env.js';
import {
  allowValuesWarning,
  baseUrlWarning,
  chatProvider,
  clientTokenRefusal,
  clientTokenWarning,
  DETECTION_MAX_QUEUE_DEFAULT,
  DETECTION_TIMEOUT_MS_DEFAULT,
  detectionOptions,
  metricsWarning,
  modelNameWarning,
  nameOptions,
  policy,
  policySummary,
  providerConfig,
  serverConfig,
} from '../../../src/config/wiring.js';
import { GEMINI_PROFILE } from '../../../src/providers/gemini.js';

const env = loadEnv({
  LOG_LEVEL: 'warn',
  PSEUDONYM_MODEL: 'qwen3:8b',
  PSEUDONYM_PROVIDER_BASE_URL: 'https://ollama.example/v1',
  PSEUDONYM_PROVIDER_API_KEY: 'key',
  PSEUDONYM_PROVIDER_TIMEOUT_MS: '1001',
  PSEUDONYM_MAX_BODY_BYTES: '1002',
  PSEUDONYM_MAX_RESPONSE_BYTES: '1003',
  PSEUDONYM_MAX_STREAM_BYTES: '1004',
  PSEUDONYM_RESTORE_IN_UNSAFE_REGIONS: 'true',
  PSEUDONYM_PLACEHOLDER_INSTRUCTION: 'false',
  PSEUDONYM_NAMES_TIMEOUT_MS: '1005',
  PSEUDONYM_NAMES_MAX_QUEUE: '1006',
  PSEUDONYM_DETECTION_WORKERS: '7',
  PSEUDONYM_DETECTION_MAX_QUEUE: '1007',
  PSEUDONYM_DETECTION_TIMEOUT_MS: '1008',
});

describe('providerConfig', () => {
  it('takes each setting from its own variable', () => {
    expect(providerConfig(env)).toEqual({
      baseUrl: 'https://ollama.example/v1',
      model: 'qwen3:8b',
      apiKey: 'key',
      timeoutMs: 1001,
      maxResponseBytes: 1003,
      maxStreamBytes: 1004,
    });
  });

  it('has no API key when none is set', () => {
    expect(providerConfig(loadEnv({ PSEUDONYM_MODEL: 'qwen3:8b' })).apiKey).toBeUndefined();
  });

  it("gemini: Gemini's base URL by default, and the key", () => {
    const gemini = loadEnv({
      PSEUDONYM_PROVIDER: 'gemini',
      PSEUDONYM_MODEL: 'gemini-model',
      PSEUDONYM_PROVIDER_API_KEY: 'gemini-key',
    });
    expect(providerConfig(gemini)).toMatchObject({
      baseUrl: 'https://generativelanguage.googleapis.com/v1beta/openai/',
      model: 'gemini-model',
      apiKey: 'gemini-key',
    });
  });
});

describe('chatProvider', () => {
  it("ollama by default, with Ollama's profile", () => {
    expect(chatProvider(loadEnv({ PSEUDONYM_MODEL: 'qwen3:8b' })).profile.name).toBe('ollama');
  });

  it("gemini: Gemini's profile", () => {
    const gemini = loadEnv({
      PSEUDONYM_PROVIDER: 'gemini',
      PSEUDONYM_MODEL: 'gemini-model',
      PSEUDONYM_PROVIDER_API_KEY: 'gemini-key',
    });
    expect(chatProvider(gemini).profile.name).toBe('gemini');
  });
});

describe('serverConfig', () => {
  it('takes each setting from its own variable', () => {
    // providerName added with option 3 and 4b (ADR-041 section 16); Ollama
    // has no measured refusals, so there is no `refusals` key.
    expect(serverConfig(env)).toEqual({
      model: 'qwen3:8b',
      providerName: 'ollama',
      bodyLimit: 1002,
      restoreInUnsafeRegions: true,
      placeholderInstruction: false,
      logLevel: 'warn',
      detection: { workers: 7, maxQueue: 1007, timeoutMs: 1008 },
    });
  });

  it('keeps the two switches apart the other way round too', () => {
    const config = serverConfig(
      loadEnv({
        PSEUDONYM_MODEL: 'qwen3:8b',
        PSEUDONYM_RESTORE_IN_UNSAFE_REGIONS: 'false',
        PSEUDONYM_PLACEHOLDER_INSTRUCTION: 'true',
      }),
    );
    expect([config.restoreInUnsafeRegions, config.placeholderInstruction]).toEqual([false, true]);
  });

  it('takes the gateway token from its own variable, never the provider key (ADR-052)', () => {
    const token = 'gateway-token-0123456789abcdefghij';
    const config = serverConfig(
      loadEnv({
        PSEUDONYM_MODEL: 'qwen3:8b',
        PSEUDONYM_PROVIDER_API_KEY: 'provider-key-0123456789abcdefghij',
        PSEUDONYM_GATEWAY_TOKEN: token,
      }),
    );
    expect(config.gatewayToken).toBe(token);
  });
});

describe('detectionOptions (ADR-061)', () => {
  const bare = loadEnv({ PSEUDONYM_MODEL: 'qwen3:8b' });

  it('defaults: CPUs minus one (1 to 4) threads, a queue of 64, 30 s', () => {
    expect([1, 3, 12].map((cpus) => detectionOptions(bare, cpus))).toEqual([
      { workers: 1, maxQueue: 64, timeoutMs: 30_000 },
      { workers: 2, maxQueue: 64, timeoutMs: 30_000 },
      { workers: 4, maxQueue: 64, timeoutMs: 30_000 },
    ]);
    expect([DETECTION_MAX_QUEUE_DEFAULT, DETECTION_TIMEOUT_MS_DEFAULT]).toEqual([64, 30_000]);
  });

  it("without a CPU count, this machine's", () => {
    expect(detectionOptions(bare).workers).toBeGreaterThanOrEqual(1);
  });

  it('serverConfig always sets it: every started gateway uses the pool', () => {
    expect(serverConfig(bare).detection).toEqual(detectionOptions(bare));
  });
});

describe('clientTokenWarning (ADR-052)', () => {
  const WARNING =
    'PSEUDONYM_GATEWAY_TOKEN is unset and HOST "0.0.0.0" is not a loopback address: ' +
    "anyone who can reach the port can send requests with the provider's key";

  it('warns with no token on an address others may reach, naming HOST', () => {
    expect(clientTokenWarning(loadEnv({ PSEUDONYM_MODEL: 'm', HOST: '0.0.0.0' }))).toBe(WARNING);
  });

  it('no warning with a token, or on loopback (the default)', () => {
    const token = 'gateway-token-0123456789abcdefghij';
    expect(
      clientTokenWarning(
        loadEnv({ PSEUDONYM_MODEL: 'm', HOST: '0.0.0.0', PSEUDONYM_GATEWAY_TOKEN: token }),
      ),
    ).toBeUndefined();
    expect(clientTokenWarning(loadEnv({ PSEUDONYM_MODEL: 'm' }))).toBeUndefined();
    expect(clientTokenWarning(loadEnv({ PSEUDONYM_MODEL: 'm', HOST: '::1' }))).toBeUndefined();
  });
});

describe('clientTokenRefusal (ADR-052 amendment)', () => {
  const token = 'gateway-token-0123456789abcdefghij';
  const refusal = (env: Record<string, string>) =>
    clientTokenRefusal(loadEnv({ PSEUDONYM_MODEL: 'm', ...env }));

  it('refuses no token on an address others may reach, naming HOST and both fixes', () => {
    for (const host of ['0.0.0.0', '192.168.1.20', '::', 'gateway.internal']) {
      expect(refusal({ HOST: host })).toBe(
        `PSEUDONYM_GATEWAY_TOKEN is unset and HOST ${JSON.stringify(host)} is not a ` +
          'loopback address: set PSEUDONYM_GATEWAY_TOKEN (at least 32 characters), or set ' +
          'PSEUDONYM_ALLOW_NO_TOKEN=true to serve anyone who can reach the port',
      );
    }
  });

  it('starts with a token', () => {
    expect(refusal({ HOST: '0.0.0.0', PSEUDONYM_GATEWAY_TOKEN: token })).toBeUndefined();
  });

  it('starts with the opt-out, and the warning is still printed', () => {
    const env = { HOST: '0.0.0.0', PSEUDONYM_ALLOW_NO_TOKEN: 'true' };
    expect(refusal(env)).toBeUndefined();
    expect(clientTokenWarning(loadEnv({ PSEUDONYM_MODEL: 'm', ...env }))).toBeDefined();
  });

  it('only "true" opts out: "false" still refuses', () => {
    expect(refusal({ HOST: '0.0.0.0', PSEUDONYM_ALLOW_NO_TOKEN: 'false' })).toBeDefined();
  });

  it('starts on loopback without a token, as before (the default HOST included)', () => {
    expect(refusal({})).toBeUndefined();
    for (const host of ['127.0.0.1', '127.0.0.2', 'localhost', '::1']) {
      expect([host, refusal({ HOST: host })]).toEqual([host, undefined]);
    }
  });

  it('never prints the token, whatever else is set', () => {
    const text = String(refusal({ HOST: '0.0.0.0' }));
    expect(text).not.toContain(token);
  });
});

// ADR-041 section 16: K1 (exact provider, exact model) and decision B.
describe('refusals and the models/ warning', () => {
  const gemini = (model: string) =>
    loadEnv({
      PSEUDONYM_PROVIDER: 'gemini',
      PSEUDONYM_MODEL: model,
      PSEUDONYM_PROVIDER_API_KEY: 'gemini-key',
    });

  it("gemini with the measured model: Gemini's entries for it, and no warning", () => {
    const config = serverConfig(gemini('gemini-3.5-flash-lite'));
    expect(config.providerName).toBe('gemini');
    expect(config.refusals).toBe(GEMINI_PROFILE.refusals!['gemini-3.5-flash-lite']);
    expect(modelNameWarning(gemini('gemini-3.5-flash-lite'))).toBeUndefined();
  });

  it('the model name must match exactly: case and a models/ prefix both miss', () => {
    for (const model of [
      'Gemini-3.5-Flash-Lite',
      'models/gemini-3.5-flash-lite',
      'gemini-3.5-flash',
    ]) {
      expect([model, serverConfig(gemini(model)).refusals]).toEqual([model, undefined]);
    }
  });

  it('the same model name under another provider gets nothing (the provider is part of the key)', () => {
    const ollama = loadEnv({ PSEUDONYM_MODEL: 'gemini-3.5-flash-lite' });
    expect(serverConfig(ollama).refusals).toBeUndefined();
    expect(modelNameWarning(ollama)).toBeUndefined();
  });

  it('a model name that is a built-in object property is not an entry', () => {
    for (const model of ['constructor', 'toString', '__proto__', 'hasOwnProperty']) {
      expect([model, serverConfig(gemini(model)).refusals]).toEqual([model, undefined]);
    }
  });

  it('warns when the model differs only by a leading models/, either way round, naming both', () => {
    const warning = modelNameWarning(gemini('models/gemini-3.5-flash-lite'));
    expect(warning).toBe(
      'PSEUDONYM_MODEL "models/gemini-3.5-flash-lite" differs only by a leading "models/" from ' +
        '"gemini-3.5-flash-lite", which the gemini profile has measured refusals for; ' +
        'requests for this model are not checked against them before sending',
    );
    expect(modelNameWarning(gemini('gemini-3.5-flash'))).toBeUndefined();
    expect(modelNameWarning(gemini('models/gemini-3.5-flash'))).toBeUndefined();
    expect(modelNameWarning(gemini('models/models/gemini-3.5-flash-lite'))).toBeUndefined();
  });
});

// ADR-041 section 16, amendment item 3.
describe('baseUrlWarning', () => {
  const WARNING =
    'PSEUDONYM_PROVIDER_BASE_URL is a plain http:// loopback address and ' +
    'PSEUDONYM_PROVIDER_API_KEY is set: the key is sent unencrypted, in the ' +
    'Authorization header, to a local address';

  it("warns with a key and a loopback plain-HTTP URL, Ollama's default included", () => {
    const base = { PSEUDONYM_MODEL: 'qwen3:8b', PSEUDONYM_PROVIDER_API_KEY: 'key' };
    expect(baseUrlWarning(loadEnv(base))).toBe(WARNING);
    for (const url of ['http://127.0.0.1:11434/v1', 'http://[::1]:8080/v1']) {
      const env = loadEnv({ ...base, PSEUDONYM_PROVIDER_BASE_URL: url });
      expect([url, baseUrlWarning(env)]).toEqual([url, WARNING]);
    }
  });

  it('never prints the URL, its host, user name or password', () => {
    const env = loadEnv({
      PSEUDONYM_MODEL: 'qwen3:8b',
      PSEUDONYM_PROVIDER_API_KEY: 'key',
      PSEUDONYM_PROVIDER_BASE_URL: 'http://canary-user:canary-pass@127.0.0.1:11434/v1',
    });
    const warning = baseUrlWarning(env) ?? '';
    expect(warning).toBe(WARNING);
    for (const part of ['canary-user', 'canary-pass', '127.0.0.1', '11434']) {
      expect([part, warning.includes(part)]).toEqual([part, false]);
    }
  });

  it('no warning without a key, or over HTTPS', () => {
    expect(baseUrlWarning(loadEnv({ PSEUDONYM_MODEL: 'qwen3:8b' }))).toBeUndefined();
    const gemini = loadEnv({
      PSEUDONYM_PROVIDER: 'gemini',
      PSEUDONYM_MODEL: 'gemini-model',
      PSEUDONYM_PROVIDER_API_KEY: 'gemini-key',
    });
    expect(baseUrlWarning(gemini)).toBeUndefined();
    expect(baseUrlWarning(env)).toBeUndefined();
  });
});

describe('nameOptions', () => {
  it('takes the timeout and the queue from their own variables', () => {
    expect(nameOptions(env)).toEqual({ timeoutMs: 1005, maxQueue: 1006 });
  });

  it('defaults to 202 s and 8 waiting (ADR-037, step 4b), applied here, not in the parsed configuration', () => {
    const plain = loadEnv({ PSEUDONYM_MODEL: 'qwen3:8b' });
    expect('PSEUDONYM_NAMES_TIMEOUT_MS' in plain).toBe(false);
    expect('PSEUDONYM_NAMES_MAX_QUEUE' in plain).toBe(false);
    expect(nameOptions(plain)).toEqual({ timeoutMs: 202_000, maxQueue: 8 });
  });

  it('accepts a queue of 0 (no request waits), not a timeout of 0', () => {
    const base = { PSEUDONYM_MODEL: 'qwen3:8b' };
    expect(nameOptions(loadEnv({ ...base, PSEUDONYM_NAMES_MAX_QUEUE: '0' })).maxQueue).toBe(0);
    expect(() => loadEnv({ ...base, PSEUDONYM_NAMES_TIMEOUT_MS: '0' })).toThrow(
      'Invalid environment variables: PSEUDONYM_NAMES_TIMEOUT_MS',
    );
    expect(() => loadEnv({ ...base, PSEUDONYM_NAMES_MAX_QUEUE: '-1' })).toThrow(
      'Invalid environment variables: PSEUDONYM_NAMES_MAX_QUEUE',
    );
  });
});

describe('policy and policySummary (ADR-057)', () => {
  const withPolicy = (vars: Record<string, string>) =>
    loadEnv({ PSEUDONYM_MODEL: 'qwen3:8b', ...vars });

  it('neither variable set: no policy in the server configuration, no summary', () => {
    expect([policy(env), 'policy' in serverConfig(env), policySummary(env)]).toEqual([
      undefined,
      false,
      undefined,
    ]);
  });

  it('reaches the server: blocked and allowed types, and allowed values by value key', () => {
    const config = serverConfig(
      withPolicy({
        PSEUDONYM_POLICY: 'AADHAAR:block,IP:allow',
        PSEUDONYM_ALLOW_VALUES: 'PHONE:+91 80 1234 5678',
      }),
    );
    expect([
      [...(config.policy?.block ?? [])],
      [...(config.policy?.allow ?? [])],
      config.policy?.allowValues.get('PHONE')?.has('+918012345678'),
    ]).toEqual([['AADHAAR'], ['IP'], true]);
  });

  it('either variable alone is enough', () => {
    expect([
      policy(withPolicy({ PSEUDONYM_POLICY: 'IP:allow' }))?.allowValues.size,
      policy(withPolicy({ PSEUDONYM_ALLOW_VALUES: 'EMAIL:support@example.com' }))?.allow.size,
    ]).toEqual([0, 0]);
  });

  it('summarises types and counts, never a value', () => {
    const summary = policySummary(
      withPolicy({
        PSEUDONYM_POLICY: 'CARD:block,AADHAAR:block,IP:allow',
        PSEUDONYM_ALLOW_VALUES:
          'EMAIL:canary@example.com,EMAIL:CANARY@example.com,EMAIL:other@example.com,PHONE:+918012345678',
      }),
    );
    expect(summary).toBe(
      'blocked (refused, never sent): CARD, AADHAAR; allowed (sent as written): IP; ' +
        'allowed values: EMAIL 2, PHONE 1',
    );
    expect([summary?.includes('canary'), summary?.includes('8012345678')]).toEqual([false, false]);
  });

  it('only redact listed, or an empty variable: no summary', () => {
    expect([
      policySummary(withPolicy({ PSEUDONYM_POLICY: 'EMAIL:redact' })),
      policySummary(withPolicy({ PSEUDONYM_ALLOW_VALUES: '' })),
    ]).toEqual([undefined, undefined]);
  });
});

describe('allowValuesWarning (ADR-057 amendment)', () => {
  const withValues = (values: string) =>
    loadEnv({ PSEUDONYM_MODEL: 'qwen3:8b', PSEUDONYM_ALLOW_VALUES: values });

  it('no allowed values, or every one could match: no warning', () => {
    expect([
      allowValuesWarning(env),
      allowValuesWarning(withValues('EMAIL:support@example.com,PHONE:+91 80 1234 5678')),
    ]).toEqual([undefined, undefined]);
  });

  it('names the types and how many never match, never a value', () => {
    const warning = allowValuesWarning(
      withValues(
        'PHONE:12345,EMAIL:canary.example.com,EMAIL:support@example.com,PHONE:99999,EMAIL:nope',
      ),
    );
    expect(warning).toBe(
      'PSEUDONYM_ALLOW_VALUES has values never detected as the type they are listed under ' +
        '(PHONE 2, EMAIL 2): they never match, and are redacted as usual',
    );
    expect([warning?.includes('12345'), warning?.includes('canary')]).toEqual([false, false]);
  });
});

describe('rate limit (ADR-066)', () => {
  it('reaches the server only when set', () => {
    const limited = loadEnv({ PSEUDONYM_MODEL: 'qwen3:8b', PSEUDONYM_RATE_LIMIT_PER_MINUTE: '30' });
    expect([
      'rateLimitPerMinute' in serverConfig(env),
      serverConfig(limited).rateLimitPerMinute,
    ]).toEqual([false, 30]);
  });
});

describe('metrics (ADR-058)', () => {
  const TOKEN = 'gateway-token-0123456789abcdefghij';
  const metricsEnv = (vars: Record<string, string>) =>
    loadEnv({ PSEUDONYM_MODEL: 'qwen3:8b', PSEUDONYM_METRICS: 'true', ...vars });

  it('reaches the server only when switched on', () => {
    expect([
      'metrics' in serverConfig(env),
      serverConfig(metricsEnv({})).metrics,
      'metrics' in serverConfig(metricsEnv({ PSEUDONYM_METRICS: 'false' })),
    ]).toEqual([false, true, false]);
  });

  it('warns with metrics on, no token, off loopback, naming HOST', () => {
    expect(metricsWarning(metricsEnv({ HOST: '0.0.0.0' }))).toBe(
      'PSEUDONYM_METRICS=true and PSEUDONYM_GATEWAY_TOKEN is unset on HOST "0.0.0.0": ' +
        'anyone who can reach the port can read the request counts per type at /metrics',
    );
  });

  it('no warning with metrics off, with a token, or on loopback', () => {
    expect([
      metricsWarning(metricsEnv({ HOST: '0.0.0.0', PSEUDONYM_METRICS: 'false' })),
      metricsWarning(metricsEnv({ HOST: '0.0.0.0', PSEUDONYM_GATEWAY_TOKEN: TOKEN })),
      metricsWarning(metricsEnv({})),
    ]).toEqual([undefined, undefined, undefined]);
  });
});
