// Redacting one message's text against a per-request PlaceholderMapping
// (ADR-013 in docs/decisions.md; the README's "Stateless by design"). Call this once per
// message, in the order the conversation has them, reusing the same
// mapping instance: that is what gives every real value one placeholder for
// the whole history, numbered by first appearance, with no server-side state
// between requests.
//
// Two kinds of span are replaced in one pass over the message:
//  - LITERAL: text that already looks like a Pseudonym placeholder
//    (`[PAN_1]`, `[pan 1]`, `[literal_1]`) is copied byte-for-byte into its
//    own namespace (ADR-002), so it can never be confused with a real
//    detection. A literal-shaped match keeps its own text over a real
//    detection that overlaps it, and the detection keeps the rest: a value
//    glued to a literal (`[PAN_1]123456789012`, a keyword secret running
//    over one) is cut around the literal, never dropped (bug-log 58; until
//    then it was dropped whole and sent). `[CARD 4111111111111111]` is not
//    a literal (its index is capped at 4 digits, ADR-013), so the card in
//    it is left for detect() to claim on its own.
//  - Real detections from detect() (src/detection/detect.ts), including the
//    person names the name finder found, when names are on (ADR-037),
//    replaced by a placeholder for a type-specific *value key* (ADR-013):
//    the same person, card, PAN, email or phone written two different ways
//    in the request
//    still gets one placeholder. The placeholder restores to the first
//    surface form seen, not the key.
//
// A third pass, over the same text, never replaces anything: it scans for
// loose variants typed as ordinary prose (`Person_1`, but not `Person 1` for
// most types - see variants.ts) and reserves their index, so a
// real value of that type never lands on an index the model could later
// confuse with this message's own wording.
//
// The work is split in two (ADR-061). analyseMessage() finds all of the
// above and depends on nothing but the text: it is what the detection
// workers run. applyAnalysis() takes its result and does everything that
// depends on the request: reserving indices and assigning placeholders in
// the mapping, allowed values and blocked types, and the RedactedText
// brand. It always runs on the main thread, where the mapping lives.

import { detect } from '../detection/detect.js';
import { decodeEscapes } from '../detection/escapes.js';
import { charAt, charBefore } from '../detection/digit-runs.js';
import { normalise } from '../detection/normalise.js';
import { ipValueKey } from '../detection/ip.js';
import { DETECTION_TYPES, type DetectionType } from '../detection/types.js';
import { parsePhoneNumberFromString } from 'libphonenumber-js/max';
import { PlaceholderMapping } from './mapping.js';
import type { PlaceholderNamespace } from './placeholder.js';
import { DEFAULT_POLICY, PolicyBlockedError, type RedactionPolicy } from './policy.js';
import { BARE_SPACE_NAMESPACES, barePattern, bracketPattern } from './variants.js';

const ALL_NAMESPACES: readonly PlaceholderNamespace[] = [...DETECTION_TYPES, 'LITERAL'];

const LITERAL_PATTERN = bracketPattern(ALL_NAMESPACES);
const BARE_UNDERSCORE_PATTERN = barePattern(ALL_NAMESPACES, '_');
const BARE_SPACE_PATTERN = barePattern([...BARE_SPACE_NAMESPACES], ' ');

/**
 * Text that has been through applyAnalysis(), on the main thread (or is
 * Pseudonym's own fixed text, see gateway/instruction.ts). A compile-time
 * tag only: at run time it is a plain string. Provider adapters accept
 * nothing else, so text that skipped redaction cannot be sent to a
 * provider without a type error. A detection thread never makes one: it
 * returns spans.
 */
export type RedactedText = string & { readonly __brand: 'RedactedText' };

interface Span {
  readonly start: number;
  readonly end: number;
}

/** A span analyseMessage() found to replace. */
export interface AnalysedSpan extends Span {
  readonly namespace: PlaceholderNamespace;
  /** For a LITERAL, its own text; for a detection, its valueKey(). */
  readonly key: string;
}

