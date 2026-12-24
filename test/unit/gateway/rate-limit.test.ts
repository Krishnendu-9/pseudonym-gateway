// The optional limit per client address (ADR-066), on a fake clock: a fixed
// one-minute window per address, a Retry-After of at least one second, and
// expired addresses dropped so the map does not grow without end.

import { describe, expect, it } from 'vitest';
import { RateLimiter, rateLimited } from '../../../src/gateway/rate-limit.js';

function clock(start = 1_000_000): { now: () => number; advance: (ms: number) => void } {
  let time = start;
  return { now: () => time, advance: (ms) => (time += ms) };
}

describe('RateLimiter', () => {
  it('allows the limit in a minute, then gives the seconds left', () => {
    const { now, advance } = clock();
    const limiter = new RateLimiter(3, now);
    expect([limiter.take('a'), limiter.take('a'), limiter.take('a')]).toEqual([0, 0, 0]);
    advance(20_000);
    expect(limiter.take('a')).toBe(40);
    advance(39_900);
    expect(limiter.take('a')).toBe(1);
  });

  it('starts a new window a minute after the first request', () => {
    const { now, advance } = clock();
    const limiter = new RateLimiter(1, now);
    expect([limiter.take('a'), limiter.take('a')]).toEqual([0, 60]);
    advance(60_000);
    expect([limiter.take('a'), limiter.take('a')]).toEqual([0, 60]);
  });

  it('counts each address on its own', () => {
    const limiter = new RateLimiter(1, clock().now);
    expect([limiter.take('a'), limiter.take('b'), limiter.take('a')]).toEqual([0, 0, 60]);
  });

  it('drops expired addresses, at most once a window', () => {
    const { now, advance } = clock();
    const limiter = new RateLimiter(5, now);
    limiter.take('a');
    limiter.take('b');
    advance(30_000);
    limiter.take('c');
    expect(limiter.size).toBe(3);
    advance(31_000); // a and b expired; c is 31 s old
    limiter.take('d');
    expect(limiter.size).toBe(2);
    advance(1_000); // a sweep ran a second ago: c stays until the next one
    limiter.take('e');
    expect(limiter.size).toBe(3);
  });

  it('uses the real clock by default', () => {
    const limiter = new RateLimiter(1);
    expect([limiter.take('a'), limiter.take('a') > 0]).toEqual([0, true]);
  });
});

describe('rateLimited', () => {
  it('is a 429 with fixed text, OpenAI’s code and Retry-After', () => {
    const error = rateLimited(17);
    expect([error.statusCode, error.headers, error.body()]).toEqual([
      429,
      { 'retry-after': '17' },
      {
        error: {
          message: 'too many requests from this address',
          type: 'invalid_request_error',
          param: null,
          code: 'rate_limit_exceeded',
        },
      },
    ]);
  });
});
