// The no-leak test under each allowed type (ADR-057): allowing one type
// must never send a value of another. Bugs 80 and 82 were both of that kind,
// and both were found by a probe and a mutation run, not by a test that
// looked widely. This one looks widely: the no-leak test's seeded histories
// (test/support/no-leak-histories.ts) go through the real gateway once per
// planted type T, with `T:allow`.
//
// What may be sent: the planted values of type T, and a value of another
// type that the default policy itself reads as T and as nothing else. That
// is the gateway's own reading of the text, not a leak: a planted bank
// number that is also a valid mobile number is a phone number, and with
// phone numbers allowed it is sent. The reading is taken from detect() on
// exactly the texts the gateway redacts, with no policy. A value read as T
// and as another type too is not excused. Everything else must arrive in
// no form at all (test/support/leak-check.ts).
//
// Values are never nested in those histories (each is planted on its own),
// and on them the naive policy (detect as usual, then drop the allowed
// type) leaks nothing either: a probe on 2026-12-18 found 0 leaks for every
// type with it. So the second block builds the cases where the two differ,
// the ones bugs 80 and 82 were found in: a number inside an email address
// or a UPI ID, and an IPv4 address that is also a valid mobile number. With
// the outer type allowed, the number inside must still be redacted
// (ADR-057), whatever the default policy calls the whole.
//
// A failure reports counts by type and form and the first few history
// numbers, never a value (ADR-009).

import { afterAll, describe, expect, it } from 'vitest';
import { detect } from '../../src/detection/detect.js';
import type { DetectionType } from '../../src/detection/types.js';
import { requestTexts } from '../../src/gateway/redact-request.js';
import { parseChatRequest } from '../../src/gateway/schema.js';
import { redactionPolicy } from '../../src/redaction/policy.js';
import { valueKey } from '../../src/redaction/redact.js';
import { UPI_HANDLES } from '../../src/synthetic/identifiers.js';
import { createRng, type Rng } from '../../src/synthetic/rng.js';
import { aadhaar, cardNumber, email, indianMobile } from '../../src/synthetic/values.js';
import { post, startTestGateway, TEST_MODEL, type TestGateway } from '../support/gateway.js';
import { expandCaptured, leakedForm } from '../support/leak-check.js';
import { echoLastUserMessage } from '../support/mock-provider.js';
import {
  makeHistories,
  PLANTED_TYPES,
  type History,
  type Planted,
} from '../support/no-leak-histories.js';

const histories = makeHistories(20_261_218);

/**
 * For each planted value, the types the default policy reads it as: every
 * detection that overlaps any place the value is written in the texts the
 * gateway redacts. Empty for a value written nowhere in them (the dropped
 * `user` field).
 */
function defaultReadings(history: History): Map<Planted, Set<DetectionType>> {
  const texts = requestTexts(parseChatRequest(history.body));
  const detections = texts.map((text) => detect(text));
  const readings = new Map<Planted, Set<DetectionType>>();
  for (const planted of history.planted) {
    const types = new Set<DetectionType>();
    for (const [i, text] of texts.entries()) {
      for (
        let at = text.indexOf(planted.value);
        at !== -1;
        at = text.indexOf(planted.value, at + 1)
      ) {
        const end = at + planted.value.length;
        for (const d of detections[i]!) if (d.start < end && at < d.end) types.add(d.type);
      }
    }
    readings.set(planted, types);
  }
  return readings;
}

const readings = histories.map(defaultReadings);

/** The default policy reads `planted` as `type` and as nothing else. */
const readOnlyAs = (i: number, planted: Planted, type: DetectionType): boolean => {
  const types = readings[i]!.get(planted)!;
  return types.size > 0 && [...types].every((t) => t === type);
};

let gateway: TestGateway | undefined;
afterAll(async () => {
  await gateway?.close();
});

