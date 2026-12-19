// What GET /metrics reports, in the Prometheus text format, version 0.0.4
// (ADR-058). Off unless PSEUDONYM_METRICS=true.
//
// Counts and timings only. Every label value comes from the code's own
// lists: a type from DETECTION_TYPES, an HTTP status code, true/false/
// unknown, a stream outcome from STREAM_OUTCOMES, p50/p99/max. Nothing from a request ever becomes a label or a
// value, so nothing here can carry personal data. Written by hand: a few
// counters and two histograms do not need a dependency (rule 7).

import { monitorEventLoopDelay } from 'node:perf_hooks';
import { DETECTION_TYPES, type DetectionType } from '../detection/types.js';
import type { PlaceholderNamespace } from '../redaction/placeholder.js';
import { RequestBlocked } from './errors.js';

export const METRICS_CONTENT_TYPE = 'text/plain; version=0.0.4; charset=utf-8';

/**
 * Seconds. Prometheus's default buckets, plus 30, 60 and 120 s: a local
 * model on a CPU can take minutes (the provider timeout is 120 s).
 */
export const REQUEST_BUCKETS: readonly number[] = [
  0.005, 0.01, 0.025, 0.05, 0.1, 0.25, 0.5, 1, 2.5, 5, 10, 30, 60, 120,
];

/**
 * Seconds. About 1 s for a full 256 KiB body of digits on its own; with
 * the detection pool (ADR-061), waiting in its queue counts too, up to its
 * timeout.
 */
export const REDACTION_BUCKETS: readonly number[] = [
  0.001, 0.0025, 0.005, 0.01, 0.025, 0.05, 0.1, 0.25, 0.5, 1, 2.5, 5, 10,
];

/** Whether a request was streamed; `unknown` if refused before its body was parsed. */
export type StreamLabel = 'true' | 'false' | 'unknown';

/**
 * How a stream that had started (status 200 sent) ended (ADR-058
 * amendment): its `[DONE]` sent, an `error` event sent instead, or the
 * client gone before the end.
 */
export const STREAM_OUTCOMES = ['completed', 'failed', 'client_left'] as const;
export type StreamOutcome = (typeof STREAM_OUTCOMES)[number];

/** The part of Node's event-loop delay histogram this reads, in nanoseconds. */
export interface LoopDelay {
  percentile(percentile: number): number;
  readonly max: number;
  reset(): void;
  disable(): void;
}

function startLoopDelay(): LoopDelay {
  const histogram = monitorEventLoopDelay({ resolution: 10 });
  histogram.enable();
  return histogram;
}

class Histogram {
  readonly #buckets: readonly number[];
  readonly #counts: number[];
  #sum = 0;
  #count = 0;

  constructor(buckets: readonly number[]) {
    this.#buckets = buckets;
    this.#counts = buckets.map(() => 0);
  }

  // Cumulative as stored: an observation counts in every bucket at or above it.
  observe(seconds: number): void {
    this.#sum += seconds;
    this.#count += 1;
    for (const [i, le] of this.#buckets.entries()) {
      if (seconds <= le) this.#counts[i]! += 1;
    }
  }

  lines(name: string): string[] {
    return [
      ...this.#buckets.map((le, i) => `${name}_bucket{le="${le}"} ${this.#counts[i]}`),
      `${name}_bucket{le="+Inf"} ${this.#count}`,
      `${name}_sum ${this.#sum}`,
      `${name}_count ${this.#count}`,
    ];
  }
}

const perType = (): Map<DetectionType, number> => new Map(DETECTION_TYPES.map((t) => [t, 0]));

const NS_PER_SECOND = 1e9;

export class Metrics {
  readonly #requests = new Map<string, number>();
  readonly #redacted = perType();
  readonly #blocked = perType();
  readonly #streams = new Map<StreamOutcome, number>(STREAM_OUTCOMES.map((o) => [o, 0]));
  readonly #requestDuration = new Histogram(REQUEST_BUCKETS);
  readonly #redactionDuration = new Histogram(REDACTION_BUCKETS);
  readonly #loop: LoopDelay;

  constructor(loop: LoopDelay = startLoopDelay()) {
    this.#loop = loop;
  }

  /** A chat request answered: its status, whether streamed, and how long it took. */
  request(status: number, stream: StreamLabel, seconds: number): void {
    const key = `status="${status}",stream="${stream}"`;
    this.#requests.set(key, (this.#requests.get(key) ?? 0) + 1);
    this.#requestDuration.observe(seconds);
  }

