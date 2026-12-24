// From the parsed environment to the settings each part takes. Kept out of
// main.ts so that it is under test: handing one variable to another's
// setting (the two size caps, the two on/off switches) would otherwise go
// unnoticed, since main.ts only runs as a process.

import { defaultWorkers, type DetectionPoolOptions } from '../gateway/detection-pool.js';
import type { NameDetectorOptions } from '../gateway/names.js';
import type { NameFinder, ServerConfig } from '../gateway/server.js';
import { GEMINI_PROFILE } from '../providers/gemini.js';
import { OLLAMA_PROFILE } from '../providers/ollama.js';
import {
  createOpenAICompatibleProvider,
  type ModelRefusals,
  type OpenAICompatibleConfig,
  type ProviderProfile,
} from '../providers/openai-compatible.js';
import type { ChatProvider } from '../providers/provider.js';
import {
  redactionPolicy,
  unmatchedAllowValues,
  type RedactionPolicy,
} from '../redaction/policy.js';
import { readsAs, valueKey } from '../redaction/redact.js';
import { isLoopbackListenHost, type Env } from './env.js';

const PROFILES: Readonly<Record<Env['PSEUDONYM_PROVIDER'], ProviderProfile>> = {
  ollama: OLLAMA_PROFILE,
  gemini: GEMINI_PROFILE,
};

/** The adapter for the configured provider, with that provider's profile. */
export function chatProvider(env: Env): ChatProvider & { readonly profile: ProviderProfile } {
  return createOpenAICompatibleProvider(providerConfig(env), PROFILES[env.PSEUDONYM_PROVIDER]);
}

export function providerConfig(env: Env): OpenAICompatibleConfig {
  return {
    baseUrl: env.PSEUDONYM_PROVIDER_BASE_URL,
    model: env.PSEUDONYM_MODEL,
    apiKey: env.PSEUDONYM_PROVIDER_API_KEY,
    timeoutMs: env.PSEUDONYM_PROVIDER_TIMEOUT_MS,
    maxResponseBytes: env.PSEUDONYM_MAX_RESPONSE_BYTES,
    maxStreamBytes: env.PSEUDONYM_MAX_STREAM_BYTES,
  };
}

/**
 * What the configured provider was measured refusing for the configured
 * model, matched on the exact provider and the exact model name (ADR-041).
 * Refusing those here sends nothing to a provider that would refuse anyway.
 * A model with no entry has none, and if the provider refuses a request for
 * it, the client gets the provider's 400, passed on as a safe error.
 */
function modelRefusals(env: Env): ModelRefusals | undefined {
  const refusals = PROFILES[env.PSEUDONYM_PROVIDER].refusals;
  return refusals !== undefined && Object.hasOwn(refusals, env.PSEUDONYM_MODEL)
    ? refusals[env.PSEUDONYM_MODEL]
    : undefined;
}

const PREFIX = 'models/';
const withoutPrefix = (model: string): string =>
  model.startsWith(PREFIX) ? model.slice(PREFIX.length) : model;

/**
 * A start-up warning when the configured model has no measured refusals but
 * differs only by a leading `models/` from a model that does.
 * Starting without the checks is correct, since the provider still refuses
 * what it refuses, but the operator would not notice that the checks are
 * off. Names both models: configuration, not request content.
 */
export function modelNameWarning(env: Env): string | undefined {
  const profile = PROFILES[env.PSEUDONYM_PROVIDER];
  const model = env.PSEUDONYM_MODEL;
  if (modelRefusals(env) !== undefined) return undefined;
  const near = Object.keys(profile.refusals ?? {}).find(
    (known) => known !== model && withoutPrefix(known) === withoutPrefix(model),
  );
  if (near === undefined) return undefined;
  return (
    `PSEUDONYM_MODEL ${JSON.stringify(model)} differs only by a leading "models/" from ` +
    `${JSON.stringify(near)}, which the ${profile.name} profile has measured refusals for; ` +
    'requests for this model are not checked against them before sending'
  );
}

/**
 * A start-up warning when the provider's key will be sent over plain HTTP
 * (ADR-041). loadEnv already refused every
 * plain-HTTP base URL that is not loopback while a key is set, so this is
 * the loopback case: it starts, and says so. Names the variables, never the
 * URL, which can carry a user name and password.
 */
export function baseUrlWarning(env: Env): string | undefined {
  if (env.PSEUDONYM_PROVIDER_API_KEY === undefined) return undefined;
  if (new URL(env.PSEUDONYM_PROVIDER_BASE_URL).protocol !== 'http:') return undefined;
  return (
    'PSEUDONYM_PROVIDER_BASE_URL is a plain http:// loopback address and ' +
    'PSEUDONYM_PROVIDER_API_KEY is set: the key is sent unencrypted, in the ' +
    'Authorization header, to a local address'
  );
}

