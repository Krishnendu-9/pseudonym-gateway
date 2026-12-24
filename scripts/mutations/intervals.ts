// Mutations of the held-out intervals (ADR-064), for scripts/mutate.ts:
//
//   npx tsx scripts/mutate.ts --out <dir outside the repo> scripts/mutations/intervals.ts
//
// Written with the change they check, on 2026-12-24. W1 to W4 break the
// Wilson interval or how it is printed; W5 and W6 drop it from the
// held-out table or put it on the generated set's.

import type { Mutation } from '../mutate.js';

const SCORE = 'eval/score.ts';
const REPORT = 'eval/report.ts';
const TESTS = [
  'test/unit/eval/score.test.ts',
  'test/unit/eval/report.test.ts',
  'test/unit/readme-facts.test.ts',
];

export const MUTATIONS: readonly Mutation[] = [
  {
    id: 'W1',
    what: 'a 90% interval instead of 95%',
    file: SCORE,
    tests: TESTS,
    find: 'const Z95 = 1.959963984540054;',
    replace: 'const Z95 = 1.6448536269514722;',
  },
  {
    id: 'W2',
    what: "the textbook interval's half-width, without Wilson's correction",
    file: SCORE,
    tests: TESTS,
    find: '(p * (1 - p)) / whole + z2 / (4 * whole * whole)',
    replace: '(p * (1 - p)) / whole',
  },
  {
    id: 'W3',
    what: 'the high end is cut down instead of rounded up',
    file: SCORE,
    tests: TESTS,
    find: 'const high = (Math.ceil(range.high * 1000) / 10).toFixed(1);',
    replace: 'const high = (Math.floor(range.high * 1000) / 10).toFixed(1);',
  },
  {
    id: 'W4',
    what: 'the low end is rounded up instead of cut down',
    file: SCORE,
    tests: TESTS,
    find: 'const low = (Math.floor(range.low * 1000) / 10).toFixed(1);',
    replace: 'const low = (Math.ceil(range.low * 1000) / 10).toFixed(1);',
  },
  {
    id: 'W5',
    what: 'the held-out table loses its interval column',
    file: REPORT,
    tests: TESTS,
    find: 'scoreTable(input.heldOut, { intervals: true }),',
    replace: 'scoreTable(input.heldOut),',
  },
  {
    id: 'W6',
    what: "the generated set's table gets the interval column too",
    file: REPORT,
    tests: TESTS,
    find: '    scoreTable(input.generated),',
    replace: '    scoreTable(input.generated, { intervals: true }),',
  },
];
