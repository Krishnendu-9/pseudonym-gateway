import { describe, expect, it } from 'vitest';
import {
  isLoopbackHost,
  isLoopbackListenHost,
  loadEnv,
  PROVIDER_BASE_URL_DEFAULTS,
} from '../../../src/config/env.js';

const REQUIRED = { PSEUDONYM_MODEL: 'qwen3:8b' };

describe('loadEnv', () => {
  it('applies defaults when only the model is set', () => {
    expect(loadEnv(REQUIRED)).toEqual({
      NODE_ENV: 'development',
      PSEUDONYM_DISABLE_HARDENING: false,
      HOST: '127.0.0.1',
      PORT: 3000,
      LOG_LEVEL: 'info',
      PSEUDONYM_PROVIDER: 'ollama',
      PSEUDONYM_MODEL: 'qwen3:8b',
      PSEUDONYM_PROVIDER_BASE_URL: 'http://localhost:11434/v1',
      PSEUDONYM_PROVIDER_TIMEOUT_MS: 120_000,
      PSEUDONYM_MAX_BODY_BYTES: 262_144,
      PSEUDONYM_MAX_RESPONSE_BYTES: 1_048_576,
      PSEUDONYM_MAX_STREAM_BYTES: 33_554_432,
      PSEUDONYM_RESTORE_IN_UNSAFE_REGIONS: false,
      PSEUDONYM_PLACEHOLDER_INSTRUCTION: false,
      PSEUDONYM_METRICS: false,
      PSEUDONYM_ALLOW_NO_TOKEN: false,
    });
  });

  it('parses and coerces explicit values', () => {
    const env = loadEnv({
      ...REQUIRED,
      NODE_ENV: 'production',
      HOST: '0.0.0.0',
      PORT: '8080',
      LOG_LEVEL: 'debug',
      PSEUDONYM_PROVIDER_BASE_URL: 'https://ollama.example/v1',
      PSEUDONYM_PROVIDER_API_KEY: 'key',
      PSEUDONYM_PROVIDER_TIMEOUT_MS: '5000',
      PSEUDONYM_MAX_BODY_BYTES: '1024',
      PSEUDONYM_MAX_RESPONSE_BYTES: '2048',
      PSEUDONYM_MAX_STREAM_BYTES: '4096',
      PSEUDONYM_RESTORE_IN_UNSAFE_REGIONS: 'true',
      PSEUDONYM_PLACEHOLDER_INSTRUCTION: 'true',
      PSEUDONYM_DISABLE_HARDENING: 'true',
    });
    expect(env).toMatchObject({
      NODE_ENV: 'production',
      PSEUDONYM_DISABLE_HARDENING: true,
      HOST: '0.0.0.0',
      PORT: 8080,
      LOG_LEVEL: 'debug',
      PSEUDONYM_PROVIDER_BASE_URL: 'https://ollama.example/v1',
      PSEUDONYM_PROVIDER_API_KEY: 'key',
      PSEUDONYM_PROVIDER_TIMEOUT_MS: 5000,
      PSEUDONYM_MAX_BODY_BYTES: 1024,
      PSEUDONYM_MAX_RESPONSE_BYTES: 2048,
      PSEUDONYM_MAX_STREAM_BYTES: 4096,
      PSEUDONYM_RESTORE_IN_UNSAFE_REGIONS: true,
      PSEUDONYM_PLACEHOLDER_INSTRUCTION: true,
    });
  });

  describe('gemini (ADR-041 section 16, decision A)', () => {
    const GEMINI = { ...REQUIRED, PSEUDONYM_PROVIDER: 'gemini', PSEUDONYM_PROVIDER_API_KEY: 'key' };

    it("is accepted, with Gemini's own base URL by default", () => {
      expect(loadEnv(GEMINI)).toMatchObject({
        PSEUDONYM_PROVIDER: 'gemini',
        PSEUDONYM_PROVIDER_BASE_URL: 'https://generativelanguage.googleapis.com/v1beta/openai/',
        PSEUDONYM_PROVIDER_API_KEY: 'key',
      });
    });

    it('keeps a base URL that is set', () => {
      const env = loadEnv({ ...GEMINI, PSEUDONYM_PROVIDER_BASE_URL: 'https://proxy.example/v1' });
      expect(env.PSEUDONYM_PROVIDER_BASE_URL).toBe('https://proxy.example/v1');
    });

    it('refuses to start without a key, naming only the variable', () => {
      expect(() =>
        loadEnv({
          PSEUDONYM_PROVIDER: 'gemini',
          PSEUDONYM_MODEL: 'canary-model-name',
          PSEUDONYM_PROVIDER_BASE_URL: 'https://canary.example/v1',
        }),
      ).toThrow(/^Invalid environment variables: PSEUDONYM_PROVIDER_API_KEY$/);
    });

    it('an empty key is refused once, not twice', () => {
      expect(() => loadEnv({ ...GEMINI, PSEUDONYM_PROVIDER_API_KEY: '' })).toThrow(
        /^Invalid environment variables: PSEUDONYM_PROVIDER_API_KEY$/,
      );
    });

    it('a missing key is listed beside other wrong variables, not hidden by them', () => {
      expect(() => loadEnv({ PSEUDONYM_PROVIDER: 'gemini', PORT: 'x' })).toThrow(
        /^Invalid environment variables: PORT, PSEUDONYM_MODEL, PSEUDONYM_PROVIDER_API_KEY$/,
      );
    });
  });

  // ADR-041 section 16, amendment item 3: a credential must not cross a
  // network in clear. Keyed to the key, not the provider.
  describe('a plain-HTTP base URL while a key is set', () => {
    const OFF_MACHINE = [
      'http://ollama.example/v1',
      'http://10.0.0.5:11434/v1',
      'http://host.docker.internal:11434/v1',
      'http://0.0.0.0:11434/v1',
      'http://192.0.2.10/v1',
      // Names that merely resolve to loopback, and an IPv4-mapped address.
      'http://127.0.0.1.nip.io/v1',
      'http://localhost./v1',
      'http://[::ffff:127.0.0.1]:11434/v1',
      'http://[2001:db8::1]/v1',
    ];
    const LOOPBACK = [
      'http://localhost:11434/v1',
      'http://LOCALHOST/v1',
      'http://127.0.0.1:11434/v1',
      'http://127.255.255.254/v1',
      // Read by the URL parser as 127.0.0.1 and [::1].
      'http://127.1/v1',
      'http://[::1]:8080/v1',
      'http://[0:0:0:0:0:0:0:1]/v1',
    ];
    const withKey = (provider: string, url: string) => ({
      ...REQUIRED,
      PSEUDONYM_PROVIDER: provider,
      PSEUDONYM_PROVIDER_API_KEY: 'key',
      PSEUDONYM_PROVIDER_BASE_URL: url,
    });

    it.each(OFF_MACHINE.flatMap((url) => [['ollama', url] as const, ['gemini', url] as const]))(
      '%s, %s: refuses to start, naming only the variable',
      (provider, url) => {
        expect(() => loadEnv(withKey(provider, url))).toThrow(
          /^Invalid environment variables: PSEUDONYM_PROVIDER_BASE_URL$/,
        );
      },
    );

    it.each(LOOPBACK.flatMap((url) => [['ollama', url] as const, ['gemini', url] as const]))(
      '%s, %s: loopback starts',
      (provider, url) => {
        expect(loadEnv(withKey(provider, url)).PSEUDONYM_PROVIDER_BASE_URL).toBe(url);
      },
    );

    it('HTTPS to any host starts with a key, for either provider', () => {
      for (const provider of ['ollama', 'gemini']) {
        const url = 'https://10.0.0.5:11434/v1';
        expect([provider, loadEnv(withKey(provider, url)).PSEUDONYM_PROVIDER_BASE_URL]).toEqual([
          provider,
          url,
        ]);
      }
    });

    it('with no key, any plain-HTTP URL starts, as before (Ollama unchanged)', () => {
      for (const url of OFF_MACHINE) {
        const env = loadEnv({ ...REQUIRED, PSEUDONYM_PROVIDER_BASE_URL: url });
        expect(env.PSEUDONYM_PROVIDER_BASE_URL).toBe(url);
      }
    });

    it('the error never quotes the URL, its user name or its password', () => {
      const url = 'http://canary-user:canary-pass@proxy.example/v1';
      let message = '';
      try {
        loadEnv(withKey('ollama', url));
      } catch (error) {
        message = (error as Error).message;
      }
      expect(message).toBe('Invalid environment variables: PSEUDONYM_PROVIDER_BASE_URL');
    });

    it('is listed beside other wrong variables, not hidden by them', () => {
      expect(() =>
        loadEnv({ ...withKey('ollama', 'http://ollama.example/v1'), PORT: 'x' }),
      ).toThrow(/^Invalid environment variables: PORT, PSEUDONYM_PROVIDER_BASE_URL$/);
    });

    it('every default URL is HTTPS or loopback, so no default is ever refused', () => {
      for (const [provider, url] of Object.entries(PROVIDER_BASE_URL_DEFAULTS)) {
        const { protocol, hostname } = new URL(url);
        expect([provider, protocol === 'https:' || isLoopbackHost(hostname)]).toEqual([
          provider,
          true,
        ]);
        expect(
          loadEnv({ ...REQUIRED, PSEUDONYM_PROVIDER: provider, PSEUDONYM_PROVIDER_API_KEY: 'key' }),
        ).toBeDefined();
      }
    });
  });

  it('ollama needs no key; an unknown provider is not mistaken for gemini', () => {
    expect(loadEnv(REQUIRED).PSEUDONYM_PROVIDER_API_KEY).toBeUndefined();
    expect(() => loadEnv({ ...REQUIRED, PSEUDONYM_PROVIDER: 'Gemini' })).toThrow(
      /^Invalid environment variables: PSEUDONYM_PROVIDER$/,
    );
  });

  it('requires PSEUDONYM_MODEL', () => {
    expect(() => loadEnv({})).toThrow('Invalid environment variables: PSEUDONYM_MODEL');
  });

  it('accepts the highest TCP port, 65535 (65536 is rejected below)', () => {
    expect(loadEnv({ ...REQUIRED, PORT: '65535' }).PORT).toBe(65535);
  });

  it.each([
    ['NODE_ENV', 'staging'],
    ['PORT', 'not-a-number'],
    ['PORT', '-1'],
    ['PORT', '65536'],
    ['PSEUDONYM_PROVIDER', 'openai'],
    ['PSEUDONYM_PROVIDER_BASE_URL', 'not a url'],
    ['PSEUDONYM_PROVIDER_BASE_URL', 'file:///etc/passwd'],
    ['PSEUDONYM_PROVIDER_TIMEOUT_MS', '0'],
    ['PSEUDONYM_MAX_BODY_BYTES', '1.5'],
    ['PSEUDONYM_MAX_RESPONSE_BYTES', '0'],
    ['PSEUDONYM_MAX_RESPONSE_BYTES', '1MB'],
    ['PSEUDONYM_MAX_STREAM_BYTES', '0'],
    ['PSEUDONYM_MAX_STREAM_BYTES', '32MiB'],
    ['PSEUDONYM_RESTORE_IN_UNSAFE_REGIONS', 'yes'],
    ['PSEUDONYM_PLACEHOLDER_INSTRUCTION', '0'],
    ['PSEUDONYM_DISABLE_HARDENING', 'TRUE'],
    ['PSEUDONYM_DISABLE_HARDENING', '1'],
    // A typo must refuse to start rather than open the gateway (ADR-052 amendment).
    ['PSEUDONYM_ALLOW_NO_TOKEN', 'yes'],
    ['PSEUDONYM_ALLOW_NO_TOKEN', 'TRUE'],
  ])('rejects %s=%s', (name, value) => {
    expect(() => loadEnv({ ...REQUIRED, [name]: value })).toThrow(
      `Invalid environment variables: ${name}`,
    );
  });

  it('never puts a value in the error, only the variable names', () => {
    const secret = 'sk-canary-should-not-appear';
    expect(() =>
      loadEnv({
        PSEUDONYM_PROVIDER_BASE_URL: secret,
        PSEUDONYM_PROVIDER_API_KEY: '',
        PORT: secret,
      }),
    ).toThrow(
      'Invalid environment variables: PORT, PSEUDONYM_MODEL, PSEUDONYM_PROVIDER_BASE_URL, PSEUDONYM_PROVIDER_API_KEY',
    );
  });
});