/**
 * What analyseMessage() finds in one text: nothing in it depends
 * on the request's mapping or policy beyond the allowed types.
 */
export interface MessageAnalysis {
  /** Loose variants typed as prose: each [namespace, index] is reserved. */
  readonly reserved: readonly (readonly [PlaceholderNamespace, number])[];
  /** Typed placeholders (LITERAL) and detections, in text order, never overlapping. */
  readonly spans: readonly AnalysedSpan[];
}

const overlapsAny = (spans: readonly Span[], start: number, end: number): boolean =>
  spans.some((span) => span.start < end && start < span.end);

// The identity a value is deduplicated by: the same person, card,
// PAN, IFSC, email, UPI ID or phone written two different ways in one
// request still gets one placeholder. UPI IDs, like emails, ignore case:
// payment apps treat <NAME>@OKAXIS and <name>@okaxis as one ID; so do PANs,
// IFSCs, passport and voter ID numbers, which are defined in capitals.
// `surface` is a detection's original-text slice. Allowed values (ADR-057)
// are keyed by this too, so they match however they are written, JSON
// escapes included (ADR-068), except in a secret: a backslash may be part
// of a password.
export function valueKey(type: DetectionType, surface: string): string {
  const decoded = type === 'SECRET' ? surface : (decodeEscapes(surface)?.text ?? surface);
  const normalised = normalise(decoded).text;
  switch (type) {
    case 'AADHAAR':
    case 'CARD':
      return normalised.replace(/[^0-9]/g, '');
    case 'NUMBER':
      // As written, ignoring only hyphens and dashes. What the number is does
      // not say what its letters, dots or brackets mean: AB123456789 and
      // CD123456789 are two references (bug-log 90).
      return normalised.replace(/[-\u2010-\u2015\u2212]/g, '');
    case 'PAN':
    case 'IFSC':
    case 'PASSPORT':
    case 'VOTER':
      return normalised.toUpperCase();
    case 'DOB':
      // As written, ignoring case and spacing: "7 march 1991" and
      // "7 March  1991" are one date. Not a calendar key: 03/07/1991 is
      // 3 July or 7 March depending on who wrote it (ADR-031).
      return normalised.toLowerCase().replace(/\s+/g, ' ');
    case 'EMAIL':
    case 'UPI':
      return normalised.toLowerCase();
    case 'PERSON':
      // As written, ignoring case and spacing, like DOB: "Asha Rao" and
      // "ASHA  RAO" are one person. "Asha" and "Asha Rao" are two values: a
      // first name alone may be someone else, so it is not linked to the whole.
      return normalised.toLowerCase().replace(/\s+/g, ' ');
    case 'SECRET':
      // Exactly as written: two passwords that differ only in case are two
      // passwords.
      return normalised;
    case 'IP':
      return ipValueKey(normalised);
    case 'PHONE': {
      // A number wrapped onto the next line (ADR-030) is the same number:
      // libphonenumber parses nothing with a line break in it.
      const oneLine = normalised.replace(/[\r\n]/g, ' ');
      const parsed = parsePhoneNumberFromString(oneLine, { defaultCountry: 'IN' });
      return parsed ? parsed.number : normalised;
    }
  }
}

// Text that names a type, put before a value that some forms of the type
// need a keyword for (ADR-010, ADR-031): a value that fails its checks, and
// the keyword-only types. For SECRET, an assignment, which is always taken
// (secret.ts). Each keyword is one context.ts lists for its type. EMAIL and
// NUMBER need none; PERSON is never probed (see readsAs).
const PROBE_PREFIX: Readonly<Record<DetectionType, string>> = {
  IP: 'IP ',
  AADHAAR: 'Aadhaar ',
  CARD: 'card ',
  PAN: 'PAN ',
  IFSC: 'IFSC ',
  VOTER: 'voter ',
  PASSPORT: 'passport ',
  DOB: 'born ',
  PHONE: 'phone ',
  UPI: 'UPI ',
  EMAIL: '',
  SECRET: 'password=',
  PERSON: '',
  NUMBER: '',
};

