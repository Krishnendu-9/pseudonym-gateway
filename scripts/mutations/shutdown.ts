// Mutations of the shutdown drain (ADR-053), for scripts/mutate.ts:
//
//   npx tsx scripts/mutate.ts --out <dir outside the repo> scripts/mutations/shutdown.ts
//
// Written with the change they check, on 2026-11-30. SD5 is the code as
// first written (bug-log 78): without the sweep, a client's keep-alive
// connection holds close() open past the deadline. Under SD5 the real-server
// tests also time out in their afterEach (30 s), since the server never
// closes; that is the bug, not the runner.

import type { Mutation } from '../mutate.js';

const SHUTDOWN = 'src/shutdown.ts';
const TESTS = ['test/unit/shutdown.test.ts'];

export const MUTATIONS: readonly Mutation[] = [
  {
    id: 'SD1',
    what: 'a second signal is ignored instead of exiting at once',
    file: SHUTDOWN,
    tests: TESTS,
    find: 'if (stopping) {',
    replace: 'if (false) {',
  },
  {
    id: 'SD2',
    what: 'the deadline exits with 0, as if the drain had finished',
    file: SHUTDOWN,
    tests: TESTS,
    find: 'exiting with requests still open`);\n      options.exit(1);',
    replace: 'exiting with requests still open`);\n      options.exit(0);',
  },
  {
    id: 'SD3',
    what: 'the deadline is left running after a drain that ended in time',
    file: SHUTDOWN,
    tests: TESTS,
    find: '    clearTimeout(deadline);\n',
    replace: '\n',
  },
  {
    id: 'SD4',
    what: 'a close that fails exits with 0',
    file: SHUTDOWN,
    tests: TESTS,
    find: "closing the server: exiting');\n        options.exit(1);",
    replace: "closing the server: exiting');\n        options.exit(0);",
  },
  {
    id: 'SD5',
    what: 'no idle connections are closed while draining',
    file: SHUTDOWN,
    tests: TESTS,
    find: 'const sweep = setInterval(options.closeIdle, IDLE_SWEEP_MS);',
    replace: 'const sweep = setInterval(() => undefined, IDLE_SWEEP_MS);',
  },
  {
    id: 'SD6',
    what: 'the idle sweep keeps running after the drain',
    file: SHUTDOWN,
    tests: TESTS,
    find: '    clearInterval(sweep);\n',
    replace: '\n',
  },
  {
    id: 'SD7',
    what: "the deadline is Docker's whole 10 s",
    file: SHUTDOWN,
    tests: TESTS,
    find: 'export const SHUTDOWN_DEADLINE_MS = 8_000;',
    replace: 'export const SHUTDOWN_DEADLINE_MS = 10_000;',
  },
];
