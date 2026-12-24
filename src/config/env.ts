import { z } from 'zod';
import { parseAllowValues, parsePolicy } from '../redaction/policy.js';

const PROVIDERS = ['ollama', 'gemini'] as const;
type Provider = (typeof PROVIDERS)[number];

/**
 * The base URL each provider gets when PSEUDONYM_PROVIDER_BASE_URL is unset.
 * Ollama's is a local install's; Gemini's is the OpenAI-compatible endpoint
 * every Gemini measurement was sent to (ADR-041; scripts/measure-gemini.ts).
 * Each is HTTPS or loopback, so the plain-HTTP rule below never refuses a
 * default (pinned by a test).
 *
 * scripts/measure-gemini.ts keeps its own copy of Gemini's URL on purpose:
 * that script made the recordings the tests replay, and re-running it must
 * send exactly what it sent then. Change this one and the script must not
 * follow.
 */
export const PROVIDER_BASE_URL_DEFAULTS: Readonly<Record<Provider, string>> = {
  ollama: 'http://localhost:11434/v1',
  gemini: 'https://generativelanguage.googleapis.com/v1beta/openai/',
};

/**
 * Whether a URL's host, as the URL parser reads it, is this machine, so that
 * a key sent to it never crosses a network: `localhost`, an IPv4
 * address in 127.0.0.0/8, or `[::1]`. A name that merely resolves to one
 * (`127.0.0.1.nip.io`, `localhost.`) is not, nor is an IPv4-mapped IPv6
 * address (`[::ffff:7f00:1]`). The parser has already lower-cased names,
 * written every IPv4 form (`127.1`, `0x7f000001`) as four decimal parts, and
 * shortened IPv6 (`[0:0:0:0:0:0:0:1]` is `[::1]`).
 */
export function isLoopbackHost(hostname: string): boolean {
  return hostname === 'localhost' || hostname === '[::1]' || /^127(?:\.\d{1,3}){3}$/.test(hostname);
}

/**
 * What PSEUDONYM_GATEWAY_TOKEN may be (ADR-052): RFC 6750's `b64token`, at
 * least 32 characters (`openssl rand -hex 16` gives 32, 128 bits).
 */
export const GATEWAY_TOKEN_PATTERN = /^[A-Za-z0-9._~+/-]{32,}=*$/;

/**
 * Whether HOST, the address the gateway listens on, is this machine only
 * (ADR-052): `localhost`, an IPv4 address in 127.0.0.0/8, or `::1`. Anything
 * else (`0.0.0.0`, a LAN address, a name) may be reachable from elsewhere.
 */
export function isLoopbackListenHost(host: string): boolean {
  const lower = host.toLowerCase();
  return isLoopbackHost(lower === '::1' ? '[::1]' : lower);
}

/** A plain-HTTP URL to anywhere but this machine. Anything else, unparsable included, is not. */
function crossesNetworkInClear(url: unknown): boolean {
  if (typeof url !== 'string' || !URL.canParse(url)) return false;
  const { protocol, hostname } = new URL(url);
  return protocol === 'http:' && !isLoopbackHost(hostname);
}

// "true"/"false" only: z.coerce.boolean() would turn the string "false" into true.
const booleanFlag = (fallback: 'true' | 'false') =>
  z
    .enum(['true', 'false'])
    .default(fallback)
    .transform((value) => value === 'true');

// A variable parsed by `parse`, which returns undefined for text it refuses.
// The issue carries no value; loadEnv reports the variable's name only.
const parsedBy = <T>(parse: (spec: string) => T | undefined) =>
  z
    .string()
    .optional()
    .transform((spec, ctx) => {
      if (spec === undefined) return undefined;
      const parsed = parse(spec);
      if (parsed === undefined) {
        ctx.addIssue({ code: 'custom', message: 'invalid' });
        return z.NEVER;
      }
      return parsed;
    });

