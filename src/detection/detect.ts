// The detection pipeline: normalise, run every detector, keep the candidates
// the context policy accepts, resolve overlaps, and map spans back to the
// original text.
//
// The result says where personal values are, never what they are: callers
// slice the original text themselves (see types.ts).

import { aadhaarCandidates } from './aadhaar.js';
import { cardCandidates } from './card.js';
import { charAt, charBefore, digitRuns, isRunSeparator, widenToRuns } from './digit-runs.js';
import { hasContext } from './context.js';
import { dobCandidates } from './dob.js';
import { emailCandidates } from './email.js';
import { decodeEscapes } from './escapes.js';
import { ifscCandidates } from './ifsc.js';
import { ipCandidates } from './ip.js';
import { normalise, type Span } from './normalise.js';
import { unclaimedNumbers } from './number.js';
import { compareCandidates, resolveOverlaps } from './overlap.js';
import { panCandidates } from './pan.js';
import { passportCandidates } from './passport.js';
import { phoneCandidates } from './phone.js';
import { resolveCandidates } from './resolve.js';
import { secretCandidates } from './secret.js';
import { upiCandidates } from './upi.js';
import { voterCandidates } from './voter.js';
import type { Candidate, Detection, DetectionType } from './types.js';

const DETECTORS: readonly ((text: string) => Iterable<Candidate>)[] = [
  aadhaarCandidates,
  cardCandidates,
  panCandidates,
  ifscCandidates,
  voterCandidates,
  passportCandidates,
  dobCandidates,
  phoneCandidates,
  upiCandidates,
  emailCandidates,
  ipCandidates,
  secretCandidates,
];

// Types whose pattern alone is enough evidence (ADR-010).
const PATTERN_ONLY: ReadonlySet<DetectionType> = new Set(['EMAIL']);

const NOTHING_ALLOWED: ReadonlySet<DetectionType> = new Set();

const LETTER = /\p{L}/u;

/**
 * Finds personal values in `original`. Spans index into `original`, in text
 * order. `names` are person names the name finder found in `original`, in
 * its offsets (ADR-037): each is brought into the normalised text with
 * toNormalised, widened to the whole token it is part of, and resolved
 * with everything else, as PERSON. A name that covers only invisible
 * characters has nothing to hide and is dropped.
 *
 * `allow` lists types the operator's policy sends as written (ADR-057).
 * What would have been detected as one of them is not reported, and the
 * safety net leaves its text alone, but it takes no part in overlap
 * resolution: any other type's detection over it still wins. `NUMBER`
 * there turns the safety net off. Never `PERSON`: names off does that.
 *
 * A text with JSON escapes in it is read twice, as written and decoded
 * (ADR-068). The two are added together, so decoding never costs a
 * detection. Names are only in the first: they were found in the text as
 * written.
 */
export function detect(
  original: string,
  names?: readonly Span[],
  allow: ReadonlySet<DetectionType> = NOTHING_ALLOWED,
): Detection[] {
  const written = detectAsWritten(original, names, allow);
  const decoded = decodeEscapes(original);
  if (decoded === undefined) return written;
  const hidden = detectAsWritten(decoded.text, undefined, allow).map((d) => ({
    ...d,
    ...decoded.toOriginal(d),
  }));
  // The safety net takes whole tokens, so read as written it takes the "n" of
  // a line break with the number after it. When the decoded number wins, that
  // letter is left over, and is not part of any value.
  return resolveRounded([...written, ...hidden]).filter(
    (d) => d.type !== 'NUMBER' || !decoded.isEscapeLetter(d),
  );
}

