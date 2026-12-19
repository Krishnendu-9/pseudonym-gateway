// Detection off the event loop (ADR-061; bug-log 79). A fixed number of
// worker threads each run analyseMessage() (redact.ts), the pure half of
// redaction, one request at a time; the main thread keeps the mapping, the
// policy and the RedactedText brand, and applies each answer with
// applyAnalysis(). The rest of a request waits in a queue of fixed size.
//
// Fail closed, always: a full queue, a request past its deadline, a worker
// that crashed with a request on it, or no worker left is a 503
// (DetectionUnavailable), never a request sent without its analysis. A job
// still running at its deadline has its worker terminated and replaced:
// detection is plain JavaScript, safe to stop mid-call (unlike the name
// model, bug-log 68). A worker that fails to start is not replaced, so a
// broken build cannot restart threads forever.
//
// What crosses to a thread: the texts, the name spans, the allowed types.
// What crosses back: spans, namespaces, value keys and reserved indices.
// Each answer is checked against its own texts before it is used. An error
// thrown inside a thread is never read: its message may quote the text.

import { availableParallelism } from 'node:os';
import { Worker } from 'node:worker_threads';
import { DETECTION_TYPES, type DetectionType } from '../detection/types.js';
import type { Span } from '../detection/normalise.js';
import { analyseMessage, type MessageAnalysis } from '../redaction/redact.js';
import { DetectionUnavailable, type DetectionFailure } from './errors.js';
import { threadEntry } from './thread-entry.js';

export interface DetectionPoolOptions {
  /** How many worker threads analyse at once. */
  readonly workers: number;
  /** How many requests may wait while every worker is busy. */
  readonly maxQueue: number;
  /** How long a request may take, waiting and analysis together. */
  readonly timeoutMs: number;
}

/** The default worker count: one CPU left to the event loop, at least 1, at most 4. */
export const defaultWorkers = (cpus: number = availableParallelism()): number =>
  Math.min(4, Math.max(1, cpus - 1));

/** From the pool to a thread: one request's texts. */
export interface AnalysisRequest {
  readonly id: number;
  readonly texts: readonly string[];
  /** The name finder's spans for each text, or undefined (names off). */
  readonly names: readonly (readonly Span[] | undefined)[];
  readonly allow: readonly DetectionType[];
}

/** From a thread to the pool. */
export type AnalysisReply =
  | { readonly type: 'ready' }
  | { readonly type: 'answer'; readonly id: number; readonly analyses: unknown }
  | { readonly type: 'failed'; readonly id: number };

/** The thread's side of its port, as serveAnalysis() uses it. */
export interface ReplyPort {
  postMessage(reply: AnalysisReply): void;
  on(event: 'message', listener: (request: AnalysisRequest) => void): unknown;
}

/**
 * Runs in a thread: says it is ready, then answers each request with
 * analyseMessage() of each of its texts, in order. One whose analysis
 * throws is answered `failed`, with nothing of the error.
 */
export function serveAnalysis(port: ReplyPort): void {
  port.on('message', (request) => {
    try {
      const allow = new Set(request.allow);
      const analyses = request.texts.map((text, i) =>
        analyseMessage(text, request.names[i], allow),
      );
      port.postMessage({ type: 'answer', id: request.id, analyses });
    } catch {
      port.postMessage({ type: 'failed', id: request.id });
    }
  });
  port.postMessage({ type: 'ready' });
}

/** What the pool needs of a thread: Worker's own API, narrowed so tests can fake it. */
export interface PoolWorker {
  postMessage(request: AnalysisRequest): void;
  on(event: 'message', listener: (reply: AnalysisReply) => void): unknown;
  on(event: 'exit', listener: () => void): unknown;
  terminate(): Promise<unknown>;
}

/**
 * Starts one detection thread on `thread` (the shipped entry unless a test
 * gives another). Its own errors are swallowed, never read: they may quote
 * input. The thread exits after one, and its exit is what the pool acts on.
 */
export function startAnalysisWorker(
  thread: { entry: URL; execArgv: string[] } = threadEntry(
    import.meta.url,
    'detection-worker-entry',
  ),
): PoolWorker {
  const worker = new Worker(thread.entry, { execArgv: thread.execArgv });
  worker.on('error', () => {});
  return worker;
}

/** An answer the pool could not use, or a thread that answered `failed`: a bug, so a 500. */
export class AnalysisFailed extends Error {
  constructor() {
    super('the detection worker could not analyse the request');
    this.name = 'AnalysisFailed';
  }
}

