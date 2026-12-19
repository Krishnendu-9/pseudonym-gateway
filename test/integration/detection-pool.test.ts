// The detection pool in the real gateway (ADR-061). The pool changes where
// detection runs, never what it finds: every no-leak history, sent to a
// gateway with the pool and to one without it, must reach the provider as
// the same bytes and come back as the same answer, with a policy and with
// names on too. The no-leak tests prove the gateway without the pool sends
// no planted value, so this carries their proof over to the pool.
//
// Then what only the pool does, with real threads: a request that finds
// every thread busy and the queue full is refused with a 503 before the
// provider is called; and, with fake threads, start-up refused, health,
// and a thread's failure turned into a refusal.

import { afterEach, describe, expect, it } from 'vitest';
import {
  DetectionPool,
  DetectionStartError,
  startAnalysisWorker,
} from '../../src/gateway/detection-pool.js';
import { threadEntry } from '../../src/gateway/thread-entry.js';
import { startNameDetection } from '../../src/gateway/names.js';
import { buildServer, type ServerConfig } from '../../src/gateway/server.js';
import { createOllamaProvider } from '../../src/providers/ollama.js';
import { parsePolicy, redactionPolicy } from '../../src/redaction/policy.js';
import { analyseMessage, valueKey } from '../../src/redaction/redact.js';
import { fakeWorkers } from '../support/fake-detection-worker.js';
import {
  chatBody,
  post,
  readStreamed,
  startTestGateway,
  TEST_MODEL,
  type TestGateway,
} from '../support/gateway.js';
import { echoLastUserMessage, echoLastUserMessageStreamed } from '../support/mock-provider.js';
import { FakeNameModel, occurrencesOf } from '../support/fake-name-model.js';
import { largeText } from '../support/large-text.js';
import { makeHistories, type History } from '../support/no-leak-histories.js';
import { PUBLISHED_TEST_CARDS } from '../fixtures/published-test-cards.js';

const POOL = { workers: 2, maxQueue: 64, timeoutMs: 30_000 };

let open: TestGateway[] = [];
afterEach(async () => {
  await Promise.all(open.map((g) => g.close()));
  open = [];
});

async function gateway(config: Parameters<typeof startTestGateway>[0] = {}): Promise<TestGateway> {
  const g = await startTestGateway(config);
  open.push(g);
  return g;
}

/** What one history's request looked like to the provider, and what came back. */
async function roundTrip(
  g: TestGateway,
  body: Record<string, unknown>,
): Promise<{ status: number; sent: string[]; content: string }> {
  const before = g.provider.requests.length;
  const response = await post(g, body);
  const sent = g.provider.requests.slice(before).map((r) => r.body);
  const content =
    body.stream === true
      ? readStreamed(response.body).content
      : response.statusCode === 200
        ? (response.json() as { choices: { message: { content: string } }[] }).choices[0]!.message
            .content
        : response.body;
  return { status: response.statusCode, sent, content };
}

/**
 * Sends every history to both gateways and counts the ones that differ in
 * status, in what the provider received, or in the answer. Counts only:
 * a failure never prints a body.
 */
async function differences(
  inline: TestGateway,
  pooled: TestGateway,
  histories: readonly History[],
  bodyOf: (history: History) => Record<string, unknown> = (h) => h.body,
): Promise<{ status: number; sent: number; answer: number; statuses: number[] }> {
  const count = { status: 0, sent: 0, answer: 0, statuses: [] as number[] };
  for (const history of histories) {
    const a = await roundTrip(inline, bodyOf(history));
    const b = await roundTrip(pooled, bodyOf(history));
    count.statuses.push(a.status);
    if (a.status !== b.status) count.status++;
    if (JSON.stringify(a.sent) !== JSON.stringify(b.sent)) count.sent++;
    if (a.content !== b.content) count.answer++;
  }
  return count;
}

