// Reading a provider's response under the response size cap (ADR-020).
//
// The model writes the response, and a prompt-injected or broken provider
// can make it as long as it likes. Without a cap the gateway would hold all
// of it in memory, parse it, and restore it while serving nothing else. Two
// checks: a declared Content-Length over the cap fails before a byte is
// read, and every byte actually read is counted, since a chunked response
// declares nothing.

import { ProviderError } from './provider.js';

/** Fails (and releases the connection) if the declared length is over the cap. */
export async function rejectDeclaredTooLarge(response: Response, maxBytes: number): Promise<void> {
  const declared = response.headers.get('content-length');
  if (declared !== null && Number(declared) > maxBytes) {
    await response.body?.cancel();
    throw new ProviderError('too_large');
  }
}

/**
 * `pending`, or a rejection with the signal's reason as soon as `signal`
 * aborts, whichever comes first.
 */
function untilAborted<T>(pending: Promise<T>, signal: AbortSignal): Promise<T> {
  if (signal.aborted) return Promise.reject(signal.reason as Error);
  return new Promise<T>((resolve, reject) => {
    const onAbort = (): void => reject(signal.reason as Error);
    signal.addEventListener('abort', onAbort, { once: true });
    pending.then(
      (value) => {
        signal.removeEventListener('abort', onAbort);
        resolve(value);
      },
      (error: unknown) => {
        signal.removeEventListener('abort', onAbort);
        reject(error as Error);
      },
    );
  });
}

/**
 * Reads a body a chunk at a time, failing once more than `maxBytes` arrived.
 *
 * A read also fails as soon as `signal` aborts (bug-log 83). `fetch` is
 * given the same signal, but on Node 22 its abort did not always reach a
 * read of the body: after a garbage collection while the provider was
 * quiet, the timeout fired, the signal aborted, and the read waited
 * forever. So the reader does not rely on `fetch` for that; `cancel()`
 * then releases the connection, which does not depend on the signal.
 */
export class CappedReader {
  readonly #reader: ReadableStreamDefaultReader<Uint8Array> | undefined;
  readonly #maxBytes: number;
  readonly #signal: AbortSignal;
  #bytes = 0;

  constructor(body: ReadableStream<Uint8Array> | null, maxBytes: number, signal: AbortSignal) {
    this.#reader = body?.getReader();
    this.#maxBytes = maxBytes;
    this.#signal = signal;
  }

  /** The next chunk, or undefined at the end of the body. */
  async next(): Promise<Uint8Array | undefined> {
    if (this.#reader === undefined) return undefined;
    const { done, value } = await untilAborted(this.#reader.read(), this.#signal);
    if (done) return undefined;
    this.#bytes += value.byteLength;
    if (this.#bytes > this.#maxBytes) throw new ProviderError('too_large');
    return value;
  }

  /** The whole body as text (a leading byte-order mark dropped, as `Response.text()` does). */
  async text(): Promise<string> {
    const chunks: Uint8Array[] = [];
    for (let chunk = await this.next(); chunk !== undefined; chunk = await this.next()) {
      chunks.push(chunk);
    }
    return new TextDecoder().decode(Buffer.concat(chunks));
  }

  /** Stops reading and releases the connection. Never throws. */
  async cancel(): Promise<void> {
    await this.#reader?.cancel().catch(() => undefined);
  }
}