describe('PSEUDONYM_GATEWAY_TOKEN (ADR-052)', () => {
  const TOKEN_32 = 'abcdefghijklmnopqrstuvwxyz012345';

  it('is unset by default', () => {
    expect(loadEnv(REQUIRED).PSEUDONYM_GATEWAY_TOKEN).toBeUndefined();
  });

  it.each([
    ['32 characters', TOKEN_32],
    ['every b64token character', 'AZaz09-._~+/AZaz09-._~+/AZaz09-._~+/'],
    ['padding at the end', `${TOKEN_32}==`],
  ])('accepts %s', (_name, token) => {
    expect(loadEnv({ ...REQUIRED, PSEUDONYM_GATEWAY_TOKEN: token }).PSEUDONYM_GATEWAY_TOKEN).toBe(
      token,
    );
  });

  it.each([
    ['31 characters', TOKEN_32.slice(1)],
    ['empty', ''],
    ['a space', `${TOKEN_32} x`],
    ['a non-ASCII letter', `${TOKEN_32}é`],
    ['a quote', `${TOKEN_32}"`],
    ['padding in the middle', `${TOKEN_32.slice(0, 16)}=${TOKEN_32.slice(16)}`],
  ])('refuses %s, naming only the variable', (_name, token) => {
    let message = '';
    try {
      loadEnv({ ...REQUIRED, PSEUDONYM_GATEWAY_TOKEN: token });
    } catch (error) {
      message = (error as Error).message;
    }
    expect(message).toBe('Invalid environment variables: PSEUDONYM_GATEWAY_TOKEN');
  });
});