/** Why the pool did not start. Fixed text: nothing of a thread's own error is kept. */
export class DetectionStartError extends Error {
  constructor() {
    super('the detection workers did not start');
    this.name = 'DetectionStartError';
  }
}

/** How long the threads may take to say they are ready before start-up is refused. */
export const POOL_START_TIMEOUT_MS = 60_000;

const NAMESPACES: ReadonlySet<unknown> = new Set([...DETECTION_TYPES, 'LITERAL']);

const isIndex = (value: unknown): value is number =>
  Number.isSafeInteger(value) && Number(value) >= 0;

/** Whether `value` can be one text's analysis: every span in bounds, in order, not overlapping. */
function fitsText(value: unknown, length: number): boolean {
  if (typeof value !== 'object' || value === null) return false;
  const { reserved, spans } = value as { reserved?: unknown; spans?: unknown };
  if (!Array.isArray(reserved) || !Array.isArray(spans)) return false;
  const reservedOk = reserved.every(
    (entry: unknown) =>
      Array.isArray(entry) && entry.length === 2 && NAMESPACES.has(entry[0]) && isIndex(entry[1]),
  );
  let previousEnd = 0;
  for (const span of spans as unknown[]) {
    if (typeof span !== 'object' || span === null) return false;
    const { start, end, namespace, key } = span as Record<string, unknown>;
    if (!isIndex(start) || !isIndex(end) || start < previousEnd || end <= start || end > length) {
      return false;
    }
    if (!NAMESPACES.has(namespace) || typeof key !== 'string') return false;
    previousEnd = end;
  }
  return reservedOk;
}

/** Whether `value` is an analysis of each of `texts`, in order (ADR-061). */
export function fitsTexts(value: unknown, texts: readonly string[]): value is MessageAnalysis[] {
  return (
    Array.isArray(value) &&
    value.length === texts.length &&
    value.every((analysis: unknown, i) => fitsText(analysis, texts[i]!.length))
  );
}

interface Job {
  readonly request: AnalysisRequest;
  readonly resolve: (analyses: MessageAnalysis[]) => void;
  readonly reject: (error: Error) => void;
  settled: boolean;
  slot?: Slot;
  timer?: NodeJS.Timeout;
  signal?: AbortSignal;
  onAbort?: () => void;
}

interface Slot {
  readonly worker: PoolWorker;
  ready: boolean;
  job: Job | undefined;
}

export class DetectionPool {
  readonly #options: DetectionPoolOptions;
  readonly #start: () => PoolWorker;
  readonly #slots = new Set<Slot>();
  readonly #queue: Job[] = [];
  readonly #ready: Promise<void>;
  #nextId = 0;
  #closed = false;
  /** Settles the start-up promise; undefined once it has settled. */
  #startup: { resolve: () => void; reject: (error: Error) => void } | undefined;

