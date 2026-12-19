// Mutations of the Presidio comparison (ADR-062), for scripts/mutate.ts:
//
//   npx tsx scripts/mutate.ts --out <dir outside the repo> scripts/mutations/presidio.ts
//
// Written with the change they check, on 2026-12-19, before the measured
// run: each is a way the comparison could score one system wrongly
// without failing loudly. PR1 and AI4 are the offset conventions (a wrong
// one shifts every span after an emoji); PR7 would score a text never sent
// to Presidio as "nothing found".

import type { Mutation } from '../mutate.js';

const PRESIDIO = 'eval/presidio/presidio.ts';
const AI4PRIVACY = 'eval/presidio/ai4privacy.ts';
const COMPARE = 'eval/presidio/compare.ts';
const TESTS = [
  'test/unit/eval/presidio/presidio.test.ts',
  'test/unit/eval/presidio/ai4privacy.test.ts',
  'test/unit/eval/presidio/compare.test.ts',
];

export const MUTATIONS: readonly Mutation[] = [
  {
    id: 'PR1',
    what: 'code points counted as UTF-16 units: spans after an emoji shift',
    file: PRESIDIO,
    tests: TESTS,
    find: 'units += char.length;',
    replace: 'units += 1;',
  },
  {
    id: 'PR2',
    what: "Presidio's start is used unconverted",
    file: PRESIDIO,
    tests: TESTS,
    find: 'start: offsets[start]!,',
    replace: 'start,',
  },
  {
    id: 'PR3',
    what: 'a span past the end of the text is accepted',
    file: PRESIDIO,
    tests: TESTS,
    find: 'end <= start || end > last',
    replace: 'end <= start',
  },
  {
    id: 'PR4',
    what: 'any number is a score, NaN and out-of-range included',
    file: PRESIDIO,
    tests: TESTS,
    find: "if (typeof score !== 'number' || !(score >= 0 && score <= 1)) {",
    replace: "if (typeof score !== 'number') {",
  },
  {
    id: 'PR5',
    what: 'an entity named like a built-in property is taken as a mapping',
    file: PRESIDIO,
    tests: TESTS,
    find: 'type: Object.hasOwn(ENTITY_TYPES, entity)',
    replace: 'type: ENTITY_TYPES[entity] !== undefined',
  },
  {
    id: 'PR6',
    what: 'a detection exactly at the threshold is dropped',
    file: PRESIDIO,
    tests: TESTS,
    find: 'd.score >= threshold',
    replace: 'd.score > threshold',
  },
  {
    id: 'PR7',
    what: 'a text never sent to Presidio is scored as nothing found',
    file: PRESIDIO,
    tests: TESTS,
    find: "if (found === undefined) throw new Error('no Presidio answer for a text (fetch it first)');",
    replace: 'if (found === undefined) return [];',
  },
  {
    id: 'PR8',
    what: "a recognizer's switch is looked for past the end of its own entry",
    file: PRESIDIO,
    tests: TESTS,
    find: 'const to = next === -1 ? lines.length : next;',
    replace: 'const to = lines.length;',
  },
  {
    id: 'AI1',
    what: 'separators inside a value are required too',
    file: AI4PRIVACY,
    tests: TESTS,
    find: 'if (VALUE_CHAR.test(text[at]!)) required.push(at);',
    replace: 'required.push(at);',
  },
  {
    id: 'AI2',
    what: 'a span that does not hold its value is accepted',
    file: AI4PRIVACY,
    tests: TESTS,
    find: 'from >= to || text.slice(from, to) !== value',
    replace: 'from >= to',
  },
  {
    id: 'AI3',
    what: 'overlapping spans are accepted',
    file: AI4PRIVACY,
    tests: TESTS,
    find: "if (spans.some((span, i) => i > 0 && span.start < spans[i - 1]!.end)) return 'overlap';",
    replace: '',
  },
  {
    id: 'AI4',
    what: "ai4privacy's start offset is read as UTF-16, not code points",
    file: AI4PRIVACY,
    tests: TESTS,
    find: 'const from = offsets[start as number];',
    replace: 'const from = start as number;',
  },
  {
    id: 'AI5',
    what: 'a mapped span with no letter or digit is scored as a value',
    file: AI4PRIVACY,
    tests: TESTS,
    find: 'if (required.length === 0) {',
    replace: 'if (false) {',
  },
  {
    id: 'AI6',
    what: 'the sample is the first records, whatever the seed',
    file: AI4PRIVACY,
    tests: TESTS,
    find: 'const j = i + Math.floor(next() * (total - i));',
    replace: 'const j = i;',
  },
  {
    id: 'AI7',
    what: 'a detection touching an ignored span is dropped even when it covers a value',
    file: AI4PRIVACY,
    tests: TESTS,
    find: 'for (let at = d.start; at < d.end; at++) if (required.has(at)) return true;',
    replace: '',
  },
  {
    id: 'AI8',
    what: 'ignored spans drop nothing',
    file: AI4PRIVACY,
    tests: TESTS,
    find: 'if (!touchesIgnored) return true;',
    replace: 'return true;',
  },
  {
    id: 'CO1',
    what: 'covering a NOT piece counts as covering a personal value',
    file: COMPARE,
    tests: TESTS,
    find: "message.pieces.filter((p) => p.type !== 'NOT').flatMap((p) => p.required),",
    replace: 'message.pieces.flatMap((p) => p.required),',
  },
  {
    id: 'CO2',
    what: 'a detection touching a value counts as an over-redaction',
    file: COMPARE,
    tests: TESTS,
    find: 'if (!personal) count++;',
    replace: 'count++;',
  },
  {
    id: 'CO3',
    what: 'systems that scored different datasets are compared anyway',
    file: COMPARE,
    tests: TESTS,
    find: 'if (system.score.messages !== first.score.messages) {',
    replace: 'if (false) {',
  },
];
