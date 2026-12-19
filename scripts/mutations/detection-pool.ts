// Mutations of the detection pool (ADR-061), for scripts/mutate.ts:
//
//   npx tsx scripts/mutate.ts --out <dir outside the repo> scripts/mutations/detection-pool.ts
//
// Written with the change they check, on 2026-12-19. DP5 brings back a bug
// found while writing the pool, before any test: a client that left
// cleared its job's deadline, so a thread stuck on that job stayed busy
// forever. DP7 keeps the pool but redacts on the event loop anyway: the
// output is the same, so only the timing test (bug-log 79's guard) can
// catch it.

import type { Mutation } from '../mutate.js';

const POOL = 'src/gateway/detection-pool.ts';
const SERVER = 'src/gateway/server.ts';
const WIRING = 'src/config/wiring.ts';
const TESTS = [
  'test/unit/gateway/detection-pool.test.ts',
  'test/integration/detection-pool.test.ts',
  'test/unit/config/wiring.test.ts',
];
const TIMING = ['test/integration/detection-pool.timing.test.ts'];

export const MUTATIONS: readonly Mutation[] = [
  {
    id: 'DP1',
    what: 'the queue is never full: overload waits without limit',
    file: POOL,
    tests: TESTS,
    find: 'if (this.#idleSlot() === undefined && this.#queue.length >= this.#options.maxQueue) {',
    replace: 'if (false) {',
  },
  {
    id: 'DP2',
    what: 'a deadline never stops the thread still running its job',
    file: POOL,
    tests: TESTS,
    find: 'if (slot !== undefined && slot.job === job) void slot.worker.terminate();',
    replace: '',
  },
  {
    id: 'DP3',
    what: 'a crashed thread is treated as one that never started: not replaced',
    file: POOL,
    tests: TESTS,
    find: 'if (slot.ready) {',
    replace: 'if (false) {',
  },
  {
    id: 'DP4',
    what: "a thread's answer is used without checking it fits its texts",
    file: POOL,
    tests: TESTS,
    find: "if (reply.type === 'answer' && fitsTexts(reply.analyses, job.request.texts)) {",
    replace: "if (reply.type === 'answer') {",
  },
  {
    id: 'DP5',
    what: "settling a job clears its deadline: a left client's stuck thread is never stopped",
    file: POOL,
    tests: TESTS,
    find: 'job.settled = true;',
    replace: 'job.settled = true;\n    clearTimeout(job.timer);',
  },
  {
    id: 'DP6',
    what: 'spans out of order or overlapping are accepted',
    file: POOL,
    tests: TESTS,
    find: '!isIndex(end) || start < previousEnd || end <= start',
    replace: '!isIndex(end) || end <= start',
  },
  {
    id: 'DP7',
    what: "the pool's analyses are not used: redaction runs on the event loop again",
    file: SERVER,
    tests: TIMING,
    find: '...(analyses === undefined ? {} : { analyses }),',
    replace: '',
  },
  {
    id: 'DP8',
    what: 'health ignores the pool: no thread left still says ok',
    file: SERVER,
    tests: TESTS,
    find: '&& (pool === undefined || pool.healthy)',
    replace: '',
  },
  {
    id: 'DP9',
    what: 'start-up does not wait for the threads: a broken thread starts a gateway',
    file: SERVER,
    tests: TESTS,
    find: "app.addHook('onReady', async () => pool.ready());",
    replace: '',
  },
  {
    id: 'DP10',
    what: 'the threads never get the name spans: names on, names sent',
    file: SERVER,
    tests: TESTS,
    find: 'texts.map((_text, i) => names?.[i]?.spans),',
    replace: 'texts.map(() => undefined),',
  },
  {
    id: 'DP11',
    what: "the threads never get the policy's allowed types",
    file: SERVER,
    tests: TESTS,
    find: '(config.policy ?? DEFAULT_POLICY).allow,',
    replace: 'DEFAULT_POLICY.allow,',
  },
  {
    id: 'DP12',
    what: 'a started gateway has no pool (serverConfig leaves it out)',
    file: WIRING,
    tests: TESTS,
    find: 'detection: detectionOptions(env),',
    replace: '',
  },
];
