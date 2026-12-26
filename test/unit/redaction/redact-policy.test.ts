// redactMessage() with a policy (ADR-057): allowed values left as written,
// matched by value key; a blocked type throws before anything is assigned;
// allowed values are checked before a block. And readsAs(), which says
// whether an allowed value could ever match (the start-up warning, ADR-057
// amendment). Comparisons are of booleans, types and counts wherever the
// text holds a value built at run time.

import { describe, expect, it } from 'vitest';
import { detect } from '../../../src/detection/detect.js';
import type { DetectionType } from '../../../src/detection/types.js';
import { verhoeffCheckDigit } from '../../../src/detection/verhoeff.js';
import { PlaceholderMapping } from '../../../src/redaction/mapping.js';
import {
  DEFAULT_POLICY,
  PolicyBlockedError,
  redactionPolicy,
  type PolicyAction,
} from '../../../src/redaction/policy.js';
import { readsAs, redactMessage, valueKey } from '../../../src/redaction/redact.js';
import { restore } from '../../../src/redaction/restore.js';
import { passportNumber, voterId } from '../../../src/synthetic/identifiers.js';
import { createRng } from '../../../src/synthetic/rng.js';

const AADHAAR = ((payload: string) => payload + verhoeffCheckDigit(payload))('23456789012');
const UPI_HANDLE = ['y', 'bl'].join(''); // put together at run time (repo-hygiene)

const policyOf = (
  actions: Partial<Record<DetectionType, PolicyAction>>,
  values: readonly (readonly [DetectionType, string])[] = [],
) =>
  redactionPolicy(
    new Map(Object.entries(actions) as [DetectionType, PolicyAction][]),
    values,
    valueKey,
  );

const redact = (text: string, policy = DEFAULT_POLICY) => {
  const mapping = new PlaceholderMapping();
  return { out: redactMessage(text, mapping, undefined, policy), size: mapping.size };
};

const blockedTypes = (text: string, policy: ReturnType<typeof policyOf>) => {
  const mapping = new PlaceholderMapping();
  try {
    redactMessage(text, mapping, undefined, policy);
    return { types: undefined, size: mapping.size };
  } catch (error) {
    if (!(error instanceof PolicyBlockedError)) throw error;
    return { types: error.types, size: mapping.size };
  }
};

// bug-log 90: the key was the digits alone.
describe('two long numbers with the same digits', () => {
  it.each([
    ['letters', 'AB123456789', 'CD123456789'],
    ['case', 'ab123456789', 'AB123456789'],
    ['letters after', '123456789A', '123456789B'],
    ['the place of a dot', 'X1234567.891', 'X123456.7891'],
    ['brackets', 'X1234(567)891', 'X1234567891'],
  ])('that differ in %s are two values', (_name, first, second) => {
    const text = `refs ${first} and ${second}`;
    const mapping = new PlaceholderMapping();
    const sent = redactMessage(text, mapping);
    expect(sent).toBe('refs [NUMBER_1] and [NUMBER_2]');
    expect(restore(sent, mapping)).toBe(text);
    const policy = policyOf({}, [['NUMBER', first]]);
    expect(redact(text, policy).out).toBe(`refs ${first} and [NUMBER_1]`);
  });

  it('that differ only in hyphens or dashes are one', () => {
    expect(redact('ref AB1234567891, AB1234-567-891, AB1234\u2013567891').out).toBe(
      'ref [NUMBER_1], [NUMBER_1], [NUMBER_1]',
    );
  });
});

describe('redactMessage() with the default policy', () => {
  it('gives exactly what it gave with no policy', () => {
    const text = `Card 4111 1111 1111 1111, mail support@example.com, Aadhaar ${AADHAAR}`;
    const mapping = new PlaceholderMapping();
    const before = redactMessage(text, mapping);
    expect(redact(text).out).toBe(before);
    expect(before.includes(AADHAAR)).toBe(false);
  });
});