  /** The placeholders one request's mapping assigned, per namespace. Literals are not values. */
  redacted(counts: ReadonlyMap<PlaceholderNamespace, number>): void {
    for (const [namespace, count] of counts) {
      if (namespace === 'LITERAL') continue;
      this.#redacted.set(namespace, this.#redacted.get(namespace)! + count);
    }
  }

  /** One request refused by the policy, with the blocked types it held (ADR-057). */
  blocked(types: readonly DetectionType[]): void {
    for (const type of types) this.#blocked.set(type, this.#blocked.get(type)! + 1);
  }

  /**
   * One started stream ended. Counted apart from requests_total, whose
   * status is the 200 sent before the stream could fail, and which a client
   * that leaves mid-answer never reaches.
   */
  streamEnded(outcome: StreamOutcome): void {
    this.#streams.set(outcome, this.#streams.get(outcome)! + 1);
  }

  /** How long one request's redaction step took, queue and worker included (ADR-061). */
  redaction(seconds: number): void {
    this.#redactionDuration.observe(seconds);
  }

  /** The exposition text. Resets the event-loop figures, so each scrape sees its own interval. */
  render(): string {
    const loop = (stat: string, ns: number) =>
      `pseudonym_event_loop_delay_seconds{stat="${stat}"} ${ns / NS_PER_SECOND}`;
    const lines = [
      '# HELP pseudonym_requests_total Chat requests answered, by HTTP status and whether streamed.',
      '# TYPE pseudonym_requests_total counter',
      ...[...this.#requests.keys()]
        .sort()
        .map((key) => `pseudonym_requests_total{${key}} ${this.#requests.get(key)}`),
      '# HELP pseudonym_values_redacted_total Distinct values replaced by a placeholder, per request, by type.',
      '# TYPE pseudonym_values_redacted_total counter',
      ...[...this.#redacted].map(([t, n]) => `pseudonym_values_redacted_total{type="${t}"} ${n}`),
      '# HELP pseudonym_requests_blocked_total Requests refused by the policy, by each blocked type found.',
      '# TYPE pseudonym_requests_blocked_total counter',
      ...[...this.#blocked].map(([t, n]) => `pseudonym_requests_blocked_total{type="${t}"} ${n}`),
      '# HELP pseudonym_stream_outcomes_total Streams that started, by how they ended.',
      '# TYPE pseudonym_stream_outcomes_total counter',
      ...[...this.#streams].map(([o, n]) => `pseudonym_stream_outcomes_total{outcome="${o}"} ${n}`),
      '# HELP pseudonym_request_duration_seconds Whole chat requests, provider and stream included.',
      '# TYPE pseudonym_request_duration_seconds histogram',
      ...this.#requestDuration.lines('pseudonym_request_duration_seconds'),
      '# HELP pseudonym_redaction_duration_seconds Time the redaction step took per request, detection queue and worker included.',
      '# TYPE pseudonym_redaction_duration_seconds histogram',
      ...this.#redactionDuration.lines('pseudonym_redaction_duration_seconds'),
      '# HELP pseudonym_event_loop_delay_seconds Event-loop delay since the last scrape.',
      '# TYPE pseudonym_event_loop_delay_seconds gauge',
      loop('p50', this.#loop.percentile(50)),
      loop('p99', this.#loop.percentile(99)),
      loop('max', this.#loop.max),
    ];
    this.#loop.reset();
    return `${lines.join('\n')}\n`;
  }

  /** Stops the event-loop monitor (the server calls it on close). */
  close(): void {
    this.#loop.disable();
  }
}

/**
 * How a started stream ended. `finished`: every event was produced, `[DONE]`
 * or an `error` event last. `clientLeft`: the client's connection closed
 * before the response was written in full. `failed`: an `error` event was
 * sent. A stream left unfinished was stopped by its consumer, which only a
 * closed connection does, so that is the client leaving too.
 */
export function streamOutcome(
  finished: boolean,
  clientLeft: boolean,
  failed: boolean,
): StreamOutcome {
  if (clientLeft || !finished) return 'client_left';
  return failed ? 'failed' : 'completed';
}

/**
 * Runs `redact`, recording how long it took (with the detection pool, its
 * queue and the worker included; ADR-061), and, if the policy refused the
 * request, which types it blocked. Any error is rethrown unchanged.
 * Without metrics, just runs it.
 */
export async function measureRedaction<T>(
  metrics: Metrics | undefined,
  redact: () => Promise<T>,
): Promise<T> {
  if (metrics === undefined) return redact();
  const start = performance.now();
  try {
    return await redact();
  } catch (error) {
    if (error instanceof RequestBlocked) metrics.blocked(error.types);
    throw error;
  } finally {
    metrics.redaction((performance.now() - start) / 1000);
  }
}
