import { format } from 'prettier';
import { describe, expect, it } from 'vitest';
import type { StoredDataset } from '../../../eval/baseline.js';
import {
  echoColumns,
  echoTable,
  overRedactionTable,
  RESULTS_END,
  RESULTS_START,
  resultsBlock,
  scoreTable,
  sentTable,
  shapeTable,
  sumEcho,
  withResultsBlock,
} from '../../../eval/report.js';
import type { EchoScore } from '../../../eval/echo.js';
import { HELD_BACK_RULES } from '../../../src/redaction/restore.js';
import type { DatasetScore, TypeScore } from '../../../eval/score.js';
import { PERSONAL_TYPES } from '../../../eval/types.js';

const empty: TypeScore = {
  values: 0,
  redacted: 0,
  typed: 0,
  partial: 0,
  missed: 0,
  detections: 0,
  rightType: 0,
  otherPersonal: 0,
  notPersonal: 0,
};

const dataset = (rows: Partial<Record<string, Partial<TypeScore>>>): StoredDataset => ({
  cases: 5,
  messages: 6,
  types: Object.fromEntries(
    PERSONAL_TYPES.map((type) => [type, { ...empty, ...rows[type] }]),
  ) as StoredDataset['types'],
});

const SCORE = dataset({
  AADHAAR: {
    values: 3,
    redacted: 2,
    typed: 2,
    partial: 1,
    detections: 4,
    rightType: 2,
    notPersonal: 1,
  },
  NUMBER: { detections: 7, otherPersonal: 1, notPersonal: 6 },
  PERSON: { values: 9, missed: 9 },
});

describe('scoreTable', () => {
  it('one row per type that has values or detections, counts beside cut percentages', () => {
    expect(scoreTable(SCORE).split('\n')).toEqual([
      '| Type    | Values | Redacted (any type) | Partly redacted | Recall (right type) | Precision (right type) | F1    | Over-redactions |',
      '| ------- | ------ | ------------------- | --------------- | ------------------- | ---------------------- | ----- | --------------- |',
      '| AADHAAR | 3      | 2/3 (66.6%)         | 1               | 2/3 (66.6%)         | 2/4 (50.0%)            | 57.1% | 1               |',
      '| NUMBER  | 0      | -                   | 0               | -                   | 0/7 (0.0%)             | -     | 6               |',
      '| PERSON  | 9      | 0/9 (0.0%)          | 0               | 0/9 (0.0%)          | -                      | -     | 0               |',
    ]);
  });

  it('is laid out exactly as Prettier would lay it out', async () => {
    const markdown = `${scoreTable(SCORE)}\n`;
    expect(await format(markdown, { parser: 'markdown' })).toBe(markdown);
  });

  it('with intervals, adds the 95% Wilson interval of "Redacted" after it (ADR-064)', async () => {
    const lines = scoreTable(SCORE, { intervals: true }).split('\n');
    expect(lines[0]).toContain(
      '| Redacted (any type) | Redacted, 95% interval | Partly redacted |',
    );
    // AADHAAR 2/3: 20.7% to 93.9%; NUMBER has no values; PERSON 0/9, whose
    // high end, 0.29914..., rounds up to 30.0.
    const cells = (line: string): string[] => line.split('|').map((cell) => cell.trim());
    expect(cells(lines[2]!).slice(3, 5)).toEqual(['2/3 (66.6%)', '20.7% to 93.9%']);
    expect(cells(lines[3]!).slice(3, 5)).toEqual(['-', '-']);
    expect(cells(lines[4]!).slice(3, 5)).toEqual(['0/9 (0.0%)', '0.0% to 30.0%']);
    const markdown = `${scoreTable(SCORE, { intervals: true })}\n`;
    expect(await format(markdown, { parser: 'markdown' })).toBe(markdown);
  });

  it('a stored dataset older than a type has no row for it, and no crash', () => {
    const older = Object.fromEntries(Object.entries(SCORE.types).filter(([t]) => t !== 'DOB'));
    expect(scoreTable({ ...SCORE, types: older as StoredDataset['types'] })).toBe(
      scoreTable(SCORE),
    );
  });
});