function detectAsWritten(
  original: string,
  names: readonly Span[] | undefined,
  allow: ReadonlySet<DetectionType>,
): Detection[] {
  const normalised = normalise(original);
  const text = normalised.text;
  const runs = digitRuns(text);

  const accepted: Detection[] = [];
  const kept: Candidate[] = [];
  const allowed: Detection[] = [];
  for (const detector of DETECTORS) {
    for (const candidate of detector(text)) {
      if (candidate.keep) {
        kept.push(candidate);
        continue;
      }
      const context = candidate.context ?? hasContext(text, candidate, candidate.type);
      if (candidate.validated || context || PATTERN_ONLY.has(candidate.type)) {
        (allow.has(candidate.type) ? allowed : accepted).push({ ...candidate, context });
      }
    }
  }
  // Names after the detectors, so that their widening knows the validated
  // values: a guess never grows into a checksum-verified value (below).
  const validated = accepted.filter((d) => d.validated);
  for (const name of names ?? []) {
    const span = normalised.toNormalised(name);
    if (span) {
      accepted.push({
        type: 'PERSON',
        validated: false,
        context: false,
        ...widenName(text, span, runs, validated),
      });
    }
  }

  // Resolve in the normalised text, where lengths count what the detectors
  // saw rather than invisible characters (resolve.ts: the overlap rule, a
  // containing span, and what losers leave uncovered; ADR-029). Only then
  // widen each winner to the
  // whole digit runs it touches, so that the types are decided first (a card
  // still beats an Aadhaar found in its first 12 digits) and no part of a
  // number is left visible; but never past its neighbours (ADR-028). Then
  // the safety net claims long numbers nobody else did (ADR-011). Finally
  // map back, and resolve once more: rounding out to whole clusters can
  // make two neighbours share a character (resolveRounded).
  const widenOne = (d: Detection): Span =>
    d.type === 'IP'
      ? widenAddress(text, d, runs)
      : d.type === 'PERSON'
        ? widenName(text, d, runs, validated)
        : widenToRuns(d, runs);
  const widened = widenUpToNeighbours(text, resolveCandidates(text, accepted, widenOne), widenOne);

  // Addresses no single host owns (ADR-026) take no part in the above, so
  // they can never cost another value its detection. Afterwards, a
  // detection that is exactly one of them is dropped (a netmask read as a
  // phone number), and one that no detection touches is kept from the
  // safety net. Anything reaching past the address stays redacted.
  //
  // Allowed values never drop a detection with their exact span:
  // some IPv4 addresses are also valid mobile numbers, digit for digit, and
  // allowing IP addresses must not send phone numbers (bug-log 82). Only
  // those written in digits and separators alone (a
  // phone number, a card, an IPv4 address) are kept from the safety net,
  // since their digits are the value. One with a letter in it (an email
  // address, a UPI ID) is not: a long number inside it is still the safety
  // net's, and the Aadhaar detector does not look inside an address
  // (bug-log 80).
  const keptSpans = new Set(kept.map(spanKey));
  const final = widened.filter((d) => !keptSpans.has(spanKey(d)));
  const allNumber = allowed.filter((a) => !LETTER.test(text.slice(a.start, a.end)));
  const claimed = resolveOverlaps([
    ...final,
    ...[...kept, ...allNumber].filter((k) => !overlapsAny(final, k)),
  ]);
  const numbers = allow.has('NUMBER')
    ? []
    : unclaimedNumbers(text, claimed).map((d) => ({ ...d, context: false }));
  const mapped = [...final, ...numbers].map((d) => ({ ...d, ...normalised.toOriginal(d) }));
  return resolveRounded(mapped);
}

/**
 * The last overlap pass, after rounding out to whole clusters made two
 * neighbours share a character (a name and an email glued across the 18
 * letters U+FDFA becomes; a card and an email on either side of a "½").
 * The plain rule would drop the loser whole and send its value. Here the
 * loser keeps its parts outside the winners instead, whatever the types
 * (bug-log 59, made the rule for every request with bug 58).
 */
export function resolveRounded(mapped: readonly Detection[]): Detection[] {
  const winners = resolveOverlaps(mapped);
  if (winners.length === mapped.length) return winners;
  const won = new Set(winners);
  const kept = [...winners];
  for (const loser of mapped.filter((d) => !won.has(d)).sort((a, b) => compareCandidates(a, b))) {
    const clashes = kept
      .filter((k) => k.start < loser.end && loser.start < k.end)
      .sort((a, b) => a.start - b.start);
    let start = loser.start;
    for (const clash of clashes) {
      if (clash.start > start) kept.push({ ...loser, start, end: clash.start });
      start = Math.max(start, clash.end);
    }
    if (start < loser.end) kept.push({ ...loser, start, end: loser.end });
  }
  return kept.sort((a, b) => a.start - b.start);
}

