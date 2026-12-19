// The detection pool (ADR-061), driven through fake threads: what it sends,
// when it queues, and every way it fails closed (a full queue, a deadline,
// a client that left, a crash, a thread that never starts, an answer that
// does not fit). The real threads are in test/integration/detection-pool.test.ts.

import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  AnalysisFailed,
  defaultWorkers,
  DetectionPool,
  DetectionStartError,
  fitsTexts,
  serveAnalysis,
  type AnalysisReply,
  type AnalysisRequest,
  type DetectionPoolOptions,
} from '../../../src/gateway/detection-pool.js';
import { DetectionUnavailable, type DetectionFailure } from '../../../src/gateway/errors.js';
import { analyseMessage } from '../../../src/redaction/redact.js';
import { fakeWorkers } from '../../support/fake-detection-worker.js';
import { PUBLISHED_TEST_CARDS } from '../../fixtures/published-test-cards.js';

const CARD = PUBLISHED_TEST_CARDS[0]!.number;
const TEXTS = [`card ${CARD}, mail asha@example.com`, 'nothing here'];
const NO_NAMES = [undefined, undefined];
const NONE = new Set<never>();

const OPTIONS: DetectionPoolOptions = { workers: 1, maxQueue: 2, timeoutMs: 1_000 };

/** A pool on fake threads, each already ready. */
function readyPool(options: Partial<DetectionPoolOptions> = {}) {
  const workers = fakeWorkers();
  const pool = new DetectionPool({ ...OPTIONS, ...options }, workers.start);
  for (const worker of workers.started) worker.ready();
  return { pool, workers };
}

async function failure(promise: Promise<unknown>): Promise<DetectionFailure | string> {
  try {
    await promise;
    return 'resolved';
  } catch (error) {
    return error instanceof DetectionUnavailable ? error.reason : (error as Error).name;
  }
}

afterEach(() => {
  vi.useRealTimers();
});

describe('defaultWorkers', () => {
  it.each([
    [1, 1],
    [2, 1],
    [3, 2],
    [5, 4],
    [12, 4],
  ])('%i CPUs: %i threads', (cpus, workers) => {
    expect(defaultWorkers(cpus)).toBe(workers);
  });

  it("reads this machine's CPUs when given none", () => {
    expect(defaultWorkers()).toBeGreaterThanOrEqual(1);
  });
});

describe('serveAnalysis: the thread side', () => {
  function servedPort() {
    const replies: AnalysisReply[] = [];
    let onMessage!: (request: AnalysisRequest) => void;
    serveAnalysis({
      postMessage: (reply) => replies.push(reply),
      on: (_event, listener) => (onMessage = listener),
    });
    return { replies, send: (request: AnalysisRequest) => onMessage(request) };
  }

  it('says ready first, then answers each request with analyseMessage() of each text', () => {
    const port = servedPort();
    const names = [[{ start: 0, end: 4 }], undefined];
    port.send({ id: 7, texts: TEXTS, names, allow: ['EMAIL'] });
    expect(port.replies).toEqual([
      { type: 'ready' },
      {
        type: 'answer',
        id: 7,
        analyses: [
          analyseMessage(TEXTS[0]!, names[0], new Set(['EMAIL'])),
          analyseMessage(TEXTS[1]!),
        ],
      },
    ]);
  });

  it('a request it cannot analyse is answered "failed", with nothing of the error', () => {
    const port = servedPort();
    port.send({ id: 3, texts: [42 as unknown as string], names: [undefined], allow: [] });
    expect(port.replies.at(-1)).toEqual({ type: 'failed', id: 3 });
  });
});