describe('shapeTable', () => {
  const SHAPES = {
    'line-break': { values: 12, redacted: 11, partial: 1, typed: 9, overRedactions: 0 },
    contained: { values: 3, redacted: 0, partial: 2, typed: 0, overRedactions: 4 },
  };

  it('one row per shape, in the order given, counts beside cut percentages', () => {
    expect(shapeTable(SHAPES).split('\n')).toEqual([
      '| Written as | Values | Redacted (any type) | Partly redacted | Recall (right type) | Over-redactions |',
      '| ---------- | ------ | ------------------- | --------------- | ------------------- | --------------- |',
      '| line-break | 12     | 11/12 (91.6%)       | 1               | 9/12 (75.0%)        | 0               |',
      '| contained  | 3      | 0/3 (0.0%)          | 2               | 0/3 (0.0%)          | 4               |',
    ]);
  });

  it('is laid out exactly as Prettier would lay it out', async () => {
    const markdown = `${shapeTable(SHAPES)}\n`;
    expect(await format(markdown, { parser: 'markdown' })).toBe(markdown);
  });
});

describe('overRedactionTable', () => {
  const withOver = (overRedactions: DatasetScore['overRedactions']): DatasetScore => ({
    ...SCORE,
    overRedactions,
    shapes: {},
  });

  it('kinds in rows, detection types in columns, a total', () => {
    const text = overRedactionTable(
      withOver({ 'plain text': { PHONE: 2 }, 'NOT.order': { NUMBER: 5, PHONE: 1 } }),
    );
    expect(text.split('\n')).toEqual([
      '| Redacted though not personal | PHONE | NUMBER | Total |',
      '| ---------------------------- | ----- | ------ | ----- |',
      '| NOT.order                    | 1     | 5      | 6     |',
      '| plain text                   | 2     |        | 2     |',
    ]);
  });

  it('says so when there are none', () => {
    expect(overRedactionTable(withOver({}))).toBe('No over-redactions.');
    expect(overRedactionTable(withOver({}), 'hidden')).toBe('No over-redactions.');
  });

  // A label is text the set's author typed; the held-out report never shows it.
  it('with labels hidden, every lookalike is one row and no label is printed', () => {
    const text = overRedactionTable(
      withOver({
        'plain text': { PHONE: 2 },
        'NOT.order': { NUMBER: 5, PHONE: 1 },
        'NOT.tracking': { PHONE: 3 },
        'NOT.unlabelled': { NUMBER: 1 },
      }),
      'hidden',
    );
    expect(text.split('\n')).toEqual([
      '| Redacted though not personal | PHONE | NUMBER | Total |',
      '| ---------------------------- | ----- | ------ | ----- |',
      '| lookalike                    | 4     | 6      | 10    |',
      '| plain text                   | 2     |        | 2     |',
    ]);
    expect(text).not.toMatch(/order|tracking|NOT\./);
  });
});