describe('the pool finds exactly what detection on the event loop finds', () => {
  it('real threads: the same analysis of every text, in order', async () => {
    const texts = makeHistories(20_261_219).flatMap((h) =>
      (h.body.messages as { content: unknown }[]).map((m) =>
        typeof m.content === 'string' ? m.content : JSON.stringify(m.content),
      ),
    );
    const pool = new DetectionPool(POOL);
    try {
      await pool.ready();
      const analyses = await pool.analyse(
        texts,
        texts.map(() => undefined),
        new Set(),
      );
      const differing = analyses.filter(
        (a, i) => JSON.stringify(a) !== JSON.stringify(analyseMessage(texts[i]!)),
      ).length;
      expect([texts.length > 100, differing]).toEqual([true, 0]);
    } finally {
      await pool.close();
    }
  });

  it('every no-leak history: the same bytes to the provider, the same answer', async () => {
    const inline = await gateway();
    const pooled = await gateway({ detection: POOL });
    for (const g of [inline, pooled]) g.provider.respondWith(echoLastUserMessage);
    const histories = makeHistories(20_260_929);
    const diff = await differences(inline, pooled, histories);
    expect([diff.status, diff.sent, diff.answer]).toEqual([0, 0, 0]);
    expect(diff.statuses.every((s) => s === 200)).toBe(true);
  });

  it('streamed: the same bytes to the provider, the same restored answer', async () => {
    const inline = await gateway();
    const pooled = await gateway({ detection: POOL });
    const cut = (text: string) => text.match(/[\s\S]{1,3}/g) ?? [];
    for (const g of [inline, pooled]) g.provider.respondWith(echoLastUserMessageStreamed(cut));
    const diff = await differences(inline, pooled, makeHistories(20_260_930).slice(0, 30), (h) => ({
      ...h.body,
      stream: true,
    }));
    expect([diff.status, diff.sent, diff.answer]).toEqual([0, 0, 0]);
  });

  it('with a policy (a type allowed, one blocked): the same refusals and the same bytes', async () => {
    const policy = redactionPolicy(parsePolicy('IP:allow,PAN:block')!, [], valueKey);
    const inline = await gateway({ policy });
    const pooled = await gateway({ policy, detection: POOL });
    for (const g of [inline, pooled]) g.provider.respondWith(echoLastUserMessage);
    const diff = await differences(inline, pooled, makeHistories(20_260_929));
    expect([diff.status, diff.sent, diff.answer]).toEqual([0, 0, 0]);
    // Not vacuous: some were refused, some were sent.
    expect([diff.statuses.includes(422), diff.statuses.includes(200)]).toEqual([true, true]);
  });

  it('with names on: the name spans cross to the threads and give the same placeholders', async () => {
    const names = ['Asha Rao', 'Vikram Iyer'];
    const finder = () =>
      startNameDetection(() => Promise.resolve(new FakeNameModel(occurrencesOf(names))), {
        timeoutMs: 30_000,
        maxQueue: 8,
      });
    const inline = await gateway({ names: await finder() });
    const pooled = await gateway({ names: await finder(), detection: POOL });
    for (const g of [inline, pooled]) g.provider.respondWith(echoLastUserMessage);
    const card = PUBLISHED_TEST_CARDS[0]!.number;
    const histories = [
      `Asha Rao paid with ${card}; Vikram Iyer did not.`,
      'Asha Rao wrote to Vikram Iyer, then [PERSON_1] replied to Asha Rao.',
    ].map((text) => ({ body: chatBody(text) }) as unknown as History);
    const diff = await differences(inline, pooled, histories);
    expect([diff.status, diff.sent, diff.answer]).toEqual([0, 0, 0]);
    expect(pooled.provider.requests.some((r) => r.body.includes('[PERSON_1]'))).toBe(true);
  });
});

