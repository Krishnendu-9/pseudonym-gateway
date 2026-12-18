// Stopping without cutting requests in flight (ADR-053): the handler's
// rules with fakes, then a real gateway listening on a port, where a
// request and a stream already running when the signal arrives are
// answered in full and a new connection is refused.

import { afterEach, describe, expect, it, vi } from 'vitest';
import { IDLE_SWEEP_MS, SHUTDOWN_DEADLINE_MS, shutdownHandler } from '../../src/shutdown.js';
import { chatBody, readStreamed, startTestGateway, type TestGateway } from '../support/gateway.js';
import { completionBody, ollamaStreamEvents, type Responder } from '../support/mock-provider.js';

interface Fakes {
  readonly lines: string[];
  readonly exits: number[];
  readonly closes: { count: number };
  readonly sweeps: { count: number };
}

function handler(close: () => Promise<void>, deadlineMs = 1_000) {
  const fakes: Fakes = { lines: [], exits: [], closes: { count: 0 }, sweeps: { count: 0 } };
  const onSignal = shutdownHandler({
    close: () => {
      fakes.closes.count++;
      return close();
    },
    closeIdle: () => void fakes.sweeps.count++,
    exit: (code) => void fakes.exits.push(code),
    log: (line) => void fakes.lines.push(line),
    deadlineMs,
  });
  return { onSignal, fakes };
}

const settle = (): Promise<void> => new Promise((resolve) => setImmediate(resolve));

describe('shutdownHandler', () => {
  afterEach(() => {
    vi.useRealTimers();
  });

  it("is 8 s, inside Docker's default 10 s", () => {
    expect(SHUTDOWN_DEADLINE_MS).toBe(8_000);
  });

  it('drains, then exits with 0, writing one line that names only the signal and the deadline', async () => {
    const { onSignal, fakes } = handler(() => Promise.resolve(), 8_000);
    onSignal('SIGTERM');
    await settle();
    expect(fakes).toEqual({
      lines: ['shutting down on SIGTERM: finishing requests in flight, for at most 8 s'],
      exits: [0],
      closes: { count: 1 },
      sweeps: { count: 0 },
    });
  });

  it('closes idle connections every 100 ms while draining, and stops when done (bug-log 78)', async () => {
    vi.useFakeTimers();
    let done!: () => void;
    const { onSignal, fakes } = handler(() => new Promise<void>((resolve) => (done = resolve)));
    onSignal('SIGTERM');
    vi.advanceTimersByTime(IDLE_SWEEP_MS * 3);
    const during = fakes.sweeps.count;
    done();
    await vi.advanceTimersByTimeAsync(0);
    vi.advanceTimersByTime(IDLE_SWEEP_MS * 10);
    expect([IDLE_SWEEP_MS, during, fakes.sweeps.count, fakes.exits]).toEqual([100, 3, 3, [0]]);
  });

  it('exits with 1 at the deadline when requests are still open', () => {
    vi.useFakeTimers();
    const { onSignal, fakes } = handler(() => new Promise<void>(() => undefined), 8_000);
    onSignal('SIGINT');
    vi.advanceTimersByTime(7_999);
    expect(fakes.exits).toEqual([]);
    vi.advanceTimersByTime(1);
    expect(fakes.exits).toEqual([1]);
    expect(fakes.lines.at(-1)).toBe(
      'shutdown deadline of 8 s passed: exiting with requests still open',
    );
  });

  it('a drain that ends in time leaves no deadline behind', async () => {
    vi.useFakeTimers();
    const { onSignal, fakes } = handler(() => Promise.resolve(), 8_000);
    onSignal('SIGTERM');
    await vi.advanceTimersByTimeAsync(0);
    vi.advanceTimersByTime(10_000);
    expect(fakes.exits).toEqual([0]);
  });

  it('a second signal exits at once with 1, and closes nothing more', () => {
    const { onSignal, fakes } = handler(() => new Promise<void>(() => undefined));
    onSignal('SIGINT');
    onSignal('SIGINT');
    expect([fakes.exits, fakes.closes.count, fakes.lines.at(-1)]).toEqual([
      [1],
      1,
      'second SIGINT while shutting down: exiting now',
    ]);
  });

  it('a close that fails exits with 1', async () => {
    const { onSignal, fakes } = handler(() => Promise.reject(new Error('close failed')));
    onSignal('SIGTERM');
    await settle();
    expect([fakes.exits, fakes.lines.at(-1)]).toEqual([
      [1],
      'shutdown failed while closing the server: exiting',
    ]);
  });
});