describe('resultsBlock', () => {
  const input = { measuredOn: '2026-09-30', generated: { ...SCORE, seed: 42 }, heldOut: null };

  it('says when and how it was measured, on how much, and that one author wrote both', () => {
    const block = resultsBlock(input);
    expect(block.startsWith(`${RESULTS_START}\n`)).toBe(true);
    expect(block.endsWith(`\n${RESULTS_END}`)).toBe(true);
    expect(block).toContain('_Measured on 2026-09-30 (UTC date) by `npm run eval`.');
    expect(block).toContain(
      '**Generated dataset, main cases** (seed 42; 6 messages in 5 cases, 12 labelled personal values). Its generator and the detectors share an author',
    );
    expect(block).toContain(scoreTable(SCORE));
  });

  it('says plainly when the held-out set has not been measured', () => {
    expect(resultsBlock(input)).toContain('**Held-out adversarial dataset:** not measured yet.');
  });

  it('shows the held-out table once there is one', () => {
    const heldOut = dataset({ PAN: { values: 2, redacted: 1, typed: 1, missed: 1 } });
    const block = resultsBlock({ ...input, heldOut });
    expect(block).toContain(
      '**Held-out adversarial dataset** (drafted with AI assistance in a separate session that did not write the detectors, then reviewed by the author; never run against the detectors before it was committed, and never used for tuning; 6 messages in 5 cases, 2 labelled personal values).',
    );
    // What the set is not, and must not be called.
    expect(block).not.toMatch(/hand-written|by hand|someone else/);
    // Its table carries the interval column; the generated set's does not.
    expect(block).toContain('read the 95% interval (Wilson score, ADR-064)');
    expect(block).toContain(scoreTable(heldOut, { intervals: true }));
    expect(block).toContain(scoreTable(SCORE));
    expect(block).not.toContain('not measured yet');
  });

  it('is already in Prettier’s format, with and without the held-out table', async () => {
    for (const heldOut of [null, dataset({ PAN: { values: 2, redacted: 2, typed: 2 } })]) {
      const markdown = `# Title\n\n${resultsBlock({ ...input, heldOut })}\n\nAfter.\n`;
      expect(await format(markdown, { parser: 'markdown' })).toBe(markdown);
    }
  });

  it('shows the shape block apart, after the main table, when there are shapes, and only then', async () => {
    const shapes = {
      'line-break': { values: 12, redacted: 11, partial: 1, typed: 9, overRedactions: 0 },
      contained: { values: 3, redacted: 0, partial: 2, typed: 0, overRedactions: 4 },
    };
    const block = resultsBlock({ ...input, generated: { ...SCORE, seed: 42, shapes } });
    expect(block).toContain(
      `${scoreTable(SCORE)}\n\n**Generated dataset, shape block** (15 labelled personal values, in cases apart from the main ones).`,
    );
    expect(block).toContain(
      `they are not part of the numbers above.\n\n${shapeTable(shapes)}\n\n**Held-out`,
    );
    expect(resultsBlock(input)).not.toContain('shape block');
    const markdown = `# Title\n\n${block}\n\nAfter.\n`;
    expect(await format(markdown, { parser: 'markdown' })).toBe(markdown);
  });
});

describe('withResultsBlock', () => {
  const block = `${RESULTS_START}\nnew\n${RESULTS_END}`;

  it('replaces what is between the markers, markers included', () => {
    const page = `before\n${RESULTS_START}\nold\n${RESULTS_END}\nafter\n`;
    expect(withResultsBlock(page, block)).toBe(`before\n${block}\nafter\n`);
  });

  it('changes nothing when the block is already current', () => {
    const page = `before\n${block}\nafter\n`;
    expect(withResultsBlock(page, block)).toBe(page);
  });

  it('returns undefined when the page has no markers, or has them the wrong way round', () => {
    expect(withResultsBlock('no markers', block)).toBeUndefined();
    expect(withResultsBlock(`${RESULTS_START} only`, block)).toBeUndefined();
    expect(withResultsBlock(`${RESULTS_END} ${RESULTS_START}`, block)).toBeUndefined();
  });
});

describe('the echo table (ADR-033)', () => {
  const echo = (scale: number, url = 0): EchoScore => {
    const heldBack = Object.fromEntries(
      HELD_BACK_RULES.map((rule) => [rule, 0]),
    ) as EchoScore['heldBack'];
    return {
      messages: 4 * scale,
      placeholders: 5 * scale,
      restored: 5 * scale - url,
      heldBack: { ...heldBack, url, host: scale },
      exact: 4 * scale - 1,
      firstForm: 1,
      broken: 0,
    };
  };
  const generated = {
    main: echo(1),
    'line-break': echo(2),
    'in-markup': echo(3, 2),
    sheet: echo(4),
  };

  it('sumEcho adds every count, rule by rule', () => {
    const sum = sumEcho([echo(2), echo(4)]);
    expect(sum).toMatchObject({
      messages: 24,
      placeholders: 30,
      restored: 30,
      exact: 22,
      firstForm: 2,
    });
    expect(sum.heldBack).toMatchObject({ host: 6, url: 0, 'bare-space': 0 });
  });

  it('columns: main, in-markup, the other shapes added up, then the held-out set', () => {
    const columns = echoColumns(generated, echo(5));
    expect(columns.map(([name]) => name)).toEqual([
      'Generated, main',
      'Shape block: in-markup',
      'Shape block: other shapes',
      'Held-out',
    ]);
    expect(columns[2]![1]).toEqual(sumEcho([echo(2), echo(4)]));
    expect(echoColumns({}, undefined)).toEqual([]);
  });

  it('one row per count, a column per part, restored as a share of the placeholders', async () => {
    const table = echoTable(echoColumns(generated, undefined));
    const rows = table.split('\n');
    expect(rows[0]).toMatch(
      /^\| Echoed unchanged +\| Generated, main \| Shape block: in-markup \|/,
    );
    expect(rows.find((r) => r.startsWith('| Restored'))).toMatch(
      /\| 5\/5 \(100\.0%\) +\| 13\/15 \(86\.6%\)/,
    );
    expect(rows.find((r) => r.startsWith('| Left: in a URL'))).toMatch(/\| 0 +\| 2 +\| 0 +\|$/);
    expect(rows).toHaveLength(2 + 3 + 8 + 3);
    const markdown = `# Title\n\n${table}\n`;
    expect(await format(markdown, { parser: 'markdown' })).toBe(markdown);
  });

  it('the results block shows it after the held-out table, only once an echo is stored', async () => {
    const input = { measuredOn: '2026-10-02', generated: { ...SCORE, seed: 42 }, heldOut: null };
    expect(resultsBlock(input)).not.toContain('**Echo**');
    const heldOut = {
      ...dataset({ PAN: { values: 2, redacted: 2, typed: 2 } }),
      echo: { all: echo(5) },
    };
    const block = resultsBlock({
      ...input,
      generated: { ...input.generated, echo: generated },
      heldOut,
    });
    expect(block).toContain(`${scoreTable(heldOut, { intervals: true })}\n\n**Echo** (ADR-033)`);
    expect(block).toContain(`${echoTable(echoColumns(generated, echo(5)))}\n\n${RESULTS_END}`);
    const markdown = `# Title\n\n${block}\n\nAfter.\n`;
    expect(await format(markdown, { parser: 'markdown' })).toBe(markdown);
  });
});

