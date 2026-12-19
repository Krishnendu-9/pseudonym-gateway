// A detection thread the test drives by hand (ADR-061): it records what the
// pool sends, and says ready, answers, fails or exits only when told. Its
// answers are the real analyseMessage(), computed on the test's own thread.

import type {
  AnalysisReply,
  AnalysisRequest,
  PoolWorker,
} from '../../src/gateway/detection-pool.js';
import { analyseMessage } from '../../src/redaction/redact.js';

export class FakeDetectionWorker implements PoolWorker {
  readonly sent: AnalysisRequest[] = [];
  terminated = false;
  #onMessage: ((reply: AnalysisReply) => void) | undefined;
  #onExit: (() => void) | undefined;

  postMessage(request: AnalysisRequest): void {
    this.sent.push(request);
  }

  on(event: 'message' | 'exit', listener: ((reply: AnalysisReply) => void) | (() => void)): this {
    if (event === 'message') this.#onMessage = listener as (reply: AnalysisReply) => void;
    else this.#onExit = listener as () => void;
    return this;
  }

  /** As Worker.terminate(): the exit event follows. */
  terminate(): Promise<number> {
    this.terminated = true;
    this.exit();
    return Promise.resolve(1);
  }

  /** The thread says it is ready. */
  ready(): void {
    this.#onMessage!({ type: 'ready' });
  }

  /** Sends any reply, as a thread could. */
  reply(reply: AnalysisReply): void {
    this.#onMessage!(reply);
  }

  /** Answers the last request it was sent with the real analysis of its texts. */
  answer(): void {
    const request = this.sent.at(-1)!;
    const allow = new Set(request.allow);
    this.reply({
      type: 'answer',
      id: request.id,
      analyses: request.texts.map((text, i) => analyseMessage(text, request.names[i], allow)),
    });
  }

  /** The thread exits (crashes, or was terminated). Only once, like a real one. */
  exit(): void {
    const onExit = this.#onExit;
    this.#onExit = undefined;
    onExit?.();
  }
}

/**
 * A start function for the pool that makes fake threads and keeps them, in
 * the order they were started.
 */
export function fakeWorkers(): {
  start: () => FakeDetectionWorker;
  started: FakeDetectionWorker[];
} {
  const started: FakeDetectionWorker[] = [];
  return {
    started,
    start: () => {
      const worker = new FakeDetectionWorker();
      started.push(worker);
      return worker;
    },
  };
}
