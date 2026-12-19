// Bug-log 79's guard (ADR-061): a burst of large requests no longer holds
// the event loop. No wall-clock limit (vitest.config.ts): the bound is
// measured on this machine, at this moment, as the time one request's
// redaction takes on the event loop. Through the pool, sixteen such
// requests at once must never delay the loop by even half of that. Before
// the pool, each of them held it for all of it (bug-log 79: 5.5 to 6.6 s
// for the burst).

import { monitorEventLoopDelay, performance } from 'node:perf_hooks';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { PlaceholderMapping } from '../../src/redaction/mapping.js';
import { redactMessage } from '../../src/redaction/redact.js';
import { chatBody, post, startTestGateway, type TestGateway } from '../support/gateway.js';
import { largeText } from '../support/large-text.js';
import { echoLastUserMessage } from '../support/mock-provider.js';

const TEXT = largeText(240 * 1024);
const CLIENTS = 16;

/** The fastest of three redactions of TEXT on this thread, in ms: the bound's base. */
function inlineRedactionMs(): number {
  let fastest = Infinity;
  for (let i = 0; i < 3; i++) {
    const start = performance.now();
    redactMessage(TEXT, new PlaceholderMapping());
    fastest = Math.min(fastest, performance.now() - start);
  }
  return fastest;
}

describe('bug-log 79: the detection pool keeps the event loop free', () => {
  let gateway: TestGateway;

  beforeAll(async () => {
    gateway = await startTestGateway({
      detection: { workers: 2, maxQueue: CLIENTS, timeoutMs: 120_000 },
    });
    gateway.provider.respondWith(echoLastUserMessage);
  });

  afterAll(async () => {
    await gateway.close();
  });

  it(`${CLIENTS} requests of 240 KiB at once: no loop delay of even half one inline redaction`, async () => {
    const inline = inlineRedactionMs();
    // One request first, so that the threads have loaded the detectors.
    await post(gateway, chatBody('warm up'));
    const loop = monitorEventLoopDelay({ resolution: 10 });
    loop.enable();
    const responses = await Promise.all(
      Array.from({ length: CLIENTS }, () => post(gateway, chatBody(TEXT))),
    );
    loop.disable();
    const longestMs = loop.max / 1e6;
    // Timings and statuses only; never the text.
    expect({
      statuses: [...new Set(responses.map((r) => r.statusCode))],
      underHalf: longestMs < inline / 2,
      longestMs: Math.round(longestMs),
      inlineMs: Math.round(inline),
    }).toMatchObject({ statuses: [200], underHalf: true });
  }, 120_000);
});
