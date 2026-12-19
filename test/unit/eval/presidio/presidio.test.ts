// Presidio's answers in this project's terms (ADR-062). Texts here are
// placeholder letters, never a value.

import { describe, expect, it } from 'vitest';
import {
  codePointOffsets,
  enableRecognizers,
  ENTITY_TYPES,
  INDIA_RECOGNIZERS,
  PresidioAnswerError,
  presidioDetector,
  toDetections,
  UNMAPPED_PREFIX,
  type PresidioDetection,
} from '../../../../eval/presidio/presidio.js';
import { PERSONAL_TYPES } from '../../../../eval/types.js';

// One code point, two UTF-16 units.
const WIDE = String.fromCodePoint(0x1f600);

describe('codePointOffsets', () => {
  it('is the identity for text inside the Basic Multilingual Plane', () => {
    expect(codePointOffsets('abc')).toEqual([0, 1, 2, 3]);
    expect(codePointOffsets('')).toEqual([0]);
  });

  it('counts two units for a character outside it', () => {
    expect(codePointOffsets(`a${WIDE}b`)).toEqual([0, 1, 3, 4]);
  });
});

describe('toDetections', () => {
  const entry = (entity_type: string, start: number, end: number, score = 0.85) => ({
    entity_type,
    start,
    end,
    score,
    analysis_explanation: null,
  });

  it('maps each entity to its type here, and keeps the score', () => {
    expect(toDetections('aa bbbb cc', [entry('EMAIL_ADDRESS', 3, 7, 1)])).toEqual([
      { type: 'EMAIL', start: 3, end: 7, score: 1 },
    ]);
  });

  it('every mapped entity names a type this project scores', () => {
    for (const type of Object.values(ENTITY_TYPES)) expect(PERSONAL_TYPES).toContain(type);
    expect(Object.keys(ENTITY_TYPES)).toEqual([
      'PERSON',
      'EMAIL_ADDRESS',
      'PHONE_NUMBER',
      'CREDIT_CARD',
      'IP_ADDRESS',
      'IN_AADHAAR',
      'IN_PAN',
      'IN_PASSPORT',
      'IN_VOTER',
    ]);
  });

  it('keeps an entity with no counterpart, prefixed, so it is never scored as a type', () => {
    const [found] = toDetections('aa bbbb', [entry('LOCATION', 3, 7)]);
    expect(found!.type).toBe(`${UNMAPPED_PREFIX}LOCATION`);
    expect(PERSONAL_TYPES).not.toContain(found!.type);
    // A built-in property name is an entity like any other, not a mapping.
    expect(toDetections('aa bbbb', [entry('constructor', 3, 7)])[0]!.type).toBe(
      `${UNMAPPED_PREFIX}constructor`,
    );
  });

  it('converts code-point offsets to UTF-16 offsets', () => {
    // "<wide> bbbb": Presidio says [2, 6), JavaScript says [3, 7).
    const text = `${WIDE} bbbb`;
    const [found] = toDetections(text, [entry('PERSON', 2, 6)]);
    expect(text.slice(found!.start, found!.end)).toBe('bbbb');
    expect(found).toMatchObject({ start: 3, end: 7 });
  });

  it('accepts an empty answer, and a span ending at the last code point', () => {
    expect(toDetections('abc', [])).toEqual([]);
    expect(toDetections(`ab${WIDE}`, [entry('PERSON', 0, 3)])[0]).toMatchObject({ end: 4 });
  });

  it.each([
    ['not an array', { results: [] }, 'not an array'],
    ['an entry that is not an object', [null], 'entry 0 is not an object'],
    ['no entity type', [{ start: 0, end: 1, score: 1 }], 'entry 0 has no entity_type'],
    ['an empty entity type', [entry('', 0, 1)], 'entry 0 has no entity_type'],
    ['a negative start', [entry('PERSON', -1, 1)], 'entry 0 has no usable span'],
    ['an empty span', [entry('PERSON', 1, 1)], 'entry 0 has no usable span'],
    ['a span past the end', [entry('PERSON', 0, 4)], 'entry 0 has no usable span'],
    ['a fractional offset', [entry('PERSON', 0.5, 2)], 'entry 0 has no usable span'],
    ['a string offset', [{ ...entry('PERSON', 0, 1), end: '2' }], 'entry 0 has no usable span'],
    ['a score above 1', [entry('PERSON', 0, 1, 1.5)], 'entry 0 has no usable score'],
    ['a negative score', [entry('PERSON', 0, 1, -0.1)], 'entry 0 has no usable score'],
    ['a NaN score', [entry('PERSON', 0, 1, Number.NaN)], 'entry 0 has no usable score'],
    ['no score', [{ entity_type: 'PERSON', start: 0, end: 1 }], 'entry 0 has no usable score'],
  ])('refuses %s', (_name, answer, reason) => {
    const call = () => toDetections('abc', answer);
    expect(call).toThrow(PresidioAnswerError);
    expect(call).toThrow(`unusable Presidio answer: ${reason}`);
  });

  it('names the entry it refuses by its index', () => {
    expect(() => toDetections('abc', [entry('PERSON', 0, 1), entry('PERSON', 2, 9)])).toThrow(
      'entry 1 has no usable span',
    );
  });
});