describe('a real thread that throws while loading', () => {
  it('its error is swallowed, never read, and start-up is refused', async () => {
    const { execArgv } = threadEntry(
      new URL('../../src/gateway/detection-pool.ts', import.meta.url).href,
      'detection-worker-entry',
    );
    const entry = new URL('../support/throwing-detection-worker.ts', import.meta.url);
    const pool = new DetectionPool({ ...POOL, workers: 1 }, () =>
      startAnalysisWorker({ entry, execArgv }),
    );
    // Without the swallowing listener, the thread's error would be thrown
    // in this process, and this test would fail on an unhandled error.
    await expect(pool.ready()).rejects.toBeInstanceOf(DetectionStartError);
    expect(pool.healthy).toBe(false);
    await pool.close();
  });
});

describe('overload: what only the pool does', () => {
  it('every thread busy and the queue full: 503 detection_unavailable, Retry-After 2, nothing sent', async () => {
    const g = await gateway({ detection: { workers: 1, maxQueue: 0, timeoutMs: 30_000 } });
    g.provider.respondWith(echoLastUserMessage);
    const [big, small] = await Promise.all([
      post(g, chatBody(largeText(200 * 1024))),
      post(g, chatBody('hello')),
    ]);
    expect([big.statusCode, small.statusCode]).toEqual([200, 503]);
    expect([
      (small.json() as { error: { code: string } }).error.code,
      small.headers['retry-after'],
      g.provider.requests.length,
    ]).toEqual(['detection_unavailable', '2', 1]);
  });
});

describe('the server and its threads (fake threads)', () => {
  const config: ServerConfig = {
    model: TEST_MODEL,
    providerName: 'ollama',
    bodyLimit: 262_144,
    restoreInUnsafeRegions: false,
    placeholderInstruction: false,
    logLevel: 'silent',
    detection: { workers: 1, maxQueue: 4, timeoutMs: 30_000 },
  };
  const provider = createOllamaProvider({
    baseUrl: 'http://127.0.0.1:9/v1',
    model: TEST_MODEL,
    timeoutMs: 1_000,
    maxResponseBytes: 1_048_576,
    maxStreamBytes: 1_048_576,
  });

  it('a thread that never starts refuses start-up', async () => {
    const workers = fakeWorkers();
    const app = buildServer(config, provider, workers.start);
    workers.started[0]!.exit();
    await expect(app.ready()).rejects.toBeInstanceOf(DetectionStartError);
    await app.close();
  });

  it('health: ok with a thread, unhealthy once none is left', async () => {
    const workers = fakeWorkers();
    const app = buildServer(config, provider, workers.start);
    workers.started[0]!.ready();
    await app.ready();
    const before = await app.inject({ method: 'GET', url: '/health' });
    workers.started[0]!.exit(); // replaced...
    workers.started[1]!.exit(); // ...by one that never starts
    const after = await app.inject({ method: 'GET', url: '/health' });
    expect([before.statusCode, after.statusCode]).toEqual([200, 503]);
    await app.close();
  });

  it('a thread that crashes mid-request: 503, and the provider is never called', async () => {
    const workers = fakeWorkers();
    const g = await gateway({
      detection: config.detection!,
      startDetectionWorker: () => {
        const worker = workers.start();
        queueMicrotask(() => worker.ready());
        return worker;
      },
    });
    const pending = post(g, chatBody('hello'));
    await new Promise((r) => setTimeout(r, 50));
    workers.started[0]!.exit();
    const response = await pending;
    expect([response.statusCode, g.provider.requests.length]).toEqual([503, 0]);
  });

  it('a thread whose answer does not fit: 500, and the provider is never called', async () => {
    const workers = fakeWorkers();
    const g = await gateway({
      detection: config.detection!,
      startDetectionWorker: () => {
        const worker = workers.start();
        queueMicrotask(() => worker.ready());
        return worker;
      },
    });
    const pending = post(g, chatBody('hello'));
    await new Promise((r) => setTimeout(r, 50));
    const request = workers.started[0]!.sent[0]!;
    workers.started[0]!.reply({ type: 'answer', id: request.id, analyses: [] });
    const response = await pending;
    expect([
      response.statusCode,
      (response.json() as { error: { code: string } }).error.code,
      g.provider.requests.length,
    ]).toEqual([500, 'internal_error', 0]);
  });
});
