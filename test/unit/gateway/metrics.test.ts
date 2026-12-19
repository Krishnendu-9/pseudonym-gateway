// The metrics text (ADR-058): counters and histograms in the Prometheus
// text format, every label from the code's own lists, and redaction
// measured without changing what it returns or throws. A fake event-loop
// monitor makes every figure exact.

import { describe, expect, it } from 'vitest';
import { DETECTION_TYPES } from '../../../src/detection/types.js';
import { RequestBlocked } from '../../../src/gateway/errors.js';
import {
  measureRedaction,
  Metrics,
  REDACTION_BUCKETS,
  REQUEST_BUCKETS,
  STREAM_OUTCOMES,
  streamOutcome,
  type LoopDelay,
} from '../../../src/gateway/metrics.js';

class FakeLoop implements LoopDelay {
  resets = 0;
  disabled = false;
  max = 40_000_000; // 40 ms
  percentile(p: number): number {
    return p === 50 ? 2_000_000 : 25_000_000; // 2 ms, 25 ms
  }
  reset(): void {
    this.resets += 1;
  }
  disable(): void {
    this.disabled = true;
  }
}

const linesOf = (text: string, prefix: string): string[] =>
  text.split('\n').filter((line) => line.startsWith(prefix));

describe('Metrics.render', () => {
  it('starts with every type at 0, no requests, empty histograms, and ends with a newline', () => {
    const text = new Metrics(new FakeLoop()).render();
    expect([
      linesOf(text, 'pseudonym_values_redacted_total{').length,
      linesOf(text, 'pseudonym_requests_blocked_total{').length,
      linesOf(text, 'pseudonym_requests_total{').length,
      linesOf(text, 'pseudonym_request_duration_seconds_count'),
      linesOf(text, 'pseudonym_redaction_duration_seconds_bucket').length,
      text.endsWith('\n'),
    ]).toEqual([
      DETECTION_TYPES.length,
      DETECTION_TYPES.length,
      0,
      ['pseudonym_request_duration_seconds_count 0'],
      REDACTION_BUCKETS.length + 1,
      true,
    ]);
  });

  it('declares each family once, with HELP and TYPE', () => {
    const text = new Metrics(new FakeLoop()).render();
    expect(linesOf(text, '# TYPE ')).toEqual([
      '# TYPE pseudonym_requests_total counter',
      '# TYPE pseudonym_values_redacted_total counter',
      '# TYPE pseudonym_requests_blocked_total counter',
      '# TYPE pseudonym_stream_outcomes_total counter',
      '# TYPE pseudonym_request_duration_seconds histogram',
      '# TYPE pseudonym_redaction_duration_seconds histogram',
      '# TYPE pseudonym_event_loop_delay_seconds gauge',
    ]);
    expect(linesOf(text, '# HELP ').length).toBe(7);
  });

  it('counts streams by outcome, every outcome present from the start', () => {
    const metrics = new Metrics(new FakeLoop());
    const before = linesOf(metrics.render(), 'pseudonym_stream_outcomes_total{');
    metrics.streamEnded('completed');
    metrics.streamEnded('completed');
    metrics.streamEnded('client_left');
    const text = metrics.render();
    expect([before, linesOf(text, 'pseudonym_stream_outcomes_total{')]).toEqual([
      STREAM_OUTCOMES.map((o) => `pseudonym_stream_outcomes_total{outcome="${o}"} 0`),
      [
        'pseudonym_stream_outcomes_total{outcome="completed"} 2',
        'pseudonym_stream_outcomes_total{outcome="failed"} 0',
        'pseudonym_stream_outcomes_total{outcome="client_left"} 1',
      ],
    ]);
  });

  it('counts requests by status and stream, sorted', () => {
    const metrics = new Metrics(new FakeLoop());
    metrics.request(200, 'false', 0.2);
    metrics.request(200, 'false', 0.3);
    metrics.request(200, 'true', 1);
    metrics.request(401, 'unknown', 0.001);
    expect(linesOf(metrics.render(), 'pseudonym_requests_total{')).toEqual([
      'pseudonym_requests_total{status="200",stream="false"} 2',
      'pseudonym_requests_total{status="200",stream="true"} 1',
      'pseudonym_requests_total{status="401",stream="unknown"} 1',
    ]);
  });

  it('a histogram is cumulative, with +Inf, sum and count', () => {
    const metrics = new Metrics(new FakeLoop());
    for (const seconds of [0.004, 0.005, 0.3, 200]) metrics.request(200, 'false', seconds);
    const text = metrics.render();
    const bucket = (le: string) =>
      linesOf(text, `pseudonym_request_duration_seconds_bucket{le="${le}"}`)[0];
    expect([
      bucket('0.005'),
      bucket('0.25'),
      bucket('0.5'),
      bucket('120'),
      bucket('+Inf'),
      linesOf(text, 'pseudonym_request_duration_seconds_sum')[0],
      linesOf(text, 'pseudonym_request_duration_seconds_count')[0],
      linesOf(text, 'pseudonym_request_duration_seconds_bucket').length,
    ]).toEqual([
      'pseudonym_request_duration_seconds_bucket{le="0.005"} 2',
      'pseudonym_request_duration_seconds_bucket{le="0.25"} 2',
      'pseudonym_request_duration_seconds_bucket{le="0.5"} 3',
      'pseudonym_request_duration_seconds_bucket{le="120"} 3',
      'pseudonym_request_duration_seconds_bucket{le="+Inf"} 4',
      `pseudonym_request_duration_seconds_sum ${0.004 + 0.005 + 0.3 + 200}`,
      'pseudonym_request_duration_seconds_count 4',
      REQUEST_BUCKETS.length + 1,
    ]);
  });

  it('adds redacted values per type across requests; literals are not values', () => {
    const metrics = new Metrics(new FakeLoop());
    metrics.redacted(
      new Map([
        ['CARD', 2],
        ['LITERAL', 5],
      ]),
    );
    metrics.redacted(
      new Map([
        ['CARD', 1],
        ['EMAIL', 1],
      ]),
    );
    const text = metrics.render();
    expect([
      linesOf(text, 'pseudonym_values_redacted_total{type="CARD"}'),
      linesOf(text, 'pseudonym_values_redacted_total{type="EMAIL"}'),
      linesOf(text, 'pseudonym_values_redacted_total{type="AADHAAR"}'),
      text.includes('LITERAL'),
    ]).toEqual([
      ['pseudonym_values_redacted_total{type="CARD"} 3'],
      ['pseudonym_values_redacted_total{type="EMAIL"} 1'],
      ['pseudonym_values_redacted_total{type="AADHAAR"} 0'],
      false,
    ]);
  });

  it('counts a block once per blocked type, and redaction time in its own histogram', () => {
    const metrics = new Metrics(new FakeLoop());
    metrics.blocked(['AADHAAR', 'CARD']);
    metrics.blocked(['CARD']);
    metrics.redaction(0.002);
    const text = metrics.render();
    expect([
      linesOf(text, 'pseudonym_requests_blocked_total{type="AADHAAR"}'),
      linesOf(text, 'pseudonym_requests_blocked_total{type="CARD"}'),
      linesOf(text, 'pseudonym_redaction_duration_seconds_bucket{le="0.001"}'),
      linesOf(text, 'pseudonym_redaction_duration_seconds_bucket{le="0.0025"}'),
      linesOf(text, 'pseudonym_request_duration_seconds_count'),
    ]).toEqual([
      ['pseudonym_requests_blocked_total{type="AADHAAR"} 1'],
      ['pseudonym_requests_blocked_total{type="CARD"} 2'],
      ['pseudonym_redaction_duration_seconds_bucket{le="0.001"} 0'],
      ['pseudonym_redaction_duration_seconds_bucket{le="0.0025"} 1'],
      ['pseudonym_request_duration_seconds_count 0'],
    ]);
  });

  it('reports the event-loop delay in seconds, resets it at each scrape, and stops it on close', () => {
    const loop = new FakeLoop();
    const metrics = new Metrics(loop);
    const text = metrics.render();
    metrics.render();
    metrics.close();
    expect([
      linesOf(text, 'pseudonym_event_loop_delay_seconds{'),
      loop.resets,
      loop.disabled,
    ]).toEqual([
      [
        'pseudonym_event_loop_delay_seconds{stat="p50"} 0.002',
        'pseudonym_event_loop_delay_seconds{stat="p99"} 0.025',
        'pseudonym_event_loop_delay_seconds{stat="max"} 0.04',
      ],
      2,
      true,
    ]);
  });

  it("with Node's own monitor: three numeric gauges", () => {
    const metrics = new Metrics();
    try {
      const values = linesOf(metrics.render(), 'pseudonym_event_loop_delay_seconds{').map((line) =>
        Number(line.split(' ')[1]),
      );
      expect([values.length, values.every((v) => Number.isFinite(v) && v >= 0)]).toEqual([3, true]);
    } finally {
      metrics.close();
    }
  });
});

