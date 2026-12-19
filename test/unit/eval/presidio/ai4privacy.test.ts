// ai4privacy records in this project's shape (ADR-062). Records here are
// built from placeholder letters; no value from the dataset is used.

import { describe, expect, it } from 'vitest';
import {
  LABEL_TYPES,
  readRecord,
  sampleIndices,
  withoutIgnored,
  type Ai4PrivacyCase,
} from '../../../../eval/presidio/ai4privacy.js';
import type { Detector } from '../../../../eval/score.js';
import { PERSONAL_TYPES } from '../../../../eval/types.js';

const WIDE = String.fromCodePoint(0x1f600);

type Mask = { value: string; start: number; end: number; label: string };
const line = (text: string, mask: Mask[], id: unknown = 7): string =>
  JSON.stringify({ source_text: text, privacy_mask: mask, id, language: 'en', set: 'train' });
const at = (text: string, value: string, label: string, from = 0): Mask => {
  const start = text.indexOf(value, from);
  return { value, start, end: start + value.length, label };
};
const read = (text: string, mask: Mask[]): Ai4PrivacyCase => {
  const result = readRecord(line(text, mask));
  if (typeof result === 'string') throw new Error(result);
  return result;
};

describe('LABEL_TYPES', () => {
  it('maps only the labels that mean one of the types scored here', () => {
    for (const type of Object.values(LABEL_TYPES)) expect(PERSONAL_TYPES).toContain(type);
    expect(LABEL_TYPES).toEqual({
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
    });
  });
});

describe('readRecord', () => {
  it('one user message, a piece per mapped span, its letters and digits required', () => {
    const text = 'Hi Aaaa, ref bb-12 ok';
    const c = read(text, [at(text, 'Aaaa', 'FIRSTNAME'), at(text, 'bb-12', 'SSN')]);
    expect(c.labelled.id).toBe('ai4privacy-7');
    expect(c.labelled.tags).toEqual([]);
    const [message] = c.labelled.messages;
    expect(message!.role).toBe('user');
    expect(message!.text).toBe(text);
    expect(message!.pieces).toEqual([
      { valueId: 'ai4privacy-7#0', type: 'PERSON', start: 3, end: 7, required: [3, 4, 5, 6] },
      // The dash is not a value character.
      { valueId: 'ai4privacy-7#1', type: 'NUMBER', start: 13, end: 18, required: [13, 14, 16, 17] },
    ]);
    expect(c.ignored).toEqual([]);
  });

  it('a label with no type here is ignored, not scored', () => {
    const text = 'at Cccc street';
    const c = read(text, [at(text, 'Cccc', 'STREET')]);
    expect(c.labelled.messages[0]!.pieces).toEqual([]);
    expect(c.ignored).toEqual([{ start: 3, end: 7 }]);
  });

  it('a mapped span with no letter or digit is ignored too', () => {
    const text = 'x --- y';
    const c = read(text, [at(text, '---', 'PHONENUMBER')]);
    expect(c.labelled.messages[0]!.pieces).toEqual([]);
    expect(c.ignored).toEqual([{ start: 2, end: 5 }]);
  });

  it('converts code-point offsets: after a wide character, the span still holds its value', () => {
    const text = `${WIDE} Aaaa`;
    // Code points: the wide character is 1, so "Aaaa" is [2, 6).
    const c = read(text, [{ value: 'Aaaa', start: 2, end: 6, label: 'LASTNAME' }]);
    const [piece] = c.labelled.messages[0]!.pieces;
    expect(text.slice(piece!.start, piece!.end)).toBe('Aaaa');
  });

  it('orders the pieces by position, whatever order the mask lists them in', () => {
    const text = 'Aaaa Bbbb';
    const c = read(text, [at(text, 'Bbbb', 'LASTNAME'), at(text, 'Aaaa', 'FIRSTNAME')]);
    expect(c.labelled.messages[0]!.pieces.map((p) => p.start)).toEqual([0, 5]);
  });

  it.each([
    ['not JSON', '{', 'unreadable'],
    ['not an object', '3', 'unreadable'],
    ['null', 'null', 'unreadable'],
    ['no text', JSON.stringify({ privacy_mask: [] }), 'unreadable'],
    [
      'a mask that is a string',
      JSON.stringify({ source_text: 'a', privacy_mask: '[]' }),
      'unreadable',
    ],
    ['a mask item that is not an object', line('abc', [null as unknown as Mask]), 'unreadable'],
    [
      'a mask item with no label',
      line('abc', [{ value: 'a', start: 0, end: 1 } as Mask]),
      'unreadable',
    ],
    [
      'a mask item with a fractional offset',
      line('abc', [{ value: 'a', start: 0.5, end: 1, label: 'IP' }]),
      'unreadable',
    ],
    [
      'a span past the end',
      line('abc', [{ value: 'c', start: 2, end: 9, label: 'IP' }]),
      'span mismatch',
    ],
    ['an empty span', line('abc', [{ value: '', start: 1, end: 1, label: 'IP' }]), 'span mismatch'],
    [
      'a value not at its span',
      line('abc', [{ value: 'b', start: 0, end: 1, label: 'IP' }]),
      'span mismatch',
    ],
    [
      'overlapping spans',
      line('abcd', [
        { value: 'abc', start: 0, end: 3, label: 'IP' },
        { value: 'cd', start: 2, end: 4, label: 'IP' },
      ]),
      'overlap',
    ],
  ])('leaves out %s', (_name, input, reason) => {
    expect(readRecord(input)).toBe(reason);
  });

  it('accepts spans that touch', () => {
    const text = 'abcd';
    expect(
      typeof readRecord(
        line(text, [
          { value: 'ab', start: 0, end: 2, label: 'IP' },
          { value: 'cd', start: 2, end: 4, label: 'IP' },
        ]),
      ),
    ).toBe('object');
  });
});