const envSchema = z
  .object({
    // Validated by convention only: since ADR-047 it switches nothing on or
    // off. The start-up guard used to run only when this was "production",
    // which every development template sets to "development".
    NODE_ENV: z.enum(['development', 'test', 'production']).default('development'),
    // The start-up guard (ADR-016) runs unless this is exactly "true"
    // (ADR-047): the unsafe state has to be asked for by name. Any value but
    // "true" or "false" is an error, so a typo refuses to start rather than
    // turning the guard off.
    PSEUDONYM_DISABLE_HARDENING: booleanFlag('false'),
    // Loopback by default: nothing is exposed to the network until it is asked
    // for. The Docker image sets 0.0.0.0, so this protects nothing there; the
    // network in front of the container does that (ADR-046).
    HOST: z.string().min(1).default('127.0.0.1'),
    // The TCP range: a port above it would pass here and fail at listen().
    PORT: z.coerce.number().int().positive().max(65_535).default(3000),
    LOG_LEVEL: z.enum(['fatal', 'error', 'warn', 'info', 'debug', 'trace']).default('info'),

    PSEUDONYM_PROVIDER: z.enum(PROVIDERS).default('ollama'),
    // The one model requests must name (ADR-014). No default: model names are
    // configuration, never code.
    PSEUDONYM_MODEL: z.string().min(1),
    // Defaults to the provider's own (PROVIDER_BASE_URL_DEFAULTS), applied
    // below once the provider is known.
    PSEUDONYM_PROVIDER_BASE_URL: z.url({ protocol: /^https?$/ }).optional(),
    // Required for gemini (below); a local Ollama ignores it. While it is
    // set, a plain-HTTP base URL must be loopback (below).
    PSEUDONYM_PROVIDER_API_KEY: z.string().min(1).optional(),
    // The client side's credential. Unset: the chat endpoint
    // serves anyone who reaches the port, so it starts only on loopback
    // unless asked for (below). Set: every chat request
    // must send `Authorization: Bearer <token>`. A token that is too short or
    // will not fit in a header refuses to start; the error names the
    // variable, never the value.
    PSEUDONYM_GATEWAY_TOKEN: z.string().regex(GATEWAY_TOKEN_PATTERN).optional(),
    // With no token, an address other machines may reach refuses to start
    // (ADR-052 amendment): the provider's key would serve anyone who reaches
    // the port. "true" starts it anyway, with a warning; asked for by name,
    // like PSEUDONYM_DISABLE_HARDENING.
    PSEUDONYM_ALLOW_NO_TOKEN: booleanFlag('false'),
    // Chat requests per client address per minute (ADR-066). Unset: no
    // limit, the default, for a gateway behind one application, where the
    // limit belongs in the reverse proxy and every request shares an address.
    PSEUDONYM_RATE_LIMIT_PER_MINUTE: z.coerce.number().int().positive().optional(),
    // Local models on a CPU can take minutes for a long answer. Streaming
    // applies it to every wait instead: the headers, then each next piece.
    PSEUDONYM_PROVIDER_TIMEOUT_MS: z.coerce.number().int().positive().default(120_000),
    // 256 KiB (ADR-015): about 64k English tokens; detecting in it takes about
    // 0.25 s for prose and about 1.1 s for digit-heavy text, in a detection
    // thread, so the event loop stays free (ADR-061).
    // It also bounds how long the name model can work on one request (about
    // 79-135 s at 256 KiB as measured). Two things rest on that bound: a name
    // call past its timeout is never stopped, only waited out, because a
    // worker thread cannot be stopped mid-call; and the names timeout is
    // derived from this size (NAMES_TIMEOUT_MS_DEFAULT, wiring.ts; ADR-037).
    // Raising the limit breaks both; with a larger one, the model belongs in
    // a child process that can be killed.
    PSEUDONYM_MAX_BODY_BYTES: z.coerce.number().int().positive().default(262_144),
    // 1 MiB (ADR-020): the most of a non-streamed provider response the
    // gateway will read, all of which it holds in memory. About 250,000
    // English tokens.
    PSEUDONYM_MAX_RESPONSE_BYTES: z.coerce.number().int().positive().default(1_048_576),
    // 32 MiB: the most of a streamed response, counted on the wire.
    // Every streamed token is its own chunk of 205 to 255 bytes, and reasoning
    // tokens are chunks too, so a 32,768-token answer after as much reasoning
    // is 13.4 to 16.3 MiB. Not a memory bound: a stream is never held whole
    // (one event, at most 64 KiB, at a time).
    PSEUDONYM_MAX_STREAM_BYTES: z.coerce.number().int().positive().default(33_554_432),
    PSEUDONYM_RESTORE_IN_UNSAFE_REGIONS: booleanFlag('false'),
    // Off since it was measured (ADR-017): with it on, the demo model
    // left more values unrestored, not fewer.
    PSEUDONYM_PLACEHOLDER_INSTRUCTION: booleanFlag('false'),
    // Person names (ADR-035: off by default, too slow and too many false
    // positives to be on for everyone). Unlike the switches above it has no
    // default and stays text: a configuration with names off is then exactly
    // the configuration from before names existed. nameFinder() in
    // wiring.ts reads it.
    PSEUDONYM_NAMES: z.enum(['true', 'false']).optional(),
    // With names on: how long a request may wait for its names, queued and
    // running together, and how many requests may wait while the model works
    // on another. No default here, for the same reason as
    // PSEUDONYM_NAMES: their defaults are applied by nameOptions() in
    // wiring.ts, which only names on reaches.
    PSEUDONYM_NAMES_TIMEOUT_MS: z.coerce.number().int().positive().optional(),
    PSEUDONYM_NAMES_MAX_QUEUE: z.coerce.number().int().nonnegative().optional(),
    // What each detected type gets (ADR-057): `TYPE:redact|block|allow`,
    // comma-separated; a type not listed is redacted. Then single values
    // sent as written, `TYPE:value`, comma-separated. Both strict: anything
    // but exactly that refuses to start (policy.ts).
    PSEUDONYM_POLICY: parsedBy(parsePolicy),
    PSEUDONYM_ALLOW_VALUES: parsedBy(parseAllowValues),
    // GET /metrics, counts and timings only (ADR-058). Off: counts per type
    // are a weak side channel on a quiet gateway, so they are asked for.
    PSEUDONYM_METRICS: booleanFlag('false'),
    // The detection pool: how many worker threads, how many
    // requests may wait while all are busy, and how long a request may
    // take, waiting and analysis together. Defaults are applied by
    // detectionOptions() in wiring.ts: the thread count depends on the CPUs.
    PSEUDONYM_DETECTION_WORKERS: z.coerce.number().int().positive().max(64).optional(),
    PSEUDONYM_DETECTION_MAX_QUEUE: z.coerce.number().int().nonnegative().optional(),
    PSEUDONYM_DETECTION_TIMEOUT_MS: z.coerce.number().int().positive().optional(),
  })
  // PERSON exists only with names on, and allowing it is names off
  // (ADR-057): either would be a setting that silently does nothing, so it
  // refuses to start. Like the checks below, they run even when another
  // variable is wrong, and check each field's type before reading it.
  .refine(
    (env) => {
      const person =
        env.PSEUDONYM_POLICY instanceof Map ? env.PSEUDONYM_POLICY.get('PERSON') : undefined;
      return person === undefined || (env.PSEUDONYM_NAMES === 'true' && person !== 'allow');
    },
    { path: ['PSEUDONYM_POLICY'], when: () => true },
  )
  .refine(
    (env) =>
      env.PSEUDONYM_NAMES === 'true' ||
      !Array.isArray(env.PSEUDONYM_ALLOW_VALUES) ||
      !env.PSEUDONYM_ALLOW_VALUES.some(([type]) => type === 'PERSON'),
    { path: ['PSEUDONYM_ALLOW_VALUES'], when: () => true },
  )
  // A hosted provider without a key would fail on every request; refuse to
  // start instead. The issue names the
  // variable only, like every other. `when` runs the check even when another
  // variable is wrong, so one start-up lists every problem; it reads only
  // these two fields, compared exactly, so a half-parsed object is safe.
  .refine(
    (env) => !(env.PSEUDONYM_PROVIDER === 'gemini' && env.PSEUDONYM_PROVIDER_API_KEY === undefined),
    { path: ['PSEUDONYM_PROVIDER_API_KEY'], when: () => true },
  )
  // A credential must not cross a network in clear: anyone on the
  // path could read it. With a key set, for any provider, a plain-HTTP base
  // URL must be loopback; such a URL starts with a warning (baseUrlWarning,
  // wiring.ts). With no key, any URL is accepted. Only a URL that is set is
  // checked: every default passes (above). The issue names the variable,
  // never the URL, which can itself carry a user name and password. Like the
  // check above, it runs even when another variable is wrong and reads two
  // fields, checked for type, so a half-parsed object is safe.
  .refine(
    (env) =>
      !(
        env.PSEUDONYM_PROVIDER_API_KEY !== undefined &&
        crossesNetworkInClear(env.PSEUDONYM_PROVIDER_BASE_URL)
      ),
    { path: ['PSEUDONYM_PROVIDER_BASE_URL'], when: () => true },
  )
  .transform((env) => ({
    ...env,
    PSEUDONYM_PROVIDER_BASE_URL:
      env.PSEUDONYM_PROVIDER_BASE_URL ?? PROVIDER_BASE_URL_DEFAULTS[env.PSEUDONYM_PROVIDER],
  }));

export type Env = z.infer<typeof envSchema>;

/**
 * Parses the environment. On failure, throws an error naming only the
 * variables that are wrong, never their values: one of them may be an API key.
 */
export function loadEnv(source: NodeJS.ProcessEnv = process.env): Env {
  const result = envSchema.safeParse(source);
  if (result.success) return result.data;
  const names = [...new Set(result.error.issues.map((issue) => String(issue.path[0])))];
  throw new Error(`Invalid environment variables: ${names.join(', ')}`);
}
