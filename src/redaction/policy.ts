// What happens to each detected type (ADR-057): redacted (the default),
// blocked (the whole request is refused and nothing is sent), or allowed
// (sent as written). Single values can also be allowed, compared by their
// type's value key (ADR-013), so a phone number matches however it is
// written.
//
// The two variables are parsed here, strictly: an unknown type or action, a
// type listed twice or an entry that is not TYPE:something is refused, so a
// typo stops start-up instead of quietly redacting (or sending) something
// else. Callers say which variable was wrong; nothing here repeats a value.

import { DETECTION_TYPES, type DetectionType } from '../detection/types.js';

export const POLICY_ACTIONS = ['redact', 'block', 'allow'] as const;
export type PolicyAction = (typeof POLICY_ACTIONS)[number];

export interface RedactionPolicy {
  /** A request with a detection of one of these is refused, never sent. */
  readonly block: ReadonlySet<DetectionType>;
  /** These types are sent as written, unless another type's detection covers them. */
  readonly allow: ReadonlySet<DetectionType>;
  /** Single values sent as written, by type, as value keys (ADR-013). */
  readonly allowValues: ReadonlyMap<DetectionType, ReadonlySet<string>>;
}

/** Everything redacted: the behaviour before ADR-057. */
export const DEFAULT_POLICY: RedactionPolicy = {
  block: new Set(),
  allow: new Set(),
  allowValues: new Map(),
};

const isDetectionType = (text: string): text is DetectionType =>
  (DETECTION_TYPES as readonly string[]).includes(text);

const isPolicyAction = (text: string): text is PolicyAction =>
  (POLICY_ACTIONS as readonly string[]).includes(text);

// Comma-separated TYPE:rest entries, spaces around each entry ignored. An
// empty or blank variable has no entries (a compose file passes unset
// variables as empty strings). Split at the first colon only: an IPv6
// address is a value with colons in it.
function entries(spec: string): [string, string][] | undefined {
  if (spec.trim() === '') return [];
  const result: [string, string][] = [];
  for (const raw of spec.split(',')) {
    const entry = raw.trim();
    const colon = entry.indexOf(':');
    if (colon <= 0 || colon === entry.length - 1) return undefined;
    result.push([entry.slice(0, colon), entry.slice(colon + 1)]);
  }
  return result;
}

/**
 * PSEUDONYM_POLICY, e.g. `AADHAAR:block,IP:allow`: one action per type, at
 * most once each. Undefined if anything in it is not exactly that.
 */
export function parsePolicy(spec: string): ReadonlyMap<DetectionType, PolicyAction> | undefined {
  const parsed = entries(spec);
  if (parsed === undefined) return undefined;
  const policy = new Map<DetectionType, PolicyAction>();
  for (const [type, action] of parsed) {
    if (!isDetectionType(type) || !isPolicyAction(action) || policy.has(type)) return undefined;
    policy.set(type, action);
  }
  return policy;
}

/**
 * PSEUDONYM_ALLOW_VALUES, e.g. `EMAIL:support@example.com,IP:2001:db8::1`:
 * a type and one value per entry. Undefined if an entry has no known type
 * or no value. A value cannot contain a comma.
 */
export function parseAllowValues(
  spec: string,
): readonly (readonly [DetectionType, string])[] | undefined {
  const parsed = entries(spec);
  if (parsed === undefined) return undefined;
  const values: [DetectionType, string][] = [];
  for (const [type, value] of parsed) {
    if (!isDetectionType(type)) return undefined;
    values.push([type, value]);
  }
  return values;
}

/**
 * Builds the policy from the two parsed variables. `valueKey` is the one
 * redaction compares by (redact.ts), so an allowed value is keyed exactly
 * as a detection of it will be.
 */
export function redactionPolicy(
  actions: ReadonlyMap<DetectionType, PolicyAction>,
  values: readonly (readonly [DetectionType, string])[],
  valueKey: (type: DetectionType, surface: string) => string,
): RedactionPolicy {
  const typesWith = (action: PolicyAction): Set<DetectionType> =>
    new Set([...actions].filter(([, a]) => a === action).map(([type]) => type));
  const allowValues = new Map<DetectionType, Set<string>>();
  for (const [type, value] of values) {
    const keys = allowValues.get(type) ?? new Set<string>();
    keys.add(valueKey(type, value));
    allowValues.set(type, keys);
  }
  return { block: typesWith('block'), allow: typesWith('allow'), allowValues };
}

/**
 * The type of each allowed value that would never match (ADR-057
 * amendment), one entry per such value, in the order given: those that
 * `readsAs` does not read as their own type. Such a value is redacted as
 * usual; start-up warns about it. Types only, never a value.
 */
export function unmatchedAllowValues(
  values: readonly (readonly [DetectionType, string])[],
  readsAs: (type: DetectionType, value: string) => boolean,
): DetectionType[] {
  return values.filter(([type, value]) => !readsAs(type, value)).map(([type]) => type);
}

/**
 * A message held a detection of a blocked type (ADR-057). Carries the types
 * found, from DETECTION_TYPES, never a value or where it was.
 */
export class PolicyBlockedError extends Error {
  readonly types: readonly DetectionType[];

  constructor(types: Iterable<DetectionType>) {
    super('the request contains a type the policy blocks');
    this.name = 'PolicyBlockedError';
    const found = new Set(types);
    this.types = DETECTION_TYPES.filter((type) => found.has(type));
  }
}