/**
 * A start-up warning when no client token is set and the gateway listens on
 * an address other machines may reach (ADR-052): anyone who can reach the
 * port then sends requests with the provider's key. Since the ADR-052
 * amendment that state refuses to start (clientTokenRefusal), so this line
 * is printed only when PSEUDONYM_ALLOW_NO_TOKEN=true asked for it. Names
 * the variables and HOST's value, which is configuration, not a secret.
 */
export function clientTokenWarning(env: Env): string | undefined {
  if (env.PSEUDONYM_GATEWAY_TOKEN !== undefined || isLoopbackListenHost(env.HOST)) {
    return undefined;
  }
  return (
    `PSEUDONYM_GATEWAY_TOKEN is unset and HOST ${JSON.stringify(env.HOST)} is not a ` +
    'loopback address: anyone who can reach the port can send requests with the ' +
    "provider's key"
  );
}

/**
 * Why the gateway must not start, or undefined (ADR-052 amendment): no
 * client token, an address other machines may reach, and no
 * PSEUDONYM_ALLOW_NO_TOKEN=true. The Docker image listens on 0.0.0.0, so a
 * container started without a token or the opt-out refuses. A warning was
 * not enough: a container printed it and served anyone. Says how to fix
 * it; names the variables and HOST's value, never a token.
 */
export function clientTokenRefusal(env: Env): string | undefined {
  if (env.PSEUDONYM_ALLOW_NO_TOKEN || clientTokenWarning(env) === undefined) return undefined;
  return (
    `PSEUDONYM_GATEWAY_TOKEN is unset and HOST ${JSON.stringify(env.HOST)} is not a ` +
    'loopback address: set PSEUDONYM_GATEWAY_TOKEN (at least 32 characters), or set ' +
    'PSEUDONYM_ALLOW_NO_TOKEN=true to serve anyone who can reach the port'
  );
}

/**
 * A start-up warning when metrics are on with no client token, on an
 * address other machines may reach (ADR-058): anyone who can reach the
 * port can then read the counts per type. Names the variables and HOST's
 * value, which is configuration.
 */
export function metricsWarning(env: Env): string | undefined {
  if (!env.PSEUDONYM_METRICS || clientTokenWarning(env) === undefined) return undefined;
  return (
    `PSEUDONYM_METRICS=true and PSEUDONYM_GATEWAY_TOKEN is unset on HOST ${JSON.stringify(env.HOST)}: ` +
    'anyone who can reach the port can read the request counts per type at /metrics'
  );
}

/**
 * The redaction policy (ADR-057), or undefined when neither variable is set:
 * the server then redacts everything, exactly as before the policy existed.
 */
export function policy(env: Env): RedactionPolicy | undefined {
  if (env.PSEUDONYM_POLICY === undefined && env.PSEUDONYM_ALLOW_VALUES === undefined) {
    return undefined;
  }
  return redactionPolicy(
    env.PSEUDONYM_POLICY ?? new Map(),
    env.PSEUDONYM_ALLOW_VALUES ?? [],
    valueKey,
  );
}

/**
 * One start-up line saying what the policy changes: the types
 * blocked and allowed, and how many values are allowed per type. Never the
 * values: they are configuration, but they are the kind of text this
 * gateway keeps out of its logs. Undefined when nothing differs from the
 * default.
 */
export function policySummary(env: Env): string | undefined {
  const built = policy(env);
  if (built === undefined) return undefined;
  const parts: string[] = [];
  if (built.block.size > 0) {
    parts.push(`blocked (refused, never sent): ${[...built.block].join(', ')}`);
  }
  if (built.allow.size > 0) {
    parts.push(`allowed (sent as written): ${[...built.allow].join(', ')}`);
  }
  if (built.allowValues.size > 0) {
    const counts = [...built.allowValues].map(([type, keys]) => `${type} ${keys.size}`);
    parts.push(`allowed values: ${counts.join(', ')}`);
  }
  return parts.length === 0 ? undefined : parts.join('; ');
}

/**
 * A start-up warning when an allowed value would never match (ADR-057
 * amendment): the gateway never reads it as the type it was listed under,
 * so it is redacted like any other value of that type. A warning, not a
 * refusal: the check cannot see the text a value will sit in. Names the
 * types and how many values each, never a value.
 */
export function allowValuesWarning(env: Env): string | undefined {
  const unmatched = unmatchedAllowValues(env.PSEUDONYM_ALLOW_VALUES ?? [], readsAs);
  if (unmatched.length === 0) return undefined;
  const counts = new Map<string, number>();
  for (const type of unmatched) counts.set(type, (counts.get(type) ?? 0) + 1);
  const list = [...counts].map(([type, n]) => `${type} ${n}`).join(', ');
  return (
    `PSEUDONYM_ALLOW_VALUES has values never detected as the type they are listed under ` +
    `(${list}): they never match, and are redacted as usual`
  );
}