describe('isLoopbackListenHost (ADR-052)', () => {
  /** The first address after 127/8: public, so built here, never typed (bug-log 77). */
  const AFTER_LOOPBACK = [128, 0, 0, 1].join('.');

  it.each(['127.0.0.1', '127.1.2.3', 'localhost', 'LOCALHOST', '::1'])('%s is loopback', (host) => {
    expect(isLoopbackListenHost(host)).toBe(true);
  });

  it.each(['0.0.0.0', '::', '192.168.1.10', AFTER_LOOPBACK, 'example.test', '::ffff:127.0.0.1'])(
    '%s is not',
    (host) => {
      expect(isLoopbackListenHost(host)).toBe(false);
    },
  );
});

describe('PSEUDONYM_POLICY and PSEUDONYM_ALLOW_VALUES (ADR-057)', () => {
  it('unset: neither is in the parsed configuration', () => {
    const env = loadEnv(REQUIRED);
    expect([env.PSEUDONYM_POLICY, env.PSEUDONYM_ALLOW_VALUES]).toEqual([undefined, undefined]);
  });

  it('parses both', () => {
    const env = loadEnv({
      ...REQUIRED,
      PSEUDONYM_POLICY: 'AADHAAR:block,IP:allow',
      PSEUDONYM_ALLOW_VALUES: 'EMAIL:support@example.com',
    });
    expect([env.PSEUDONYM_POLICY, env.PSEUDONYM_ALLOW_VALUES]).toEqual([
      new Map([
        ['AADHAAR', 'block'],
        ['IP', 'allow'],
      ]),
      [['EMAIL', 'support@example.com']],
    ]);
  });

  it.each([
    ['PSEUDONYM_POLICY', 'AADHAAR:refuse'],
    ['PSEUDONYM_POLICY', 'IP:allow,IP:allow'],
    ['PSEUDONYM_ALLOW_VALUES', 'MAIL:support@example.com'],
    ['PSEUDONYM_ALLOW_VALUES', 'EMAIL:'],
  ])('%s=%j refuses to start, naming the variable only', (name, value) => {
    let message = '';
    try {
      loadEnv({ ...REQUIRED, [name]: value });
    } catch (error) {
      message = (error as Error).message;
    }
    expect(message).toBe(`Invalid environment variables: ${name}`);
  });

  it('never repeats an allowed value in the error', () => {
    let message = '';
    try {
      loadEnv({ ...REQUIRED, PSEUDONYM_ALLOW_VALUES: 'EMAIL:canary@example.com,BAD' });
    } catch (error) {
      message = (error as Error).message;
    }
    expect([message.includes('canary'), message.length > 0]).toEqual([false, true]);
  });

  it.each([
    ['PERSON blocked with names off', { PSEUDONYM_POLICY: 'PERSON:block' }, 'PSEUDONYM_POLICY'],
    ['PERSON redacted with names off', { PSEUDONYM_POLICY: 'PERSON:redact' }, 'PSEUDONYM_POLICY'],
    [
      'PERSON allowed with names on (that is names off)',
      { PSEUDONYM_POLICY: 'PERSON:allow', PSEUDONYM_NAMES: 'true' },
      'PSEUDONYM_POLICY',
    ],
    [
      'a PERSON value with names off',
      { PSEUDONYM_ALLOW_VALUES: 'PERSON:Pseudonym Support' },
      'PSEUDONYM_ALLOW_VALUES',
    ],
    [
      'a PERSON value with names set to false',
      { PSEUDONYM_ALLOW_VALUES: 'PERSON:Pseudonym Support', PSEUDONYM_NAMES: 'false' },
      'PSEUDONYM_ALLOW_VALUES',
    ],
  ])('%s refuses to start', (_name, vars, variable) => {
    expect(() => loadEnv({ ...REQUIRED, ...vars })).toThrow(
      new RegExp(`^Invalid environment variables: ${variable}$`),
    );
  });

  it.each([
    ['PERSON blocked', { PSEUDONYM_POLICY: 'PERSON:block' }],
    ['PERSON redacted', { PSEUDONYM_POLICY: 'PERSON:redact' }],
    ['a PERSON value', { PSEUDONYM_ALLOW_VALUES: 'PERSON:Pseudonym Support' }],
  ])('with names on, %s starts', (_name, vars) => {
    expect(() => loadEnv({ ...REQUIRED, PSEUDONYM_NAMES: 'true', ...vars })).not.toThrow();
  });

  it('a wrong policy and another wrong variable are both named', () => {
    expect(() => loadEnv({ ...REQUIRED, PORT: 'x', PSEUDONYM_POLICY: 'PERSON:block,BAD' })).toThrow(
      /^Invalid environment variables: PORT, PSEUDONYM_POLICY$/,
    );
  });
});

