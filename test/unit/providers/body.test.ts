// CappedReader's own abort (bug-log 83): a read fails as soon as the signal
// aborts, without relying on fetch to pass the abort on. A body that never
// sends anything stands in for a provider that went quiet.

import { describe, expect, it } from 'vitest';
import { CappedReader } from '../../../src/providers/body.js';

const quiet = (): ReadableStream<Uint8Array> =>
  new ReadableStream<Uint8Array>({ pull: () => new Promise(() => undefined) });

describe('CappedReader: the signal', () => {
  it('a read pending when the signal aborts fails with its reason', async () => {
    const controller = new AbortController();
    const reader = new CappedReader(quiet(), 10, controller.signal);
    const read = reader.next();
    const reason = new Error('stopped');
    controller.abort(reason);
    await expect(read).rejects.toBe(reason);
    await reader.cancel();
  });

  it('a read after the signal aborted fails at once', async () => {
    const reason = new Error('stopped');
    const reader = new CappedReader(quiet(), 10, AbortSignal.abort(reason));
    await expect(reader.next()).rejects.toBe(reason);
    await reader.cancel();
  });

  it('bytes that arrive first are read, and the signal is no longer watched', async () => {
    const controller = new AbortController();
    const body = new ReadableStream<Uint8Array>({
      start(stream) {
        stream.enqueue(new Uint8Array([1, 2]));
        stream.close();
      },
    });
    const reader = new CappedReader(body, 10, controller.signal);
    expect(await reader.next()).toEqual(new Uint8Array([1, 2]));
    expect(await reader.next()).toBeUndefined();
    controller.abort();
  });

  it('a body that fails fails the read with its own error, not the signal', async () => {
    const broken = new Error('connection reset');
    const body = new ReadableStream<Uint8Array>({
      pull(stream) {
        stream.error(broken);
      },
    });
    const reader = new CappedReader(body, 10, new AbortController().signal);
    await expect(reader.next()).rejects.toBe(broken);
  });
});