/**
 * Whether `value`, written on its own or right after a keyword for `type`,
 * is detected as exactly one `type` value covering all of it: what an
 * allowed value must be to ever match (ADR-057 amendment). False means it
 * never will: it is not that type as the gateway reads it, or it is a
 * different type. True does not mean every use matches: one that needs a
 * keyword matches only where a keyword is near. PERSON is always true:
 * names come from the name model, which is not loaded for this.
 */
export function readsAs(type: DetectionType, value: string): boolean {
  if (type === 'PERSON') return true;
  return ['', PROBE_PREFIX[type]].some((prefix) => {
    const text = prefix + value;
    return detect(text).some(
      (d) => d.type === type && d.start === prefix.length && d.end === text.length,
    );
  });
}

// Loose variants overlapping a literal span are not "left as ordinary
// prose": that text is about to become [LITERAL_N], so nothing ambiguous
// remains in the output for them to reserve against.
function looseVariants(
  text: string,
  literalSpans: readonly Span[],
): [PlaceholderNamespace, number][] {
  const reserved: [PlaceholderNamespace, number][] = [];
  for (const pattern of [BARE_UNDERSCORE_PATTERN, BARE_SPACE_PATTERN]) {
    for (const match of text.matchAll(pattern)) {
      const start = match.index;
      const end = start + match[0].length;
      if (overlapsAny(literalSpans, start, end)) continue;
      reserved.push([match[1]!.toUpperCase() as PlaceholderNamespace, Number(match[2])]);
    }
  }
  return reserved;
}

/**
 * Person names the name finder found in one text, with the text
 * they were found in.
 */
export interface NameSpans {
  /** The text the spans index into. redactMessage() refuses any other. */
  readonly text: string;
  readonly spans: readonly Span[];
}

/**
 * Name spans were handed to the wrong text: a bug in the caller, never a
 * reason to redact without them. The request is refused (500).
 */
export class NameTextMismatchError extends Error {
  constructor() {
    super('name spans do not belong to the text being redacted');
    this.name = 'NameTextMismatchError';
  }
}

const KEEPS_AT_CUT = /[\p{L}\p{N}]/u;

// Spans cut around the literals they overlap: the literal keeps its own
// text, every piece outside it stays a value (bug-log 58). Used twice: on
// name spans before detection (a model's span over "Asha [PAN_1] Rao"), and
// on every detection that still overlaps a literal afterwards (a value
// glued to one, or a span rounded out into the cluster of a literal's
// "]"). At a cut, characters other than letters and digits stay text, as
// at a cut between widened values (ADR-028, ADR-029). Marks too: a mark
// right after a literal's "]" is in the "]"'s cluster.
function outsideLiterals(text: string, names: readonly Span[], literals: readonly Span[]): Span[] {
  const pieces: Span[] = [];
  for (const name of names) {
    // Literals are sorted and never overlap: the first that ends after the name starts.
    let lo = 0;
    let hi = literals.length;
    while (lo < hi) {
      const mid = (lo + hi) >> 1;
      if (literals[mid]!.end <= name.start) lo = mid + 1;
      else hi = mid;
    }
    let start = name.start;
    let cutBefore = false;
    for (let i = lo; i <= literals.length; i++) {
      const literal = literals[i];
      const inside = literal !== undefined && literal.start < name.end;
      let end = inside ? Math.max(start, literal.start) : name.end;
      if (cutBefore) {
        while (start < end && !KEEPS_AT_CUT.test(charAt(text, start))) {
          start += charAt(text, start).length;
        }
      }
      if (inside) {
        while (end > start && !KEEPS_AT_CUT.test(charBefore(text, end))) {
          end -= charBefore(text, end).length;
        }
      }
      if (start < end) pieces.push({ start, end });
      if (!inside) break;
      start = Math.min(Math.max(start, literal.end), name.end);
      cutBefore = true;
    }
  }
  return pieces;
}

