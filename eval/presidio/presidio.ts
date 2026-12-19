// Microsoft Presidio's analyzer, as the comparison sees it (ADR-062): what
// its REST answer means in this project's terms.
//
// - Offsets: Presidio is Python, and its `start`/`end` index a Python
//   string, so they count code points. This project counts UTF-16 units
//   (a JavaScript string). Text outside the Basic Multilingual Plane (an
//   emoji) is one code point but two units, so every offset is converted.
// - Entities: Presidio's names mapped to this project's types where the two
//   mean the same thing. An entity with no counterpart keeps its own name,
//   prefixed, so it still counts as redacting what it covers (Presidio
//   would replace it too) but is never scored as a type.
// - The answer is checked like any input from outside: one malformed entry
//   stops the run, rather than being scored as something it is not.

import type { Detector } from '../score.js';
import type { PersonalType } from '../types.js';

/** Presidio entity → this project's type, where they mean the same thing. */
export const ENTITY_TYPES: Readonly<Record<string, PersonalType>> = {
  PERSON: 'PERSON',
  EMAIL_ADDRESS: 'EMAIL',
  PHONE_NUMBER: 'PHONE',
  CREDIT_CARD: 'CARD',
  IP_ADDRESS: 'IP',
  IN_AADHAAR: 'AADHAAR',
  IN_PAN: 'PAN',
  IN_PASSPORT: 'PASSPORT',
  IN_VOTER: 'VOTER',
};

/** The prefix of an entity with no counterpart here (`presidio:LOCATION`). */
export const UNMAPPED_PREFIX = 'presidio:';

/** The India recognizers, off in Presidio's default registry, on in the "India" configuration. */
export const INDIA_RECOGNIZERS = [
  'InAadhaarRecognizer',
  'InPanRecognizer',
  'InPassportRecognizer',
  'InVoterRecognizer',
] as const;

export interface PresidioDetection {
  readonly type: string;
  /** UTF-16 offsets into the text. */
  readonly start: number;
  readonly end: number;
  readonly score: number;
}

/** A Presidio answer that is not what the comparison can score. */
export class PresidioAnswerError extends Error {
  constructor(reason: string) {
    // The reason names a field or an index, never text.
    super(`unusable Presidio answer: ${reason}`);
    this.name = 'PresidioAnswerError';
  }
}

/**
 * For each code-point offset 0..n, the UTF-16 offset it starts at (the
 * last entry is the text's length).
 */
export function codePointOffsets(text: string): number[] {
  const offsets = [0];
  let units = 0;
  for (const char of text) {
    units += char.length;
    offsets.push(units);
  }
  return offsets;
}

const isInteger = (value: unknown): value is number => Number.isInteger(value);

/**
 * The detections in Presidio's `/analyze` answer for `text`, with UTF-16
 * offsets and this project's type names. Throws PresidioAnswerError on
 * anything but an array of entries with an entity type, a non-empty
 * in-range span and a score from 0 to 1.
 */
export function toDetections(text: string, answer: unknown): PresidioDetection[] {
  if (!Array.isArray(answer)) throw new PresidioAnswerError('not an array');
  const offsets = codePointOffsets(text);
  const last = offsets.length - 1;
  return answer.map((entry: unknown, i): PresidioDetection => {
    if (typeof entry !== 'object' || entry === null) {
      throw new PresidioAnswerError(`entry ${i} is not an object`);
    }
    const { entity_type: entity, start, end, score } = entry as Record<string, unknown>;
    if (typeof entity !== 'string' || entity === '') {
      throw new PresidioAnswerError(`entry ${i} has no entity_type`);
    }
    if (!isInteger(start) || !isInteger(end) || start < 0 || end <= start || end > last) {
      throw new PresidioAnswerError(`entry ${i} has no usable span`);
    }
    if (typeof score !== 'number' || !(score >= 0 && score <= 1)) {
      throw new PresidioAnswerError(`entry ${i} has no usable score`);
    }
    return {
      type: Object.hasOwn(ENTITY_TYPES, entity)
        ? ENTITY_TYPES[entity]!
        : `${UNMAPPED_PREFIX}${entity}`,
      start: offsets[start]!,
      end: offsets[end]!,
      score,
    };
  });
}

/**
 * A synchronous detector over answers fetched beforehand (the scorer is
 * synchronous): the detections for each text at or above `threshold`.
 * A text that was never fetched is an error, not "nothing found".
 */
export function presidioDetector(
  answers: ReadonlyMap<string, readonly PresidioDetection[]>,
  threshold: number,
): Detector {
  return (text) => {
    const found = answers.get(text);
    if (found === undefined) throw new Error('no Presidio answer for a text (fetch it first)');
    return found.filter((d) => d.score >= threshold);
  };
}

/**
 * Presidio's default recognizer registry with the named recognizers
 * switched on: in each one's entry, its one `enabled: false` line becomes
 * `enabled: true`. Throws unless each name has exactly one entry, holding
 * exactly one such line; nothing else in the file changes.
 */
export function enableRecognizers(yaml: string, names: readonly string[]): string {
  const lines = yaml.split('\n');
  const entryStart = /^\s*- name:\s*(\S+)\s*$/;
  for (const name of names) {
    const starts = lines.flatMap((line, i) => (entryStart.exec(line)?.[1] === name ? [i] : []));
    if (starts.length !== 1) {
      throw new Error(`${name}: ${starts.length} entries in the registry, expected 1`);
    }
    const from = starts[0]! + 1;
    const next = lines.findIndex((line, i) => i >= from && entryStart.test(line));
    const to = next === -1 ? lines.length : next;
    const switches = [];
    for (let i = from; i < to; i++)
      if (/^\s*enabled:\s*false\s*$/.test(lines[i]!)) switches.push(i);
    if (switches.length !== 1) {
      throw new Error(`${name}: ${switches.length} "enabled: false" lines, expected 1`);
    }
    lines[switches[0]!] = lines[switches[0]!]!.replace('false', 'true');
  }
  return lines.join('\n');
}