describe('allowed types and values (ADR-057)', () => {
  it('an allowed type is sent as written; the others are still redacted', () => {
    const { out } = redact(
      'Login from 203.0.113.5 by support@example.com',
      policyOf({ IP: 'allow' }),
    );
    expect(out).toBe('Login from 203.0.113.5 by [EMAIL_1]');
  });

  it('an allowed value is left as written however it is written; another value of the type is not', () => {
    const policy = policyOf({}, [['PHONE', '+918012345678']]);
    expect(redact('Call +91 80 1234 5678 or 080-1234 5678 now', policy)).toEqual({
      out: 'Call +91 80 1234 5678 or 080-1234 5678 now',
      size: 0,
    });
    expect(redact('Call +91 80 1234 5678 or +91 22 2345 6789 now', policy).out).toBe(
      'Call +91 80 1234 5678 or [PHONE_1] now',
    );
  });

  it('matches emails without regard to case, by the value key', () => {
    const policy = policyOf({}, [['EMAIL', 'Support@Example.com']]);
    expect(redact('Write to SUPPORT@example.COM', policy).out).toBe('Write to SUPPORT@example.COM');
  });

  it('a longer value that only contains the allowed one is redacted', () => {
    const policy = policyOf({}, [['EMAIL', 'support@example.com']]);
    expect(redact('Write to support@example.com.test or xsupport@example.com', policy).out).toBe(
      'Write to [EMAIL_1] or [EMAIL_2]',
    );
  });

  it('the value detected as another type does not match (a phone inside a UPI ID)', () => {
    const policy = policyOf({}, [['PHONE', '9876543210']]);
    expect(redact(`Pay 9876543210@${UPI_HANDLE} now`, policy).out).toBe('Pay [UPI_1] now');
  });
});

describe('blocked types (ADR-057)', () => {
  it('throws with the types found, before anything is assigned', () => {
    expect(
      blockedTypes(
        `Card 4111 1111 1111 1111, Aadhaar ${AADHAAR}, mail support@example.com`,
        policyOf({ AADHAAR: 'block', CARD: 'block', IP: 'block' }),
      ),
    ).toEqual({ types: ['AADHAAR', 'CARD'], size: 0 });
  });

  it('no blocked type present: redacted as usual', () => {
    expect(blockedTypes('mail support@example.com', policyOf({ AADHAAR: 'block' }))).toEqual({
      types: undefined,
      size: 1,
    });
  });

  it('an allowed value is checked first: EMAIL blocked with one address allowed refuses only the others', () => {
    const policy = policyOf({ EMAIL: 'block' }, [['EMAIL', 'support@example.com']]);
    expect([
      blockedTypes('Write to support@example.com', policy),
      blockedTypes('Write to support@example.com or asha@example.com', policy),
    ]).toEqual([
      { types: undefined, size: 0 },
      { types: ['EMAIL'], size: 0 },
    ]);
  });

  it('a typed placeholder is a literal, never a blocked value', () => {
    expect(blockedTypes('as [AADHAAR_1] said', policyOf({ AADHAAR: 'block' }))).toEqual({
      types: undefined,
      size: 1,
    });
  });

  it('the safety net counts: NUMBER blocked refuses a long number nothing else claimed', () => {
    expect(blockedTypes('Order 123456789012345 shipped.', policyOf({ NUMBER: 'block' }))).toEqual({
      types: ['NUMBER'],
      size: 0,
    });
  });
});

describe('readsAs: could an allowed value ever match? (ADR-057 amendment)', () => {
  const rng = createRng(20_261_218);

  it('a value written as its type reads as it, keyword-only types after their keyword', () => {
    const values: [DetectionType, string][] = [
      ['AADHAAR', AADHAAR],
      ['CARD', '4111 1111 1111 1111'],
      ['EMAIL', 'support@example.com'],
      ['PHONE', '+91 80 1234 5678'],
      ['IP', '192.0.2.10'],
      ['NUMBER', '123456789012345'],
      ['SECRET', 'Tr0ub4dor&3x'],
      ['PASSPORT', passportNumber(rng)],
      ['VOTER', voterId(rng)],
      ['DOB', '7 March 1991'],
    ];
    expect(values.filter(([type, value]) => !readsAs(type, value)).map(([type]) => type)).toEqual(
      [],
    );
  });

  it('needs the keyword for a keyword-only type: alone, a passport number is not one', () => {
    const value = passportNumber(rng);
    expect([detect(value).some((d) => d.type === 'PASSPORT'), readsAs('PASSPORT', value)]).toEqual([
      false,
      true,
    ]);
  });

  it('a value that is not its type, or is another type, never matches', () => {
    expect([
      readsAs('PHONE', '12345'),
      readsAs('EMAIL', 'support.example.com'),
      readsAs('NUMBER', '1234'),
      readsAs('CARD', '4111 1111'),
      readsAs('PHONE', AADHAAR),
      readsAs('EMAIL', `asha@${UPI_HANDLE}`),
    ]).toEqual([false, false, false, false, false, false]);
  });

  it('a detection that covers only part of the value does not count', () => {
    expect(readsAs('EMAIL', 'support@example.com and more')).toBe(false);
  });

  it('PERSON is never probed: names need the name model', () => {
    expect(readsAs('PERSON', 'anything at all')).toBe(true);
  });
});