describe('the sent table (ADR-040)', () => {
  const generated = {
    main: { values: 1683, sent: 12 },
    'glued-literal': { values: 108, sent: 3 },
    names: { values: 0, sent: 0 },
  };
  const known = [{ part: 'glued-literal', sent: 3, why: 'bug-log 61, ADR-038.' }];

  it('one row per part, then the held-out total; known-failing parts show the number accepted', () => {
    // The names row says it is measured with names off, the default build;
    // the held-out row that it is for reporting only.
    expect(sentTable(generated, { values: 118, sent: 5 }, known)).toBe(
      [
        '| Part                                             | Values | Sent as written | Known and accepted |',
        '| ------------------------------------------------ | ------ | --------------- | ------------------ |',
        '| Generated, main                                  | 1683   | 12/1683 (0.7%)  | -                  |',
        '| Generated, glued-literal                         | 108    | 3/108 (2.7%)    | known-failing: 3   |',
        '| Generated, names (names off, the default build)  | 0      | -               | -                  |',
        '| Held-out (reporting only, never used for tuning) | 118    | 5/118 (4.2%)    | -                  |',
      ].join('\n'),
    );
    expect(sentTable(generated, undefined)).not.toContain('Held-out');
    expect(sentTable(generated, undefined)).not.toContain('known-failing');
  });

  it('the results block shows it last, says what it measures, and lists the known-failing entries', async () => {
    const input = { measuredOn: '2026-10-07', generated: { ...SCORE, seed: 42 }, heldOut: null };
    expect(resultsBlock(input)).not.toContain('**Sent as written**');
    const block = resultsBlock({
      ...input,
      generated: { ...input.generated, sent: generated },
      knownFailing: known,
    });
    expect(block).toContain('**Sent as written** (ADR-040)');
    expect(block).toContain('not what is sent; bugs 58 and 61 showed that the two can differ');
    expect(block).toContain('this count is the one that measures the promise');
    expect(block).toContain(
      'measured with names off, the default build, so no person name is detected and every one is sent',
    );
    expect(block).toContain(
      `${sentTable(generated, undefined, known)}\n\n- Known-failing, \`glued-literal\`: bug-log 61, ADR-038.\n\n${RESULTS_END}`,
    );
    const without = resultsBlock({ ...input, generated: { ...input.generated, sent: generated } });
    expect(without).toContain(`${sentTable(generated, undefined)}\n\n${RESULTS_END}`);
    for (const markdown of [block, without].map((b) => `# Title\n\n${b}\n\nAfter.\n`)) {
      expect(await format(markdown, { parser: 'markdown' })).toBe(markdown);
    }
  });
});