describe('on a real server', () => {
  let gateway: TestGateway;
  afterEach(async () => {
    await gateway?.close();
  });

  /** A responder that tells the test it has the request, then waits to be let go. */
  function heldResponder(write: Responder): {
    responder: Responder;
    arrived: Promise<void>;
    release: () => void;
  } {
    let arrive!: () => void;
    let release!: () => void;
    const arrived = new Promise<void>((resolve) => (arrive = resolve));
    const released = new Promise<void>((resolve) => (release = resolve));
    const responder: Responder = async (request, response) => {
      arrive();
      await released;
      await write(request, response);
    };
    return { responder, arrived, release };
  }

  async function listening(): Promise<string> {
    gateway = await startTestGateway();
    const address = await gateway.app.listen({ host: '127.0.0.1', port: 0 });
    return `${address}/v1/chat/completions`;
  }

  const send = (url: string, body: unknown): Promise<Response> =>
    fetch(url, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(body),
    });

  it('answers a request in flight in full, refuses a new connection, then exits with 0', async () => {
    const url = await listening();
    const held = heldResponder((_req, res) => {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(completionBody('Refunded to [EMAIL_1].'));
    });
    gateway.provider.respondWith(held.responder);
    const inFlight = send(url, chatBody('Refund asha@example.com'));
    await held.arrived;

    const exits: number[] = [];
    shutdownHandler({
      close: () => gateway.app.close(),
      closeIdle: () => gateway.app.server.closeIdleConnections(),
      exit: (code) => void exits.push(code),
      log: () => undefined,
      deadlineMs: 5_000,
    })('SIGTERM');

    const refused = await send(url, chatBody('Hello')).then(
      () => false,
      () => true,
    );
    held.release();
    const response = await inFlight;
    const answer = (await response.json()) as { choices: { message: { content: string } }[] };
    await vi.waitFor(() => expect(exits).toEqual([0]));
    expect([refused, response.status, answer.choices[0]!.message.content]).toEqual([
      true,
      200,
      'Refunded to asha@example.com.',
    ]);
  });

  it('lets a stream in flight finish, with its last chunk and [DONE]', async () => {
    const url = await listening();
    const events = ollamaStreamEvents(['Refunded to ', '[EMAIL_1].']);
    let arrive!: () => void;
    let release!: () => void;
    const arrived = new Promise<void>((resolve) => (arrive = resolve));
    const released = new Promise<void>((resolve) => (release = resolve));
    gateway.provider.respondWith(async (_req, res) => {
      res.writeHead(200, { 'content-type': 'text/event-stream' });
      res.write(events[0]);
      arrive();
      await released;
      for (const event of events.slice(1)) res.write(event);
      res.end();
    });
    const response = await send(url, { ...chatBody('Refund asha@example.com'), stream: true });
    await arrived;

    const exits: number[] = [];
    shutdownHandler({
      close: () => gateway.app.close(),
      closeIdle: () => gateway.app.server.closeIdleConnections(),
      exit: (code) => void exits.push(code),
      log: () => undefined,
      deadlineMs: 5_000,
    })('SIGTERM');
    release();

    const streamed = readStreamed(await response.text());
    await vi.waitFor(() => expect(exits).toEqual([0]));
    expect([streamed.content, streamed.done, streamed.error]).toEqual([
      'Refunded to asha@example.com.',
      true,
      undefined,
    ]);
  });
});
