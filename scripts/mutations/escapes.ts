// Mutations of reading JSON escapes (ADR-068, bug-log 89), for
// scripts/mutate.ts:
//
//   npx tsx scripts/mutate.ts --out <dir outside the repo> scripts/mutations/escapes.ts
//
// Written with the change they check, on 2026-12-26. ES1 is the build before
// the change: the no-leak test must fail against it.

import type { Mutation } from '../mutate.js';

const ESCAPES = 'src/detection/escapes.ts';
const DETECT = 'src/detection/detect.ts';
const REDACT = 'src/redaction/redact.ts';
const UNIT = ['test/unit/detection/escapes.test.ts'];

export const MUTATIONS: readonly Mutation[] = [
  {
    id: 'ES1',
    what: 'a text with escapes is read only as written',
    file: DETECT,
    tests: ['test/integration/no-leak.test.ts'],
    find: 'if (decoded === undefined) return written;',
    replace: 'if (decoded === undefined || decoded.text !== original) return written;',
  },
  {
    id: 'ES2',
    what: 'a text with escapes is read only decoded',
    file: DETECT,
    tests: UNIT,
    find: 'resolveRounded([...written, ...hidden])',
    replace: 'resolveRounded([...hidden])',
  },
  {
    id: 'ES3',
    what: 'the letter of a line break is redacted as a number',
    file: DETECT,
    tests: UNIT,
    find: "(d) => d.type !== 'NUMBER' || !decoded.isEscapeLetter(d),",
    replace: '() => true,',
  },
  {
    id: 'ES4',
    what: 'the leftover filter drops any type',
    file: DETECT,
    tests: UNIT,
    find: "(d) => d.type !== 'NUMBER' || !decoded.isEscapeLetter(d),",
    replace: '(d) => !decoded.isEscapeLetter(d),',
  },
  {
    id: 'ES5',
    what: 'the leftover filter drops digits of a \\u escape',
    file: ESCAPES,
    tests: UNIT,
    find: 'return escape?.short === true && end <= escape.end;',
    replace: 'return escape !== undefined && end <= escape.end;',
  },
  {
    id: 'ES6',
    what: 'only one backslash is read as an escape',
    file: ESCAPES,
    tests: UNIT,
    find: 'const BACKSLASHES = /\\\\+(',
    replace: 'const BACKSLASHES = /\\\\(',
  },
  {
    id: 'ES7',
    what: 'upper-case hex digits are not read',
    file: ESCAPES,
    tests: UNIT,
    find: 'u([0-9a-fA-F]{4})',
    replace: 'u([0-9a-f]{4})',
  },
  {
    id: 'ES8',
    what: 'a span ends one character early in the original',
    file: ESCAPES,
    tests: UNIT,
    find: 'end: this.#original(end - 1).end };',
    replace: 'end: this.#original(end - 1).start };',
  },
  {
    id: 'ES9',
    what: 'the value key keeps the escapes',
    file: REDACT,
    tests: UNIT,
    find: '(decodeEscapes(surface)?.text ?? surface)',
    replace: 'surface',
  },
  {
    id: 'ES10',
    what: 'the value key decodes secrets too',
    file: REDACT,
    tests: UNIT,
    find: "type === 'SECRET' ? surface : (",
    replace: '(',
  },
];