describe('presidioDetector', () => {
  const answers = new Map<string, PresidioDetection[]>([
    [
      'aaaa',
      [
        { type: 'PERSON', start: 0, end: 2, score: 0.85 },
        { type: 'PHONE', start: 2, end: 4, score: 0.4 },
      ],
    ],
  ]);

  it('gives every detection at threshold 0, and those at or above a threshold', () => {
    expect(presidioDetector(answers, 0)('aaaa')).toHaveLength(2);
    expect(presidioDetector(answers, 0.4)('aaaa')).toHaveLength(2);
    expect(presidioDetector(answers, 0.5)('aaaa')).toEqual([
      { type: 'PERSON', start: 0, end: 2, score: 0.85 },
    ]);
  });

  it('a text with no fetched answer is an error, never "nothing found"', () => {
    expect(() => presidioDetector(answers, 0)('bbbb')).toThrow('no Presidio answer');
  });
});

describe('enableRecognizers', () => {
  const REGISTRY = [
    'supported_languages:',
    '  - en',
    'recognizers:',
    '  - name: CreditCardRecognizer',
    '    type: predefined',
    '  - name: InPanRecognizer',
    '    supported_languages:',
    '    - en',
    '    type: predefined',
    '    enabled: false',
    '    country_code: in',
    '  - name: InVoterRecognizer',
    '    type: predefined',
    '    enabled: false',
    '    country_code: in',
    '  - name: UsSsnRecognizer',
    '    enabled: false',
    '',
  ].join('\n');

  it('switches on exactly the named entries, and changes nothing else', () => {
    const out = enableRecognizers(REGISTRY, ['InPanRecognizer', 'InVoterRecognizer']);
    const before = REGISTRY.split('\n');
    const after = out.split('\n');
    expect(after).toHaveLength(before.length);
    const changed = after.flatMap((line, i) => (line === before[i] ? [] : [i]));
    expect(changed).toEqual([9, 13]);
    expect(after[9]).toBe('    enabled: true');
    expect(after[13]).toBe('    enabled: true');
    expect(after[16]).toBe('    enabled: false');
  });

  it('the last entry in the file is found too', () => {
    expect(enableRecognizers(REGISTRY, ['UsSsnRecognizer']).split('\n')[16]).toBe(
      '    enabled: true',
    );
  });

  it('refuses a name with no entry, or with two', () => {
    expect(() => enableRecognizers(REGISTRY, ['InAadhaarRecognizer'])).toThrow(
      'InAadhaarRecognizer: 0 entries in the registry, expected 1',
    );
    const twice = `${REGISTRY}  - name: InPanRecognizer\n    enabled: false\n`;
    expect(() => enableRecognizers(twice, ['InPanRecognizer'])).toThrow(
      'InPanRecognizer: 2 entries in the registry, expected 1',
    );
  });

  it('refuses an entry that is already on, or has no switch, rather than guess', () => {
    expect(() => enableRecognizers(REGISTRY, ['CreditCardRecognizer'])).toThrow(
      'CreditCardRecognizer: 0 "enabled: false" lines, expected 1',
    );
  });

  it('a name only matches a whole entry name', () => {
    expect(() => enableRecognizers(REGISTRY, ['InPan'])).toThrow('0 entries');
  });

  it('names the four India recognizers', () => {
    expect(INDIA_RECOGNIZERS).toEqual([
      'InAadhaarRecognizer',
      'InPanRecognizer',
      'InPassportRecognizer',
      'InVoterRecognizer',
    ]);
  });
});
