// Mutations of the generic number's value key (bug-log 90), for
// scripts/mutate.ts:
//
//   npx tsx scripts/mutate.ts --out <dir outside the repo> scripts/mutations/number-key.ts
//
// Written with the change they check, on 2026-12-26. NK1 is the bug.

import type { Mutation } from '../mutate.js';

const REDACT = 'src/redaction/redact.ts';
const TESTS = ['test/unit/redaction/redact-policy.test.ts'];
const FIND = "return normalised.replace(/[-\\u2010-\\u2015\\u2212]/g, '');";

export const MUTATIONS: readonly Mutation[] = [
  {
    id: 'NK1',
    what: 'the key is the digits alone',
    file: REDACT,
    tests: TESTS,
    find: FIND,
    replace: "return normalised.replace(/[^0-9]+/g, '');",
  },
  {
    id: 'NK2',
    what: 'the key ignores case',
    file: REDACT,
    tests: TESTS,
    find: FIND,
    replace: "return normalised.replace(/[-\\u2010-\\u2015\\u2212]/g, '').toUpperCase();",
  },
  {
    id: 'NK3',
    what: 'the key keeps hyphens and dashes',
    file: REDACT,
    tests: TESTS,
    find: FIND,
    replace: 'return normalised;',
  },
  {
    id: 'NK4',
    what: 'the key ignores dots and brackets',
    file: REDACT,
    tests: TESTS,
    find: FIND,
    replace: "return normalised.replace(/[^\\p{L}\\p{N}_]/gu, '');",
  },
];