describe('streamOutcome', () => {
  // [finished, client left, failed] -> outcome, every combination.
  it.each([
    [true, false, false, 'completed'],
    [true, false, true, 'failed'],
    [true, true, false, 'client_left'],
    [true, true, true, 'client_left'],
    [false, false, false, 'client_left'],
    [false, false, true, 'client_left'],
    [false, true, false, 'client_left'],
    [false, true, true, 'client_left'],
  ] as const)('finished %s, client left %s, failed %s: %s', (finished, left, failed, outcome) => {
    expect(streamOutcome(finished, left, failed)).toBe(outcome);
  });
});

describe('measureRedaction', () => {
  it('without metrics, just runs it', async () => {
    await expect(measureRedaction(undefined, async () => 'out')).resolves.toBe('out');
  });

  it('returns what redaction returns, and records its time', async () => {
    const metrics = new Metrics(new FakeLoop());
    const out = await measureRedaction(metrics, async () => 'out');
    expect([out, linesOf(metrics.render(), 'pseudonym_redaction_duration_seconds_count')]).toEqual([
      'out',
      ['pseudonym_redaction_duration_seconds_count 1'],
    ]);
  });

  it('records the time once the redaction settles, not when it starts (ADR-061: the queue counts)', async () => {
    const metrics = new Metrics(new FakeLoop());
    let finish!: (value: string) => void;
    const measured = measureRedaction(metrics, () => new Promise<string>((r) => (finish = r)));
    const before = linesOf(metrics.render(), 'pseudonym_redaction_duration_seconds_count');
    finish('out');
    await measured;
    expect([
      before,
      linesOf(metrics.render(), 'pseudonym_redaction_duration_seconds_count'),
    ]).toEqual([
      ['pseudonym_redaction_duration_seconds_count 0'],
      ['pseudonym_redaction_duration_seconds_count 1'],
    ]);
  });

  it('a policy refusal: rethrown unchanged, its types counted, its time recorded', async () => {
    const metrics = new Metrics(new FakeLoop());
    const blocked = new RequestBlocked(['IP', 'CARD']);
    await expect(
      measureRedaction(metrics, () => {
        throw blocked;
      }),
    ).rejects.toBe(blocked);
    const text = metrics.render();
    expect([
      linesOf(text, 'pseudonym_requests_blocked_total{type="IP"}'),
      linesOf(text, 'pseudonym_redaction_duration_seconds_count'),
    ]).toEqual([
      ['pseudonym_requests_blocked_total{type="IP"} 1'],
      ['pseudonym_redaction_duration_seconds_count 1'],
    ]);
  });

  it('any other error: rethrown unchanged, nothing counted as blocked', async () => {
    const metrics = new Metrics(new FakeLoop());
    const failure = new Error('x');
    await expect(
      measureRedaction(metrics, () => {
        throw failure;
      }),
    ).rejects.toBe(failure);
    expect(
      linesOf(metrics.render(), 'pseudonym_requests_blocked_total{').every((l) => l.endsWith(' 0')),
    ).toBe(true);
  });
});