describe('PSEUDONYM_RATE_LIMIT_PER_MINUTE (ADR-066)', () => {
  it('unset by default; a positive whole number when set', () => {
    expect([
      'PSEUDONYM_RATE_LIMIT_PER_MINUTE' in loadEnv(REQUIRED),
      loadEnv({ ...REQUIRED, PSEUDONYM_RATE_LIMIT_PER_MINUTE: '120' })
        .PSEUDONYM_RATE_LIMIT_PER_MINUTE,
    ]).toEqual([false, 120]);
  });

  it.each(['0', '-5', '1.5', 'lots', ''])('%j refuses to start, naming the variable', (value) => {
    expect(() => loadEnv({ ...REQUIRED, PSEUDONYM_RATE_LIMIT_PER_MINUTE: value })).toThrow(
      /^Invalid environment variables: PSEUDONYM_RATE_LIMIT_PER_MINUTE$/,
    );
  });
});

describe('PSEUDONYM_METRICS (ADR-058)', () => {
  it('true and false only, off by default', () => {
    expect([
      loadEnv(REQUIRED).PSEUDONYM_METRICS,
      loadEnv({ ...REQUIRED, PSEUDONYM_METRICS: 'true' }).PSEUDONYM_METRICS,
      loadEnv({ ...REQUIRED, PSEUDONYM_METRICS: 'false' }).PSEUDONYM_METRICS,
    ]).toEqual([false, true, false]);
  });

  it.each(['1', 'yes', 'TRUE', ''])('%j refuses to start, naming the variable', (value) => {
    expect(() => loadEnv({ ...REQUIRED, PSEUDONYM_METRICS: value })).toThrow(
      /^Invalid environment variables: PSEUDONYM_METRICS$/,
    );
  });
});