describe('no-leak with one type allowed (ADR-057)', () => {
  it('the histories plant every type, many times', () => {
    const counts = new Map<string, number>();
    for (const p of histories.flatMap((h) => h.planted)) {
      counts.set(p.type, (counts.get(p.type) ?? 0) + 1);
    }
    expect([...counts.keys()].sort()).toEqual([...PLANTED_TYPES].sort());
    expect(Math.min(...counts.values())).toBeGreaterThan(20);
  });

  it.each(PLANTED_TYPES)(
    '%s allowed: no value of another type is sent, unless the default policy reads it as one',
    async (allowed) => {
      await gateway?.close();
      gateway = await startTestGateway({
        policy: redactionPolicy(new Map([[allowed, 'allow']]), [], valueKey),
      });
      gateway.provider.respondWith(echoLastUserMessage);

      const leaks: Record<string, number> = {};
      const firstLeaks: string[] = [];
      const statuses: number[] = [];
      let allowedSent = 0;
      let others = 0;
      let readAsAllowed = 0;
      for (const [i, history] of histories.entries()) {
        const before = gateway.provider.requests.length;
        const response = await post(gateway, history.body);
        statuses.push(response.statusCode);
        const captured = expandCaptured(
          gateway.provider.requests
            .slice(before)
            .map((r) => r.body)
            .join('\n'),
        );
        for (const planted of history.planted) {
          const form = leakedForm(captured, planted.value);
          if (planted.type === allowed) {
            if (form !== undefined) allowedSent++;
            continue;
          }
          others++;
          if (readOnlyAs(i, planted, allowed)) {
            readAsAllowed++;
            continue;
          }
          if (form === undefined) continue;
          const key = `${planted.type} ${form}`;
          leaks[key] = (leaks[key] ?? 0) + 1;
          if (firstLeaks.length < 5) firstLeaks.push(`history ${i}: ${key}`);
        }
      }

      expect(statuses.filter((s) => s !== 200)).toEqual([]);
      // The policy took effect: values of the allowed type were sent as written.
      expect(allowedSent).toBeGreaterThan(0);
      // Values of other types the default policy reads as the allowed one are
      // fewer than 1 in 20 (the most is 23 of 786, with phone numbers allowed,
      // for this seed on 2026-12-18): the exception cannot hide a broad leak.
      expect(readAsAllowed * 20).toBeLessThan(others);
      if (firstLeaks.length > 0) {
        throw new Error(
          `${allowed} allowed. Leaks by type and form: ${JSON.stringify(leaks)}; first: ${firstLeaks.join(', ')}`,
        );
      }
    },
  );
});

// The nested cases (see the top of the file). Each inner value is a number
// of nine or more digits, so the safety net (ADR-011) can take it even where
// no detector looks.
type Inner = 'AADHAAR' | 'CARD' | 'PHONE' | 'NUMBER';
const INNER_TYPES: readonly Inner[] = ['AADHAAR', 'CARD', 'PHONE', 'NUMBER'];

function innerValue(rng: Rng, type: Inner): string {
  switch (type) {
    case 'AADHAAR':
      return aadhaar(rng);
    case 'CARD':
      return cardNumber(rng);
    case 'PHONE':
      return indianMobile(rng);
    case 'NUMBER':
      return String(rng.int(1, 9)) + rng.digits(rng.int(8, 15));
  }
}

/**
 * A valid Indian mobile number written as an IPv4 address, digit for digit
 * (bug-log 82): its ten digits cut into four parts of at most 255, none
 * with a leading zero. Public, so only ever built in memory (bug-log 77).
 */
function mobileAsIpv4(rng: Rng): string {
  for (;;) {
    const digits = indianMobile(rng);
    const octet = (part: string): boolean =>
      part.length > 0 && Number(part) <= 255 && (part.length === 1 || part[0] !== '0');
    const splits: string[] = [];
    for (let a = 1; a <= 3; a++) {
      for (let b = 1; b <= 3; b++) {
        for (let c = 1; c <= 3; c++) {
          const parts = [
            digits.slice(0, a),
            digits.slice(a, a + b),
            digits.slice(a + b, a + b + c),
            digits.slice(a + b + c),
          ];
          if (parts[3]!.length <= 3 && parts.every(octet)) splits.push(parts.join('.'));
        }
      }
    }
    if (splits.length > 0) return rng.pick(splits);
  }
}

