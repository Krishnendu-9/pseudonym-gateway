// ai4privacy's pii-masking-200k, English file (ADR-062): a labelled dataset
// this project's author did not write, read into this project's shape.
//
// Each JSONL record has `source_text` and `privacy_mask`, a list of
// { value, start, end, label }. The offsets count code points (checked on
// the whole file on 2026-12-19: the only items that disagree with UTF-16
// offsets are in the one record with text outside the Basic Multilingual
// Plane, and they match as code points), so they are converted.
//
// Its 56 labels are not this project's types. A label maps to a type only
// where both mean the same thing (LABEL_TYPES). Every other labelled span
// is IGNORED: not scored, and a detection that touches only such spans is
// dropped from both systems' counts, so neither is charged with an
// over-redaction for covering, say, a street name.
//
// The file is synthetic, but holds card and account numbers: it is read
// from outside the repository, never committed, and no text or value from
// it is ever printed (rule 4).

import type { Span } from '../../src/detection/normalise.js';
import type { Detector } from '../score.js';
import type { LabelledCase, PersonalType } from '../types.js';
import { codePointOffsets } from './presidio.js';

/** ai4privacy label → this project's type, where both mean the same thing. */
export const LABEL_TYPES: Readonly<Record<string, PersonalType>> = {
  FIRSTNAME: 'PERSON',
  MIDDLENAME: 'PERSON',
  LASTNAME: 'PERSON',
  EMAIL: 'EMAIL',
  PHONENUMBER: 'PHONE',
  CREDITCARDNUMBER: 'CARD',
  IP: 'IP',
  IPV4: 'IP',
  IPV6: 'IP',
  DOB: 'DOB',
  ACCOUNTNUMBER: 'NUMBER',
  IBAN: 'NUMBER',
  SSN: 'NUMBER',
};

export type Exclusion = 'unreadable' | 'span mismatch' | 'overlap';

export interface Ai4PrivacyCase {
  readonly labelled: LabelledCase;
  /** Labelled spans of labels with no type here (UTF-16 offsets). */
  readonly ignored: readonly Span[];
}

const VALUE_CHAR = /[\p{L}\p{N}]/u;

/**
 * One JSONL line as a case, or why it is left out: a line that is not a
 * record, a span whose text is not its value, or overlapping spans.
 */
export function readRecord(line: string): Ai4PrivacyCase | Exclusion {
  let record: unknown;
  try {
    record = JSON.parse(line);
  } catch {
    return 'unreadable';
  }
  if (typeof record !== 'object' || record === null) return 'unreadable';
  const { source_text: text, privacy_mask: mask, id } = record as Record<string, unknown>;
  if (typeof text !== 'string' || !Array.isArray(mask)) return 'unreadable';
  const offsets = codePointOffsets(text);
  const spans: { start: number; end: number; label: string }[] = [];
  for (const item of mask as unknown[]) {
    if (typeof item !== 'object' || item === null) return 'unreadable';
    const { value, start, end, label } = item as Record<string, unknown>;
    if (
      typeof value !== 'string' ||
      typeof label !== 'string' ||
      !Number.isInteger(start) ||
      !Number.isInteger(end)
    ) {
      return 'unreadable';
    }
    const from = offsets[start as number];
    const to = offsets[end as number];
    if (from === undefined || to === undefined || from >= to || text.slice(from, to) !== value) {
      return 'span mismatch';
    }
    spans.push({ start: from, end: to, label });
  }
  spans.sort((a, b) => a.start - b.start);
  if (spans.some((span, i) => i > 0 && span.start < spans[i - 1]!.end)) return 'overlap';

  const caseId = `ai4privacy-${String(id)}`;
  const pieces = [];
  const ignored: Span[] = [];
  for (const [i, span] of spans.entries()) {
    const type = Object.hasOwn(LABEL_TYPES, span.label) ? LABEL_TYPES[span.label]! : undefined;
    if (type === undefined) {
      ignored.push({ start: span.start, end: span.end });
      continue;
    }
    const required: number[] = [];
    for (let at = span.start; at < span.end; at++)
      if (VALUE_CHAR.test(text[at]!)) required.push(at);
    // A value with no letter or digit cannot be leaked by its characters.
    if (required.length === 0) {
      ignored.push({ start: span.start, end: span.end });
      continue;
    }
    pieces.push({ valueId: `${caseId}#${i}`, type, start: span.start, end: span.end, required });
  }
  return {
    labelled: { id: caseId, tags: [], messages: [{ role: 'user', text, pieces }] },
    ignored,
  };
}

/** `count` distinct indices from 0..total-1, in ascending order, the same for the same seed. */
export function sampleIndices(total: number, count: number, seed: number): number[] {
  if (!Number.isInteger(count) || count < 0 || count > total) {
    throw new RangeError(`cannot take ${count} of ${total}`);
  }
  // mulberry32, then a partial Fisher-Yates shuffle.
  let state = seed >>> 0;
  const next = (): number => {
    state = (state + 0x6d2b79f5) >>> 0;
    let t = state;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 2 ** 32;
  };
  const indices = Array.from({ length: total }, (_, i) => i);
  for (let i = 0; i < count; i++) {
    const j = i + Math.floor(next() * (total - i));
    [indices[i], indices[j]] = [indices[j]!, indices[i]!];
  }
  return indices.slice(0, count).sort((a, b) => a - b);
}

/**
 * A detector with every detection dropped that touches an ignored span
 * and no labelled value's characters. Applied to both systems alike.
 */
export function withoutIgnored(detector: Detector, cases: readonly Ai4PrivacyCase[]): Detector {
  const byText = new Map(cases.map((c) => [c.labelled.messages[0]!.text, c]));
  return (text) => {
    const found = detector(text);
    const known = byText.get(text);
    if (known === undefined) return found;
    const required = new Set(known.labelled.messages[0]!.pieces.flatMap((p) => p.required));
    return found.filter((d) => {
      const touchesIgnored = known.ignored.some((s) => d.start < s.end && s.start < d.end);
      if (!touchesIgnored) return true;
      for (let at = d.start; at < d.end; at++) if (required.has(at)) return true;
      return false;
    });
  };
}
