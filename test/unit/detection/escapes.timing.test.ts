// Linear-time checks for reading JSON escapes (ADR-068). They run in the
// `timing` project (vitest.config.ts, ADR-032).

import { describe, it } from 'vitest';
import { detect } from '../../../src/detection/detect.js';
import { expectLinearTime } from '../../support/linear-time.js';

describe('JSON escapes: linear time', () => {
  it.each([
    ['a long run of backslashes', 25_000, (n: number) => '\\'.repeat(n)],
    ['line breaks', 10_000, (n: number) => '\\n'.repeat(n / 2)],
    ['escaped digits', 6_000, (n: number) => '\\u0039'.repeat(n / 6)],
    ['numbers after line breaks', 6_000, (n: number) => '\\n9876543210'.repeat(n / 12)],
    ['broken escapes', 10_000, (n: number) => '\\u00'.repeat(n / 4)],
  ])('scans %s in linear time', (_name, size, make) => {
    expectLinearTime(make, size, detect);
  });
});