  constructor(
    options: DetectionPoolOptions,
    start: () => PoolWorker = startAnalysisWorker,
    startTimeoutMs: number = POOL_START_TIMEOUT_MS,
  ) {
    this.#options = options;
    this.#start = start;
    this.#ready = new Promise((resolve, reject) => {
      this.#startup = { resolve, reject };
    });
    // Nobody may be waiting yet; a refusal is still seen by ready().
    this.#ready.catch(() => {});
    const timer = setTimeout(() => this.#startFailed(), startTimeoutMs);
    void this.#ready.then(
      () => clearTimeout(timer),
      () => clearTimeout(timer),
    );
    for (let i = 0; i < options.workers; i++) this.#spawn();
  }

  /** Resolves once every thread has said it is ready; rejects with DetectionStartError. */
  ready(): Promise<void> {
    return this.#ready;
  }

  /** False once no thread is left (every one failed to start), or after close(). */
  get healthy(): boolean {
    return !this.#closed && this.#slots.size > 0;
  }

  /**
   * The analysis of each of `texts`, in order. Rejects with
   * DetectionUnavailable (503) when the pool cannot answer in time, and
   * with AnalysisFailed (500) when a thread's answer cannot be used.
   */
  analyse(
    texts: readonly string[],
    names: readonly (readonly Span[] | undefined)[],
    allow: ReadonlySet<DetectionType>,
    signal?: AbortSignal,
  ): Promise<MessageAnalysis[]> {
    if (!this.healthy) return Promise.reject(new DetectionUnavailable('unavailable'));
    if (signal?.aborted) return Promise.reject(new DetectionUnavailable('aborted'));
    if (this.#idleSlot() === undefined && this.#queue.length >= this.#options.maxQueue) {
      return Promise.reject(new DetectionUnavailable('queue_full'));
    }
    return new Promise((resolve, reject) => {
      const request = { id: this.#nextId++, texts, names, allow: [...allow] };
      const job: Job = { request, resolve, reject, settled: false };
      job.timer = setTimeout(() => this.#timeout(job), this.#options.timeoutMs);
      if (signal) {
        job.signal = signal;
        job.onAbort = () => this.#abort(job);
        signal.addEventListener('abort', job.onAbort, { once: true });
      }
      this.#queue.push(job);
      this.#dispatch();
    });
  }

  /** Stops every thread. Requests still waiting or running get a 503. */
  async close(): Promise<void> {
    this.#closed = true;
    for (const job of [...this.#queue]) this.#fail(job, 'unavailable');
    const slots = [...this.#slots];
    for (const slot of slots) if (slot.job) this.#leaveWorker(slot.job, 'unavailable');
    this.#startFailed();
    await Promise.all(slots.map((slot) => slot.worker.terminate()));
  }

  #spawn(): void {
    const slot: Slot = { worker: this.#start(), ready: false, job: undefined };
    this.#slots.add(slot);
    slot.worker.on('message', (reply) => this.#reply(slot, reply));
    slot.worker.on('exit', () => this.#exit(slot));
  }

  #idleSlot(): Slot | undefined {
    for (const slot of this.#slots) if (slot.ready && slot.job === undefined) return slot;
    return undefined;
  }

  #dispatch(): void {
    for (let slot = this.#idleSlot(); slot !== undefined; slot = this.#idleSlot()) {
      const job = this.#queue.shift();
      if (job === undefined) return;
      slot.job = job;
      job.slot = slot;
      slot.worker.postMessage(job.request);
    }
  }

  #reply(slot: Slot, reply: AnalysisReply): void {
    if (reply.type === 'ready') {
      slot.ready = true;
      if (this.#startup && [...this.#slots].every((s) => s.ready)) {
        this.#startup.resolve();
        this.#startup = undefined;
      }
      this.#dispatch();
      return;
    }
    const job = slot.job;
    if (job === undefined || job.request.id !== reply.id) return;
    slot.job = undefined;
    clearTimeout(job.timer);
    if (reply.type === 'answer' && fitsTexts(reply.analyses, job.request.texts)) {
      if (this.#settle(job)) job.resolve(reply.analyses);
    } else if (this.#settle(job)) {
      job.reject(new AnalysisFailed());
    }
    this.#dispatch();
  }

  // The deadline. A job still in a thread is refused and its thread
  // stopped, whether or not its client is still waiting: a thread that
  // never finishes must not stay busy forever. The exit replaces it.
  #timeout(job: Job): void {
    this.#fail(job, 'timeout');
    const slot = job.slot;
    if (slot !== undefined && slot.job === job) void slot.worker.terminate();
  }

  // A request whose client left: dropped from the queue, or, if a thread
  // has it, refused now and its answer ignored when it comes. Its
  // deadline still runs (#timeout).
  #abort(job: Job): void {
    this.#fail(job, 'aborted');
  }

  #exit(slot: Slot): void {
    this.#slots.delete(slot);
    if (this.#closed) return;
    if (slot.job) this.#leaveWorker(slot.job, 'crashed');
    if (slot.ready) {
      this.#spawn();
    } else {
      // Never started: not replaced. Start-up is refused if still pending.
      this.#startFailed();
      if (this.#slots.size === 0) {
        for (const job of [...this.#queue]) this.#fail(job, 'unavailable');
      }
    }
    this.#dispatch();
  }

  #startFailed(): void {
    if (this.#startup === undefined) return;
    this.#startup.reject(new DetectionStartError());
    this.#startup = undefined;
  }

  /** Refuses `job` (if not yet refused); a queued job leaves the queue and its deadline. */
  #fail(job: Job, reason: DetectionFailure): void {
    const queued = this.#queue.indexOf(job);
    if (queued >= 0) {
      this.#queue.splice(queued, 1);
      clearTimeout(job.timer);
    }
    if (this.#settle(job)) job.reject(new DetectionUnavailable(reason));
  }

  /** A running job whose thread is gone: its deadline ends, and it is refused. */
  #leaveWorker(job: Job, reason: DetectionFailure): void {
    clearTimeout(job.timer);
    this.#fail(job, reason);
  }

  /** Marks `job` settled; false if it already was. */
  #settle(job: Job): boolean {
    if (job.settled) return false;
    job.settled = true;
    if (job.onAbort) job.signal!.removeEventListener('abort', job.onAbort);
    return true;
  }
}