// The detection pool's defaults (ADR-061). The queue bounds the request
// bodies held waiting (64 x 256 KiB of text). The timeout is far above
// one full body's analysis (about 1 s for 256 KiB of digits), so it is
// reached only under a backlog or by an input that never finishes.
export const DETECTION_MAX_QUEUE_DEFAULT = 64;
export const DETECTION_TIMEOUT_MS_DEFAULT = 30_000;

/** The detection pool's settings; `cpus` is for tests (default: this machine's). */
export function detectionOptions(env: Env, cpus?: number): DetectionPoolOptions {
  return {
    workers: env.PSEUDONYM_DETECTION_WORKERS ?? defaultWorkers(cpus),
    maxQueue: env.PSEUDONYM_DETECTION_MAX_QUEUE ?? DETECTION_MAX_QUEUE_DEFAULT,
    timeoutMs: env.PSEUDONYM_DETECTION_TIMEOUT_MS ?? DETECTION_TIMEOUT_MS_DEFAULT,
  };
}

export function serverConfig(env: Env): ServerConfig {
  const refusals = modelRefusals(env);
  const built = policy(env);
  return {
    model: env.PSEUDONYM_MODEL,
    providerName: PROFILES[env.PSEUDONYM_PROVIDER].name,
    ...(refusals === undefined ? {} : { refusals }),
    ...(env.PSEUDONYM_GATEWAY_TOKEN === undefined
      ? {}
      : { gatewayToken: env.PSEUDONYM_GATEWAY_TOKEN }),
    ...(built === undefined ? {} : { policy: built }),
    ...(env.PSEUDONYM_METRICS ? { metrics: true } : {}),
    ...(env.PSEUDONYM_RATE_LIMIT_PER_MINUTE === undefined
      ? {}
      : { rateLimitPerMinute: env.PSEUDONYM_RATE_LIMIT_PER_MINUTE }),
    detection: detectionOptions(env),
    bodyLimit: env.PSEUDONYM_MAX_BODY_BYTES,
    restoreInUnsafeRegions: env.PSEUDONYM_RESTORE_IN_UNSAFE_REGIONS,
    placeholderInstruction: env.PSEUDONYM_PLACEHOLDER_INSTRUCTION,
    logLevel: env.LOG_LEVEL,
  };
}

// The name detector's defaults (ADR-037).
//
// The timeout is derived, not chosen: it is how long the largest request
// the default body limit allows would take at the slowest name-detection
// speed ever measured on a full 256 KiB body, with a margin. Slowest:
// 525.889 ms per KiB, from the comparison script's run of 2026-10-03
// (ADR-037 records the figure); every other full-body run, script or
// gateway, was between 275.0 and 442.1. 256 KiB at that speed is
// 525.889 x 256 = 134,627.6 ms (134.7 s; times shown rounded up, ADR-049).
// The margin, 1.5, covers the gateway's own path being slower than the
// script's (up to 1.21 times in the one session that measured both) with
// room to spare: 201,941.4 ms, rounded up to the second, 202 s.
// Why it must cover the largest request: a name call is never stopped
// part-way, because stopping the thread mid-inference ends the whole
// process (bug-log 68). A shorter timeout would refuse a legitimate large
// request while its call still runs to the end. If the body limit is
// raised, this no longer holds: see PSEUDONYM_MAX_BODY_BYTES in env.ts.
const SLOWEST_MS_PER_KIB = 525.889;
const LARGEST_TEXT_KIB = 256;
const TIMEOUT_MARGIN = 1.5;
export const NAMES_TIMEOUT_MS_DEFAULT =
  Math.ceil((SLOWEST_MS_PER_KIB * LARGEST_TEXT_KIB * TIMEOUT_MARGIN) / 1000) * 1000;
// The queue is chosen, not derived: it bounds how many requests wait while
// the model works (their bodies are already held: eight at most 2 MiB of
// text) and so how many are told "wait" rather than refused at once. It
// does not bound how long they wait; the timeout does.
export const NAMES_MAX_QUEUE_DEFAULT = 8;

/** The name detector's timeout and queue (read only when names are on). */
export function nameOptions(env: Env): NameDetectorOptions {
  return {
    timeoutMs: env.PSEUDONYM_NAMES_TIMEOUT_MS ?? NAMES_TIMEOUT_MS_DEFAULT,
    maxQueue: env.PSEUDONYM_NAMES_MAX_QUEUE ?? NAMES_MAX_QUEUE_DEFAULT,
  };
}

/**
 * The name finder, started by `start` only when names are on
 * (PSEUDONYM_NAMES=true; ADR-037). With names off, `start` is never called,
 * so nothing that loads the name model runs. A `start` that fails refuses
 * start-up: its error is thrown.
 */
export async function nameFinder(
  env: Env,
  start: () => Promise<NameFinder>,
): Promise<NameFinder | undefined> {
  return env.PSEUDONYM_NAMES === 'true' ? await start() : undefined;
}