describe('fitsTexts: an answer is checked against its own texts', () => {
  const good = TEXTS.map((text) => analyseMessage(text));

  it('accepts the real analysis of each text', () => {
    expect(good[0]!.spans.length).toBeGreaterThan(1);
    expect(fitsTexts(good, TEXTS)).toBe(true);
  });

  const span = { start: 5, end: 9, namespace: 'CARD', key: 'k' };
  const one = (analysis: unknown) => [analysis, { reserved: [], spans: [] }];
  it.each([
    ['not an array', 'x'],
    ['one analysis too few', [good[0]]],
    ['an analysis that is not an object', one(null)],
    ['no reserved list', one({ spans: [] })],
    ['no span list', one({ reserved: [] })],
    ['a reserved entry that is not a pair', one({ reserved: [['CARD']], spans: [] })],
    ['a reserved entry of an unknown namespace', one({ reserved: [['NAME', 1]], spans: [] })],
    ['a reserved index that is not a whole number', one({ reserved: [['CARD', 1.5]], spans: [] })],
    ['a span that is not an object', one({ reserved: [], spans: [null] })],
    ['a span past the end of its text', one({ reserved: [], spans: [{ ...span, end: 999 }] })],
    ['an empty span', one({ reserved: [], spans: [{ ...span, end: 5 }] })],
    ['a negative start', one({ reserved: [], spans: [{ ...span, start: -1 }] })],
    ['spans out of order', one({ reserved: [], spans: [span, { ...span, start: 6, end: 8 }] })],
    ['an unknown namespace', one({ reserved: [], spans: [{ ...span, namespace: 'NAME' }] })],
    ['a key that is not text', one({ reserved: [], spans: [{ ...span, key: 3 }] })],
  ])('refuses %s', (_label, value) => {
    expect(fitsTexts(value, TEXTS)).toBe(false);
  });

  it('accepts touching spans and a reserved LITERAL index of 0', () => {
    const touching = one({
      reserved: [['LITERAL', 0]],
      spans: [span, { ...span, start: 9, end: 12, namespace: 'LITERAL' }],
    });
    expect(fitsTexts(touching, TEXTS)).toBe(true);
  });
});

describe('DetectionPool: start-up', () => {
  it('is ready once every thread has said so', async () => {
    const workers = fakeWorkers();
    const pool = new DetectionPool({ ...OPTIONS, workers: 2 }, workers.start);
    let ready = false;
    void pool.ready().then(() => (ready = true));
    workers.started[0]!.ready();
    await Promise.resolve();
    expect(ready).toBe(false);
    workers.started[1]!.ready();
    await pool.ready();
    expect([workers.started.length, pool.healthy]).toEqual([2, true]);
    await pool.close();
  });

  it('refuses when a thread exits before it is ready, and does not replace it', async () => {
    const workers = fakeWorkers();
    const pool = new DetectionPool({ ...OPTIONS, workers: 2 }, workers.start);
    workers.started[0]!.ready();
    workers.started[1]!.exit();
    await expect(pool.ready()).rejects.toBeInstanceOf(DetectionStartError);
    expect([workers.started.length, pool.healthy]).toEqual([2, true]);
    await pool.close();
  });

  it('refuses when the threads take longer than the start timeout', async () => {
    vi.useFakeTimers();
    const workers = fakeWorkers();
    const pool = new DetectionPool(OPTIONS, workers.start, 500);
    vi.advanceTimersByTime(500);
    await expect(pool.ready()).rejects.toBeInstanceOf(DetectionStartError);
    await pool.close();
  });

  it('a request before any thread is ready waits for one', async () => {
    const workers = fakeWorkers();
    const pool = new DetectionPool(OPTIONS, workers.start);
    const analysed = pool.analyse(TEXTS, NO_NAMES, NONE);
    expect(workers.started[0]!.sent).toEqual([]);
    workers.started[0]!.ready();
    workers.started[0]!.answer();
    await expect(analysed).resolves.toEqual(TEXTS.map((text) => analyseMessage(text)));
    await pool.close();
  });
});

