// The no-leak test (the README's "Proof"; docs/testing-guide.md): hundreds
// of synthetic messages full of personal data go through the real gateway
// (Fastify, allowlist, redaction, the Ollama adapter) to a mock provider
// that records the raw bytes it receives. No planted value may appear in
// any outgoing request in any form: raw, lowercased, normalised, or with
// its separators removed (test/support/leak-check.ts).
//
// Values are placed everywhere client text can travel: system, user and
// assistant messages, text-part arrays, `stop`, and the dropped `user`
// field; written plainly, grouped with spaces or hyphens, and disguised
// (digits in other scripts, invisible characters between them). The
// histories are built in test/support/no-leak-histories.ts, which the
// same test under each allowed type (no-leak-policy.test.ts) shares.
//
// Every planted value is generated in memory from a seed (ADR-009). A
// failure reports the history, the value's type and the form it leaked in,
// never the value. How this test is shown to be able to fail (disabling a
// detector) is recorded in docs/testing-guide.md.
//
// The second block does it all again with stream: true (ADR-019), and
// checks the streamed answer restores exactly what the user wrote.

import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createRng, type Rng } from '../../src/synthetic/rng.js';
import {
  chatBody,
  post,
  readStreamed,
  startTestGateway,
  type TestGateway,
} from '../support/gateway.js';
import { echoLastUserMessage, echoLastUserMessageStreamed } from '../support/mock-provider.js';
import { expandCaptured, leakedForm } from '../support/leak-check.js';
import { makeHistories, PLANTED_TYPES, type History } from '../support/no-leak-histories.js';
import { assertTextEqualQuietly } from '../support/quiet-text.js';

/**
 * Sends every history (its body shaped by `bodyOf`) and fails if any
 * planted value reached the provider in any form. The failure counts leaked
 * values by "TYPE form" (e.g. "CARD squashed") and names the first few
 * histories: small enough to print in full, and never a value.
 */
async function expectNoLeaks(
  gateway: TestGateway,
  histories: readonly History[],
  bodyOf: (history: History) => Record<string, unknown>,
  decode: (captured: string) => string = (captured) => captured,
): Promise<void> {
  const leaks: Record<string, number> = {};
  const firstLeaks: string[] = [];
  const statuses: number[] = [];
  const sentBefore = gateway.provider.requests.length;
  for (const [i, history] of histories.entries()) {
    const before = gateway.provider.requests.length;
    const response = await post(gateway, bodyOf(history));
    statuses.push(response.statusCode);
    const sent = gateway.provider.requests.slice(before);
    const captured = decode(expandCaptured(sent.map((r) => r.body).join('\n')));
    for (const planted of history.planted) {
      const form = leakedForm(captured, planted.value);
      if (!form) continue;
      const key = `${planted.type} ${form}`;
      leaks[key] = (leaks[key] ?? 0) + 1;
      if (firstLeaks.length < 5) firstLeaks.push(`history ${i}: ${key}`);
    }
  }

  expect(statuses.filter((s) => s !== 200)).toEqual([]);
  expect(gateway.provider.requests.length - sentBefore).toBe(histories.length);
  expect(histories.length).toBeGreaterThan(50);
  expect(histories.reduce((n, h) => n + h.planted.length, 0)).toBeGreaterThan(500);
  // Thrown rather than compared: Vitest truncates objects in its failure
  // messages, and the full breakdown is what the mutation record needs.
  if (firstLeaks.length > 0) {
    throw new Error(
      `Leaks by type and form: ${JSON.stringify(leaks)}; first: ${firstLeaks.join(', ')}`,
    );
  }
}

describe('no-leak: nothing planted reaches the provider', () => {
  let gateway: TestGateway;
  const histories = makeHistories(20_260_929);

  beforeAll(async () => {
    gateway = await startTestGateway();
    gateway.provider.respondWith(echoLastUserMessage);
  });

  afterAll(async () => {
    await gateway.close();
  });

  it('sends every history, and no planted value in any form', async () => {
    await expectNoLeaks(gateway, histories, (h) => h.body);
  });

  it('restores every value in the answer (the provider echoes the last user message)', async () => {
    for (const history of histories.slice(0, 40)) {
      const response = await post(gateway, history.body);
      const answer = (response.json() as { choices: { message: { content: string } }[] })
        .choices[0]!.message.content;
      assertTextEqualQuietly(answer, history.lastUserText);
    }
  });

  it('covers every planted type and every position', () => {
    const types = new Set(histories.flatMap((h) => h.planted.map((p) => p.type)));
    expect([...types].sort()).toEqual([...PLANTED_TYPES].sort());
    const besides = histories.reduce((n, h) => n + h.neighbours.beside, 0);
    const pairs = histories.reduce((n, h) => n + h.neighbours.pairs, 0);
    expect(besides).toBeGreaterThan(50);
    expect(pairs).toBeGreaterThan(50);
    const wrapped = histories.flatMap((h) => h.planted).filter((p) => p.value.includes('\n'));
    expect(new Set(wrapped.map((p) => p.type))).toEqual(new Set(['AADHAAR', 'CARD', 'PHONE']));
    expect(wrapped.length).toBeGreaterThan(30);
    const bodies = histories.map((h) => h.body);
    expect(bodies.some((b) => b.stop !== undefined)).toBe(true);
    expect(bodies.some((b) => b.user !== undefined)).toBe(true);
    const messages = bodies.flatMap((b) => b.messages as { role: string; content: unknown }[]);
    expect(messages.some((m) => m.role === 'system')).toBe(true);
    expect(messages.some((m) => m.role === 'assistant')).toBe(true);
    expect(messages.some((m) => Array.isArray(m.content))).toBe(true);
  });

  it('a minimal request with nothing personal is forwarded unchanged', async () => {
    const before = gateway.provider.requests.length;
    await post(gateway, chatBody('What is the capital of France?'));
    const sent = JSON.parse(gateway.provider.requests[before]!.body) as {
      messages: { content: string }[];
    };
    expect(sent.messages.map((m) => m.content)).toEqual(['What is the capital of France?']);
  });
});