describe('sampleIndices', () => {
  it('the same seed gives the same sample; another seed, another', () => {
    const a = sampleIndices(1000, 50, 1);
    expect(sampleIndices(1000, 50, 1)).toEqual(a);
    expect(sampleIndices(1000, 50, 2)).not.toEqual(a);
  });

  it('distinct, ascending and in range', () => {
    const sample = sampleIndices(100, 60, 3);
    expect(new Set(sample).size).toBe(60);
    expect([...sample].sort((x, y) => x - y)).toEqual(sample);
    expect(sample.every((i) => Number.isInteger(i) && i >= 0 && i < 100)).toBe(true);
  });

  it('spreads over the whole range, not just its start', () => {
    const sample = sampleIndices(10_000, 1000, 4);
    expect(sample.filter((i) => i >= 5000).length).toBeGreaterThan(400);
  });

  it('taking everything gives every index; nothing gives none', () => {
    expect(sampleIndices(5, 5, 9)).toEqual([0, 1, 2, 3, 4]);
    expect(sampleIndices(5, 0, 9)).toEqual([]);
  });

  it.each([
    [5, 6],
    [5, -1],
    [5, 1.5],
  ])('refuses %i of %i', (total, count) => {
    expect(() => sampleIndices(total, count, 1)).toThrow(RangeError);
  });
});

describe('withoutIgnored', () => {
  // "Aaaa at Cccc st": a name at [0, 4), an ignored street at [8, 12).
  const TEXT = 'Aaaa at Cccc st';
  const c = read(TEXT, [at(TEXT, 'Aaaa', 'FIRSTNAME'), at(TEXT, 'Cccc', 'STREET')]);
  const detector =
    (found: { start: number; end: number }[]): Detector =>
    () =>
      found.map((d) => ({ ...d, type: 'X' }));

  it('drops a detection that touches only an ignored span', () => {
    expect(withoutIgnored(detector([{ start: 8, end: 12 }]), [c])(TEXT)).toEqual([]);
    expect(withoutIgnored(detector([{ start: 11, end: 15 }]), [c])(TEXT)).toEqual([]);
  });

  it('keeps one that also covers a labelled value, and one that touches neither', () => {
    const kept = [
      { start: 0, end: 12 },
      { start: 13, end: 15 },
    ];
    expect(withoutIgnored(detector(kept), [c])(TEXT)).toEqual(
      kept.map((d) => ({ ...d, type: 'X' })),
    );
  });

  it('a span that only touches the edge of the ignored span is not inside it', () => {
    expect(withoutIgnored(detector([{ start: 5, end: 8 }]), [c])(TEXT)).toHaveLength(1);
    expect(withoutIgnored(detector([{ start: 12, end: 14 }]), [c])(TEXT)).toHaveLength(1);
  });

  it('a text it does not know passes through unchanged', () => {
    expect(withoutIgnored(detector([{ start: 0, end: 1 }]), [c])('other')).toHaveLength(1);
  });
});