describe('DetectionPool: analysis', () => {
  it('sends the texts, the name spans and the allowed types, and resolves with the answer', async () => {
    const { pool, workers } = readyPool();
    const names = [[{ start: 0, end: 4 }], undefined];
    const analysed = pool.analyse(TEXTS, names, new Set(['EMAIL'] as const));
    expect(workers.started[0]!.sent).toEqual([{ id: 0, texts: TEXTS, names, allow: ['EMAIL'] }]);
    workers.started[0]!.answer();
    await expect(analysed).resolves.toEqual([
      analyseMessage(TEXTS[0]!, names[0], new Set(['EMAIL'])),
      analyseMessage(TEXTS[1]!),
    ]);
    await pool.close();
  });

  it('queues while every thread is busy, then sends the next when one answers', async () => {
    const { pool, workers } = readyPool();
    const first = pool.analyse(TEXTS, NO_NAMES, NONE);
    const second = pool.analyse(['b'], [undefined], NONE);
    const worker = workers.started[0]!;
    expect(worker.sent.map((r) => r.id)).toEqual([0]);
    worker.answer();
    await first;
    expect(worker.sent.map((r) => r.id)).toEqual([0, 1]);
    worker.answer();
    await expect(second).resolves.toEqual([analyseMessage('b')]);
    await pool.close();
  });

  it('refuses at once with queue_full when every thread is busy and the queue is full', async () => {
    const { pool } = readyPool({ maxQueue: 1 });
    void pool.analyse(['a'], [undefined], NONE).catch(() => {});
    void pool.analyse(['b'], [undefined], NONE).catch(() => {});
    expect(await failure(pool.analyse(['c'], [undefined], NONE))).toBe('queue_full');
    await pool.close();
  });

  it('with a queue of 0, still takes a request an idle thread can start', async () => {
    const { pool, workers } = readyPool({ maxQueue: 0 });
    const analysed = pool.analyse(['a'], [undefined], NONE);
    expect(await failure(pool.analyse(['b'], [undefined], NONE))).toBe('queue_full');
    workers.started[0]!.answer();
    await expect(analysed).resolves.toHaveLength(1);
    await pool.close();
  });

  it('an answer that does not fit its texts is refused with AnalysisFailed (500)', async () => {
    const { pool, workers } = readyPool();
    const analysed = pool.analyse(TEXTS, NO_NAMES, NONE);
    workers.started[0]!.reply({ type: 'answer', id: 0, analyses: [] });
    expect(await failure(analysed)).toBe('AnalysisFailed');
    await pool.close();
  });

  it('a thread that answers "failed" gives AnalysisFailed, and keeps serving', async () => {
    const { pool, workers } = readyPool();
    const worker = workers.started[0]!;
    const failed = pool.analyse(TEXTS, NO_NAMES, NONE);
    worker.reply({ type: 'failed', id: 0 });
    await expect(failed).rejects.toBeInstanceOf(AnalysisFailed);
    const next = pool.analyse(['b'], [undefined], NONE);
    worker.answer();
    await expect(next).resolves.toHaveLength(1);
    await pool.close();
  });

  it('ignores a reply for another request, and a reply when it has none', async () => {
    const { pool, workers } = readyPool();
    const worker = workers.started[0]!;
    worker.reply({ type: 'answer', id: 99, analyses: [] });
    const analysed = pool.analyse(TEXTS, NO_NAMES, NONE);
    worker.reply({ type: 'answer', id: 99, analyses: [] });
    worker.answer();
    await expect(analysed).resolves.toHaveLength(2);
    await pool.close();
  });
});

describe('DetectionPool: deadlines and clients that leave', () => {
  it('a request still queued at its deadline: timeout, and it is never sent', async () => {
    vi.useFakeTimers();
    const workers = fakeWorkers();
    const pool = new DetectionPool(OPTIONS, workers.start);
    const queued = pool.analyse(['a'], [undefined], NONE);
    vi.advanceTimersByTime(1_000);
    expect(await failure(queued)).toBe('timeout');
    workers.started[0]!.ready();
    expect([workers.started[0]!.sent, workers.started[0]!.terminated]).toEqual([[], false]);
    await pool.close();
  });

  it('a request running at its deadline: timeout, its thread stopped and replaced', async () => {
    vi.useFakeTimers();
    const { pool, workers } = readyPool();
    const stuck = pool.analyse(['a'], [undefined], NONE);
    const queued = pool.analyse(['b'], [undefined], NONE);
    vi.advanceTimersByTime(1_000);
    expect(await failure(stuck)).toBe('timeout');
    expect(await failure(queued)).toBe('timeout');
    expect([workers.started[0]!.terminated, workers.started.length]).toEqual([true, 2]);
    const replacement = workers.started[1]!;
    const next = pool.analyse(['c'], [undefined], NONE);
    replacement.ready();
    replacement.answer();
    await expect(next).resolves.toEqual([analyseMessage('c')]);
    expect(pool.healthy).toBe(true);
    await pool.close();
  });

  it('a client already gone is refused at once', async () => {
    const { pool, workers } = readyPool();
    const controller = new AbortController();
    controller.abort();
    expect(await failure(pool.analyse(['a'], [undefined], NONE, controller.signal))).toBe(
      'aborted',
    );
    expect(workers.started[0]!.sent).toEqual([]);
    await pool.close();
  });

  it('a client that leaves while queued: refused, and its request never sent', async () => {
    const { pool, workers } = readyPool();
    const controller = new AbortController();
    const first = pool.analyse(['a'], [undefined], NONE);
    const leaving = pool.analyse(['b'], [undefined], NONE, controller.signal);
    controller.abort();
    expect(await failure(leaving)).toBe('aborted');
    workers.started[0]!.answer();
    await first;
    expect(workers.started[0]!.sent.map((r) => r.texts[0])).toEqual(['a']);
    await pool.close();
  });

  it('a client that leaves while its text is analysed: refused, the answer ignored, the thread kept', async () => {
    const { pool, workers } = readyPool();
    const controller = new AbortController();
    const leaving = pool.analyse(['a'], [undefined], NONE, controller.signal);
    controller.abort();
    expect(await failure(leaving)).toBe('aborted');
    const next = pool.analyse(['b'], [undefined], NONE);
    const worker = workers.started[0]!;
    worker.answer(); // the left client's answer: ignored, the thread freed
    worker.answer();
    await expect(next).resolves.toEqual([analyseMessage('b')]);
    expect(worker.terminated).toBe(false);
    await pool.close();
  });

  it("a left client's thread answering 'failed': nothing more to refuse, the thread freed", async () => {
    const { pool, workers } = readyPool();
    const controller = new AbortController();
    const leaving = pool.analyse(['a'], [undefined], NONE, controller.signal);
    controller.abort();
    expect(await failure(leaving)).toBe('aborted');
    const next = pool.analyse(['b'], [undefined], NONE);
    const worker = workers.started[0]!;
    worker.reply({ type: 'failed', id: worker.sent[0]!.id });
    worker.answer();
    await expect(next).resolves.toEqual([analyseMessage('b')]);
    await pool.close();
  });

  it("a left client's analysis that never finishes is still stopped at the deadline", async () => {
    vi.useFakeTimers();
    const { pool, workers } = readyPool();
    const controller = new AbortController();
    void pool.analyse(['a'], [undefined], NONE, controller.signal).catch(() => {});
    controller.abort();
    vi.advanceTimersByTime(1_000);
    expect([workers.started[0]!.terminated, workers.started.length]).toEqual([true, 2]);
    await pool.close();
  });
});