// Pasted JSON (ADR-068, bug-log 89): the same kind of histories, with every
// message written the way Python's json.dumps writes a string, so line breaks
// are "\n" and every character outside ASCII is an escape.

const jsonDumps = (text: string): string =>
  JSON.stringify(text).replace(
    /[^\x20-\x7e]/g,
    (unit) => `\\u${unit.charCodeAt(0).toString(16).padStart(4, '0')}`,
  );

function pastedAsJson(history: History): Record<string, unknown> {
  const messages = history.body.messages as {
    role: string;
    content: string | { type: string; text: string }[];
  }[];
  return {
    ...history.body,
    messages: messages.map((message) => ({
      ...message,
      content:
        typeof message.content === 'string'
          ? jsonDumps(message.content)
          : message.content.map((part) => ({ ...part, text: jsonDumps(part.text) })),
    })),
  };
}

// Parts are joined with a space, each its own JSON string.
function lastUserText(body: Record<string, unknown>): string {
  const messages = body.messages as { role: string; content: string | { text: string }[] }[];
  const content = messages.filter((m) => m.role === 'user').at(-1)!.content;
  return typeof content === 'string' ? content : content.map((part) => part.text).join(' ');
}

/** The captured text, and again with the pasted JSON's own escapes decoded. */
const withEscapesDecoded = (captured: string): string =>
  captured +
  '\n' +
  captured
    .replace(/\\u([0-9a-f]{4})/g, (_, hex: string) => String.fromCharCode(parseInt(hex, 16)))
    .replaceAll('\\n', '\n');

describe('no-leak: messages that are pasted JSON', () => {
  let gateway: TestGateway;
  const histories = makeHistories(20_261_226);

  beforeAll(async () => {
    gateway = await startTestGateway();
    gateway.provider.respondWith(echoLastUserMessage);
  });

  afterAll(async () => {
    await gateway.close();
  });

  it('sends every history, and no planted value in any form', async () => {
    await expectNoLeaks(gateway, histories, pastedAsJson, withEscapesDecoded);
  });

  it('restores every value in the answer', async () => {
    for (const history of histories.slice(0, 40)) {
      const body = pastedAsJson(history);
      const response = await post(gateway, body);
      const answer = (response.json() as { choices: { message: { content: string } }[] })
        .choices[0]!.message.content;
      assertTextEqualQuietly(answer, lastUserText(body));
    }
  });
});

// Streaming (ADR-019): another set of histories, sent with stream: true.
// The provider streams the redacted last user message back cut into pieces,
// inside most placeholders and at a few other places, so the round trip
// also shows that the stream restorer never loses, doubles or garbles a
// placeholder split across chunks.

const PLACEHOLDER = /\[[A-Z]+_\d+\]/g;

let cutsInsidePlaceholders = 0;

/** Cuts `text` inside most of its placeholders, and at up to 4 other places. */
function cutPieces(text: string, rng: Rng): string[] {
  const cuts = new Set<number>();
  for (const match of text.matchAll(PLACEHOLDER)) {
    if (rng.chance(0.8)) {
      cuts.add(match.index + rng.int(1, match[0].length - 1));
      cutsInsidePlaceholders++;
    }
  }
  const extra = rng.int(0, 4);
  for (let i = 0; i < extra && text.length > 1; i++) cuts.add(rng.int(1, text.length - 1));
  const pieces: string[] = [];
  let from = 0;
  for (const at of [...cuts].sort((a, b) => a - b)) {
    pieces.push(text.slice(from, at));
    from = at;
  }
  pieces.push(text.slice(from));
  return pieces;
}

describe('no-leak: streaming', () => {
  let gateway: TestGateway;
  const histories = makeHistories(20_260_930);

  beforeAll(async () => {
    gateway = await startTestGateway();
    const cutRng = createRng(4_040);
    gateway.provider.respondWith(
      echoLastUserMessageStreamed((text) => cutPieces(text, cutRng), { usage: true }),
    );
  });

  afterAll(async () => {
    await gateway.close();
  });

  it('sends every history with stream: true, and no planted value in any form', async () => {
    await expectNoLeaks(gateway, histories, (h) => ({ ...h.body, stream: true }));
    const streamedFlags = gateway.provider.requests.map(
      (r) => (JSON.parse(r.body) as { stream: unknown }).stream,
    );
    expect(new Set(streamedFlags)).toEqual(new Set([true]));
  });

  it('restores every value in the streamed answer, however it was cut', async () => {
    cutsInsidePlaceholders = 0;
    for (const history of histories) {
      const response = await post(gateway, {
        ...history.body,
        stream: true,
        stream_options: { include_usage: true },
      });
      const streamed = readStreamed(response.body);
      if (!streamed.done || streamed.error) throw new Error('a stream did not finish cleanly');
      assertTextEqualQuietly(streamed.content, history.lastUserText);
    }
    // The cuts really did land inside placeholders, many times over (233
    // with these seeds).
    expect(cutsInsidePlaceholders).toBeGreaterThan(150);
  });
});