/**
 * Redacts one message's text, assigning placeholders from (and into)
 * `mapping`. `names`, when given, must have been found in this exact text.
 *
 * `policy`: allowed types are left to detect(); an allowed value
 * is a final detection whose type and value key match one, left as written.
 * Then, if any detection left is of a blocked type, PolicyBlockedError is
 * thrown before anything is assigned. Allowed values are checked first, so
 * a blocked type can still have allowed values.
 */
export function redactMessage(
  text: string,
  mapping: PlaceholderMapping,
  names?: NameSpans,
  policy: RedactionPolicy = DEFAULT_POLICY,
): RedactedText {
  if (names !== undefined && names.text !== text) throw new NameTextMismatchError();
  return applyAnalysis(text, analyseMessage(text, names?.spans, policy.allow), mapping, policy);
}

const NOTHING_ALLOWED: ReadonlySet<DetectionType> = new Set();

/**
 * The part of redactMessage() that depends only on `text`: its
 * typed placeholders, the loose variants to reserve, and its detections cut
 * around the literals, each with its value key. `names` are the name
 * finder's spans in this text; `allow`, the policy's allowed types.
 */
export function analyseMessage(
  text: string,
  names?: readonly Span[],
  allow: ReadonlySet<DetectionType> = NOTHING_ALLOWED,
): MessageAnalysis {
  const literalSpans: AnalysedSpan[] = [...text.matchAll(LITERAL_PATTERN)].map((match) => ({
    start: match.index,
    end: match.index + match[0].length,
    namespace: 'LITERAL',
    key: match[0],
  }));

  const nameSpans = names && outsideLiterals(text, names, literalSpans);
  const detected: AnalysedSpan[] = detect(text, nameSpans, allow)
    .flatMap((d) => {
      if (!overlapsAny(literalSpans, d.start, d.end)) return [d];
      // Cut around the literal, never dropped: what lies outside it is
      // still a value (bug-log 58).
      return outsideLiterals(text, [d], literalSpans).map((piece) => ({ ...d, ...piece }));
    })
    .map((d) => ({
      start: d.start,
      end: d.end,
      namespace: d.type,
      key: valueKey(d.type, text.slice(d.start, d.end)),
    }));

  return {
    reserved: looseVariants(text, literalSpans),
    spans: [...literalSpans, ...detected].sort((a, b) => a.start - b.start),
  };
}

/**
 * The part of redactMessage() that depends on the request, on
 * the main thread: reserves the analysis's loose variants in `mapping`,
 * leaves allowed values as written, throws PolicyBlockedError if a blocked
 * type is left (before anything is assigned), then replaces every span.
 * `analysis` must be analyseMessage()'s for this exact `text`.
 */
export function applyAnalysis(
  text: string,
  analysis: MessageAnalysis,
  mapping: PlaceholderMapping,
  policy: RedactionPolicy = DEFAULT_POLICY,
): RedactedText {
  for (const [namespace, index] of analysis.reserved) mapping.reserve(namespace, index);

  const spans = analysis.spans.filter(
    (span) =>
      span.namespace === 'LITERAL' ||
      policy.allowValues.get(span.namespace)?.has(span.key) !== true,
  );
  const blocked = spans.flatMap((span) =>
    span.namespace !== 'LITERAL' && policy.block.has(span.namespace) ? [span.namespace] : [],
  );
  if (blocked.length > 0) throw new PolicyBlockedError(blocked);

  let out = '';
  let cursor = 0;
  for (const span of spans) {
    const value = text.slice(span.start, span.end);
    out += text.slice(cursor, span.start) + mapping.getOrAssign(span.namespace, span.key, value);
    cursor = span.end;
  }
  return (out + text.slice(cursor)) as RedactedText;
}
