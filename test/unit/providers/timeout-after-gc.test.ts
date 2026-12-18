// Bug-log 83: the timeout must reach a body read even if a garbage
// collection runs while the provider is quiet. On Node 22 the signal
// AbortSignal.any() returns was held only weakly once fetch had the
// response, so a collection during the body read could take it, and the
// call then waited forever. Each test forces a collection after the
// headers have arrived and expects `timeout`, not a hang: a race with a
// 5 s guard fails it fast instead of at the 30 s test limit.
//
// On Node 26 the old code passed these too; the CI runs them on Node 22
// (.nvmrc), where the old code failed them.

import { setFlagsFromString } from 'node:v8';
import { runInNewContext } from 'node:vm';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { createOllamaProvider } from '../../../src/providers/ollama.js';
import {
  ProviderError,
  type ChatProvider,
  type ProviderChatRequest,
} from '../../../src/providers/provider.js';
import type { RedactedText } from '../../../src/redaction/redact.js';
import {
  startMockProvider,
  streamed,
  streamPiece,
  type MockProvider,
} from '../../support/mock-provider.js';

setFlagsFromString('--expose-gc');
const gc = runInNewContext('gc') as () => void;

const REQUEST: ProviderChatRequest = {
  messages: [{ role: 'user', content: 'Hello' as RedactedText }],
  options: {},
};

let mock: MockProvider;
beforeEach(async () => {
  mock = await startMockProvider();
});
afterEach(async () => {
  await mock.close();
});

// Short: these tests only wait for the timeout to fire (mock-provider.ts,
// SUCCESS_DEADLINE_MS), and the headers have arrived before the collection.
const provider = (): ChatProvider =>
  createOllamaProvider({
    baseUrl: mock.baseUrl,
    model: 'qwen3:8b',
    timeoutMs: 300,
    maxResponseBytes: 1_048_576,
    maxStreamBytes: 33_554_432,
  });

/** The failure `call` ends with, or 'hang' if none came within 5 s. */
async function outcome(call: Promise<unknown>): Promise<string> {
  const failed = call.then(
    () => 'answered',
    (error: unknown) => (error instanceof ProviderError ? error.failure : 'other'),
  );
  let guard: NodeJS.Timeout | undefined;
  const hang = new Promise<string>((resolve) => {
    guard = setTimeout(() => resolve('hang'), 5_000);
  });
  try {
    return await Promise.race([failed, hang]);
  } finally {
    clearTimeout(guard);
  }
}

/** Waits until the mock has the request, then a little for the headers to arrive, then collects twice. */
async function collectOnceAnswering(): Promise<void> {
  while (mock.requests.length === 0) await new Promise((resolve) => setTimeout(resolve, 5));
  await new Promise((resolve) => setTimeout(resolve, 50));
  gc();
  gc();
}

describe('the timeout survives a garbage collection during the body (bug-log 83)', () => {
  it('a stream that goes quiet after its first chunk fails with timeout', async () => {
    mock.respondWith(streamed([streamPiece('Hello')], { end: false }));
    const stream = await provider().stream(REQUEST, new AbortController().signal, {
      includeUsage: false,
    });
    const read = (async () => {
      for await (const event of stream.events) void event;
    })();
    await collectOnceAnswering();
    expect(await outcome(read)).toBe('timeout');
  });

  it('complete() with half a body fails with timeout', async () => {
    mock.respondWith((_request, response) => {
      response.writeHead(200, { 'content-type': 'application/json' });
      response.write('{"id":');
    });
    const call = provider().complete(REQUEST, new AbortController().signal);
    await collectOnceAnswering();
    expect(await outcome(call)).toBe('timeout');
  });
});