describe('the detection pool settings (ADR-061)', () => {
  it('unset by default (detectionOptions in wiring.ts applies the defaults)', () => {
    const env = loadEnv(REQUIRED);
    expect([
      env.PSEUDONYM_DETECTION_WORKERS,
      env.PSEUDONYM_DETECTION_MAX_QUEUE,
      env.PSEUDONYM_DETECTION_TIMEOUT_MS,
    ]).toEqual([undefined, undefined, undefined]);
  });

  it('read as whole numbers: 1 to 64 threads, a queue of 0 or more, a positive timeout', () => {
    const env = loadEnv({
      ...REQUIRED,
      PSEUDONYM_DETECTION_WORKERS: '64',
      PSEUDONYM_DETECTION_MAX_QUEUE: '0',
      PSEUDONYM_DETECTION_TIMEOUT_MS: '1',
    });
    expect([
      env.PSEUDONYM_DETECTION_WORKERS,
      env.PSEUDONYM_DETECTION_MAX_QUEUE,
      env.PSEUDONYM_DETECTION_TIMEOUT_MS,
    ]).toEqual([64, 0, 1]);
  });

  it.each([
    ['PSEUDONYM_DETECTION_WORKERS', '0'],
    ['PSEUDONYM_DETECTION_WORKERS', '65'],
    ['PSEUDONYM_DETECTION_WORKERS', '1.5'],
    ['PSEUDONYM_DETECTION_MAX_QUEUE', '-1'],
    ['PSEUDONYM_DETECTION_TIMEOUT_MS', '0'],
    ['PSEUDONYM_DETECTION_TIMEOUT_MS', '30s'],
  ])('rejects %s=%s, naming the variable', (name, value) => {
    expect(() => loadEnv({ ...REQUIRED, [name]: value })).toThrow(
      new RegExp(`^Invalid environment variables: ${name}$`),
    );
  });
});