const spanKey = (span: Span): string => `${span.start}:${span.end}`;

/**
 * Widens each of `winners` (sorted, not overlapping) to the digit runs it
 * touches, but only up to where the previous one ends and the next one
 * starts. Two values in one run (`<mobile> <mobile>`) stay two
 * detections with two placeholders, and neither can push the other out;
 * the digits between them go to the first, so none is left visible. Where
 * a cut falls between two values, the separators there stay text, so the
 * placeholders keep the space or hyphen between them.
 */
function widenUpToNeighbours(
  text: string,
  winners: readonly Detection[],
  widen: (detection: Detection) => Span,
): Detection[] {
  const widened: Detection[] = [];
  for (const [i, d] of winners.entries()) {
    const wide = widen(d);
    let start = Math.max(wide.start, widened.at(-1)?.end ?? 0);
    let end = Math.min(wide.end, winners[i + 1]?.start ?? text.length);
    while (start < d.start && isRunSeparator(text[start]!)) start++;
    while (end > d.end && isRunSeparator(text[end - 1]!)) end--;
    widened.push({ ...d, start, end });
  }
  return widened;
}

/** True if `span` overlaps one of `sorted` (sorted by start, not overlapping). */
function overlapsAny(sorted: readonly Span[], span: Span): boolean {
  let lo = 0;
  let hi = sorted.length;
  while (lo < hi) {
    const mid = (lo + hi) >> 1;
    if (sorted[mid]!.end <= span.start) lo = mid + 1;
    else hi = mid;
  }
  return lo < sorted.length && sorted[lo]!.start < span.end;
}

const GLUED = /[\p{L}\p{M}_]/u;
const TOKEN_CHAR = /[\p{L}\p{N}\p{M}_]/u;

/**
 * A name widened to the whole token it is glued into (letters, digits,
 * marks, underscores) and to the digit runs that token reaches, until
 * nothing more is added. The finder already gives whole words; this keeps
 * any other span from leaving the rest of a word, a number or a glued
 * token visible, or cutting it out of a token the safety net would have
 * taken whole. It never grows into a `validated` value: an
 * unvalidated guess must not absorb a checksum-verified value, the same
 * rule the overlap resolver applies (ADR-003 rule 1). What the span itself
 * already covers of such a value is left to the resolver.
 */
function widenName(
  text: string,
  span: Span,
  runs: readonly Span[],
  validated: readonly Span[],
): Span {
  let { start, end } = span;
  for (;;) {
    let from = start;
    let to = end;
    for (let ch = charBefore(text, from); TOKEN_CHAR.test(ch); ch = charBefore(text, from)) {
      from -= ch.length;
    }
    for (let ch = charAt(text, to); TOKEN_CHAR.test(ch); ch = charAt(text, to)) to += ch.length;
    const wide = widenToRuns({ start: from, end: to }, runs);
    // How far the span may grow without entering a validated value.
    let floor = 0;
    let ceiling = text.length;
    for (const v of validated) {
      if (v.end <= start) floor = Math.max(floor, v.end);
      else if (v.start < start) floor = start;
      if (v.start >= end) ceiling = Math.min(ceiling, v.start);
      else if (v.end > end) ceiling = end;
    }
    const next = { start: Math.max(wide.start, floor), end: Math.min(wide.end, ceiling) };
    if (next.start === start && next.end === end) return next;
    ({ start, end } = next);
  }
}

// An address is widened like every value, except over a first digit group
// glued to a letter: the "4" of "IPv4 203.0.113.5" is part of a word, not a
// number written next to the address. The group is still the
// safety net's if it is long enough (ADR-011: glued tokens count).
function widenAddress(text: string, address: Span, runs: readonly Span[]): Span {
  const wide = widenToRuns(address, runs);
  let { start } = wide;
  if (start < address.start && GLUED.test(charBefore(text, start))) {
    while (start < address.start && /[0-9]/.test(text[start]!)) start++;
    while (start < address.start && !/[0-9]/.test(text[start]!)) start++;
  }
  return { start, end: wide.end };
}