describe('DetectionPool: crashes and close', () => {
  it('a thread that crashes with a request on it: crashed, and it is replaced', async () => {
    const { pool, workers } = readyPool();
    const analysed = pool.analyse(['a'], [undefined], NONE);
    workers.started[0]!.exit();
    expect(await failure(analysed)).toBe('crashed');
    expect([workers.started.length, pool.healthy]).toEqual([2, true]);
    await pool.close();
  });

  it('an idle thread that crashes is replaced too', async () => {
    const { pool, workers } = readyPool();
    workers.started[0]!.exit();
    expect(workers.started.length).toBe(2);
    await pool.close();
  });

  it('a replacement that cannot start is not replaced: with none left, unhealthy and every request refused', async () => {
    const { pool, workers } = readyPool();
    workers.started[0]!.exit();
    const waiting = pool.analyse(['a'], [undefined], NONE);
    workers.started[1]!.exit();
    expect(await failure(waiting)).toBe('unavailable');
    expect([workers.started.length, pool.healthy]).toEqual([2, false]);
    expect(await failure(pool.analyse(['b'], [undefined], NONE))).toBe('unavailable');
    await pool.close();
  });

  it('a replacement that cannot start, with others left: the queue waits for them', async () => {
    const { pool, workers } = readyPool({ workers: 2 });
    const [a, b] = workers.started;
    a!.exit();
    workers.started[2]!.exit();
    const first = pool.analyse(['x'], [undefined], NONE);
    expect(pool.healthy).toBe(true);
    b!.answer();
    await expect(first).resolves.toHaveLength(1);
    await pool.close();
  });

  it('close: every request waiting or running gets unavailable, every thread is stopped', async () => {
    const { pool, workers } = readyPool();
    const running = pool.analyse(['a'], [undefined], NONE);
    const queued = pool.analyse(['b'], [undefined], NONE);
    await pool.close();
    expect([await failure(running), await failure(queued)]).toEqual(['unavailable', 'unavailable']);
    expect([workers.started[0]!.terminated, workers.started.length, pool.healthy]).toEqual([
      true,
      1,
      false,
    ]);
    expect(await failure(pool.analyse(['c'], [undefined], NONE))).toBe('unavailable');
  });

  it('close before start-up finished refuses start-up', async () => {
    const workers = fakeWorkers();
    const pool = new DetectionPool(OPTIONS, workers.start);
    await pool.close();
    await expect(pool.ready()).rejects.toBeInstanceOf(DetectionStartError);
  });
});