interface NestedSentence {
  readonly text: string;
  /** Values that must not be sent in any form. */
  readonly inner: readonly { readonly type: string; readonly value: string }[];
  /** Text that is sent only if the allowed type really was allowed. */
  readonly shown: string;
}

const NESTED: readonly {
  readonly allowed: DetectionType;
  readonly sentence: (rng: Rng) => NestedSentence;
}[] = [
  {
    // An email address with a number in its local part (bug-log 80).
    allowed: 'EMAIL',
    sentence: (rng) => {
      const type = rng.pick(INNER_TYPES);
      const value = innerValue(rng, type);
      const [local, domain] = email(rng).split('@') as [string, string];
      const address = rng.chance(0.5) ? `${local}.${value}@${domain}` : `${value}@${domain}`;
      return {
        text: `Reach me at ${address} please.`,
        inner: [{ type, value }],
        shown: `@${domain}`,
      };
    },
  },
  {
    // A UPI ID whose local part is, or starts with, a number.
    allowed: 'UPI',
    sentence: (rng) => {
      const type = rng.pick(INNER_TYPES);
      const value = innerValue(rng, type);
      const handle = rng.pick(UPI_HANDLES);
      const id = rng.chance(0.5)
        ? `${value}@${handle}`
        : `${value}.${rng.pick(['asha', 'ravi'])}@${handle}`;
      return { text: `Pay ${id} today.`, inner: [{ type, value }], shown: `@${handle}` };
    },
  },
  {
    // An IPv4 address that is also a valid mobile number (bug-log 82), next to
    // a documentation address that is only an address. From 192.0.2.0/24:
    // 203.0.113.100 and above read as Indian landline numbers (area code 20),
    // so with IP allowed they are redacted as phones, by design (ADR-057).
    allowed: 'IP',
    sentence: (rng) => {
      const value = mobileAsIpv4(rng);
      const shown = `192.0.2.${rng.int(1, 254)}`;
      return {
        text: `Logins from ${value} and from ${shown} were seen.`,
        inner: [{ type: 'PHONE', value }],
        shown,
      };
    },
  },
];

describe('no-leak with one type allowed: a number inside an allowed value (ADR-057)', () => {
  it.each(NESTED)(
    '$allowed allowed: the number inside is still redacted',
    async ({ allowed, sentence }) => {
      await gateway?.close();
      gateway = await startTestGateway({
        policy: redactionPolicy(new Map([[allowed, 'allow']]), [], valueKey),
      });
      gateway.provider.respondWith(echoLastUserMessage);
      const rng = createRng(20_261_219);

      const leaks: Record<string, number> = {};
      const firstLeaks: string[] = [];
      const statuses: number[] = [];
      let shown = 0;
      let shownSent = 0;
      let inner = 0;
      for (let i = 0; i < 60; i++) {
        const sentences = [sentence(rng), sentence(rng), sentence(rng)];
        const before = gateway.provider.requests.length;
        const response = await post(gateway, {
          model: TEST_MODEL,
          messages: [{ role: 'user', content: sentences.map((s) => s.text).join(' ') }],
        });
        statuses.push(response.statusCode);
        const captured = expandCaptured(
          gateway.provider.requests
            .slice(before)
            .map((r) => r.body)
            .join('\n'),
        );
        for (const s of sentences) {
          shown++;
          if (captured.includes(s.shown)) shownSent++;
          for (const value of s.inner) {
            inner++;
            const form = leakedForm(captured, value.value);
            if (form === undefined) continue;
            const key = `${value.type} ${form}`;
            leaks[key] = (leaks[key] ?? 0) + 1;
            if (firstLeaks.length < 5) firstLeaks.push(`message ${i}: ${key}`);
          }
        }
      }

      expect(statuses.filter((s) => s !== 200)).toEqual([]);
      expect(inner).toBe(180);
      // The policy took effect: the allowed part of every sentence was sent.
      expect(shownSent).toBe(shown);
      if (firstLeaks.length > 0) {
        throw new Error(
          `${allowed} allowed. Leaks by type and form: ${JSON.stringify(leaks)}; first: ${firstLeaks.join(', ')}`,
        );
      }
    },
  );
});
