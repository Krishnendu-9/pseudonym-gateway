// The comparison's over-redaction count and table (ADR-062), on hand-made
// labels: text here is placeholder letters, never a value.

import { describe, expect, it } from 'vitest';
import {
  comparisonTable,
  overRedactions,
  typesPresent,
  type SystemResult,
} from '../../../../eval/presidio/compare.js';
import { score, type Detector } from '../../../../eval/score.js';
import type { LabelledCase, TruthPiece } from '../../../../eval/types.js';

const range = (start: number, end: number): number[] =>
  Array.from({ length: end - start }, (_, i) => start + i);
const piece = (type: TruthPiece['type'], start: number, end: number, id: string): TruthPiece => ({
  valueId: id,
  type,
  start,
  end,
  required: range(start, end),
});

// "aaaa bbbb cccc": an email at [0, 4), a NOT at [5, 9), plain text at [10, 14).
const TEXT = 'aaaa bbbb cccc';
const CASE: LabelledCase = {
  id: 'C',
  tags: [],
  messages: [
    {
      role: 'user',
      text: TEXT,
      pieces: [piece('EMAIL', 0, 4, 'C#1'), { ...piece('NOT', 5, 9, 'C#2'), label: 'order' }],
    },
  ],
};
const found =
  (...spans: [string, number, number][]): Detector =>
  () =>
    spans.map(([type, start, end]) => ({ type, start, end }));

describe('overRedactions', () => {
  it('counts detections of any type that touch no labelled value, NOT pieces included', () => {
    expect(
      overRedactions(
        [CASE],
        found(['EMAIL', 0, 4], ['presidio:DATE_TIME', 10, 14], ['PHONE', 5, 9], ['x', 3, 6]),
      ),
    ).toBe(2);
  });

  it('a detection touching one character of a value is not an over-redaction', () => {
    expect(overRedactions([CASE], found(['x', 3, 12]))).toBe(0);
  });

  it('nothing found, nothing over-redacted', () => {
    expect(overRedactions([CASE], found())).toBe(0);
  });
});

describe('comparisonTable', () => {
  const twoTypes: LabelledCase = {
    id: 'D',
    tags: [],
    messages: [
      {
        role: 'user',
        text: TEXT,
        pieces: [piece('EMAIL', 0, 4, 'D#1'), piece('PERSON', 5, 9, 'D#2')],
      },
    ],
  };
  const system = (name: string, detector: Detector): SystemResult => ({
    name,
    score: score([twoTypes], detector),
    overRedactions: overRedactions([twoTypes], detector),
  });

  it('a row per type present, a cell per system, the total and the over-redactions', () => {
    const table = comparisonTable([
      system('Ours', found(['EMAIL', 0, 4])),
      system('Theirs', found(['presidio:X', 0, 9], ['presidio:Y', 10, 14])),
    ]);
    expect(table.split('\n')).toEqual([
      '| Type | Values | Ours | Theirs |',
      '| ---- | -----: | -----: | -----: |',
      '| EMAIL | 1 | 1 (100.0%) | 1 (100.0%) |',
      '| PERSON | 1 | 0 (0.0%) | 1 (100.0%) |',
      '| All | 2 | 1 (50.0%) | 2 (100.0%) |',
      '| Over-redactions (1 messages) | | 0 | 1 |',
    ]);
  });

  it('typesPresent lists only types with values, in the project order', () => {
    expect(typesPresent(score([twoTypes], found()))).toEqual(['EMAIL', 'PERSON']);
  });

  it('refuses no systems, and systems that scored different datasets', () => {
    expect(() => comparisonTable([])).toThrow('no system');
    const other: SystemResult = {
      name: 'Other',
      score: score([twoTypes, twoTypes], found()),
      overRedactions: 0,
    };
    expect(() => comparisonTable([system('Ours', found()), other])).toThrow('different datasets');
  });
});
