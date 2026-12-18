// Parsing PSEUDONYM_POLICY and PSEUDONYM_ALLOW_VALUES (ADR-057), building
// the policy, and the error a blocked message raises. Strict on purpose: a
// typo must refuse to start, never redact or send something else.

import { describe, expect, it } from 'vitest';
import type { DetectionType } from '../../../src/detection/types.js';
import {
  parseAllowValues,
  parsePolicy,
  PolicyBlockedError,
  redactionPolicy,
  unmatchedAllowValues,
  type PolicyAction,
} from '../../../src/redaction/policy.js';
import { valueKey } from '../../../src/redaction/redact.js';

describe('unmatchedAllowValues (ADR-057 amendment)', () => {
  // A stand-in for readsAs: only values starting "ok" match.
  const reads = (_type: DetectionType, value: string): boolean => value.startsWith('ok');

  it('the type of each value that would never match, in order, one entry per value', () => {
    expect(
      unmatchedAllowValues(
        [
          ['EMAIL', 'ok-1'],
          ['PHONE', 'bad-1'],
          ['EMAIL', 'bad-2'],
          ['PHONE', 'bad-3'],
          ['IP', 'ok-2'],
        ],
        reads,
      ),
    ).toEqual(['PHONE', 'EMAIL', 'PHONE']);
  });

  it('none, or all matching: an empty list', () => {
    expect([unmatchedAllowValues([], reads), unmatchedAllowValues([['IP', 'ok']], reads)]).toEqual([
      [],
      [],
    ]);
  });

  it('asks about each value with its own type', () => {
    const asked: string[] = [];
    unmatchedAllowValues(
      [
        ['EMAIL', 'a'],
        ['UPI', 'b'],
      ],
      (type, value) => (asked.push(`${type} ${value}`), true),
    );
    expect(asked).toEqual(['EMAIL a', 'UPI b']);
  });
});

describe('parsePolicy', () => {
  it('reads TYPE:action entries, spaces around each ignored', () => {
    expect(parsePolicy('AADHAAR:block, CARD:block ,IP:allow,EMAIL:redact')).toEqual(
      new Map([
        ['AADHAAR', 'block'],
        ['CARD', 'block'],
        ['IP', 'allow'],
        ['EMAIL', 'redact'],
      ]),
    );
  });

  it.each(['', '   '])('%j has no entries (a compose file passes unset as empty)', (spec) => {
    expect(parsePolicy(spec)).toEqual(new Map());
  });

  it.each([
    ['an unknown type', 'AADHAR:block'],
    ['a type in lower case', 'aadhaar:block'],
    ['LITERAL, which is not a detected type', 'LITERAL:allow'],
    ['an unknown action', 'AADHAAR:refuse'],
    ['an action in capitals', 'AADHAAR:BLOCK'],
    ['a type listed twice', 'IP:allow,IP:block'],
    ['a type listed twice with the same action', 'IP:allow,IP:allow'],
    ['no colon', 'AADHAAR'],
    ['no type', ':block'],
    ['no action', 'AADHAAR:'],
    ['an empty entry (a trailing comma)', 'AADHAAR:block,'],
    ['an empty entry in the middle', 'AADHAAR:block,,IP:allow'],
    ['a second colon', 'AADHAAR:block:allow'],
  ])('refuses %s', (_name, spec) => {
    expect(parsePolicy(spec)).toBeUndefined();
  });
});

describe('parseAllowValues', () => {
  it('reads TYPE:value entries, a type more than once, splitting at the first colon only', () => {
    expect(
      parseAllowValues('EMAIL:support@example.com, EMAIL:help@example.com,IP:2001:db8::1'),
    ).toEqual([
      ['EMAIL', 'support@example.com'],
      ['EMAIL', 'help@example.com'],
      ['IP', '2001:db8::1'],
    ]);
  });

  it('an empty variable has no values', () => {
    expect(parseAllowValues('')).toEqual([]);
  });

  it.each([
    ['an unknown type', 'MAIL:support@example.com'],
    ['no value', 'EMAIL:'],
    ['no type', ':support@example.com'],
    ['no colon', 'support@example.com'],
    ['an empty entry', 'EMAIL:support@example.com,'],
  ])('refuses %s', (_name, spec) => {
    expect(parseAllowValues(spec)).toBeUndefined();
  });
});

describe('redactionPolicy', () => {
  it('splits the actions into blocked and allowed types; redact adds nothing', () => {
    const policy = redactionPolicy(
      new Map<DetectionType, PolicyAction>([
        ['AADHAAR', 'block'],
        ['CARD', 'block'],
        ['IP', 'allow'],
        ['EMAIL', 'redact'],
      ]),
      [],
      valueKey,
    );
    expect([[...policy.block], [...policy.allow], policy.allowValues.size]).toEqual([
      ['AADHAAR', 'CARD'],
      ['IP'],
      0,
    ]);
  });

  it("keys each allowed value by its type's value key, so one written two ways is one key", () => {
    const policy = redactionPolicy(
      new Map(),
      [
        ['PHONE', '+91 80 1234 5678'],
        ['PHONE', '080-1234 5678'],
        ['EMAIL', 'Support@Example.com'],
      ],
      valueKey,
    );
    expect([
      policy.allowValues.get('PHONE')?.size,
      policy.allowValues.get('PHONE')?.has(valueKey('PHONE', '08012345678')),
      policy.allowValues.get('EMAIL')?.has('support@example.com'),
    ]).toEqual([1, true, true]);
  });
});

describe('PolicyBlockedError', () => {
  it('carries each type once, in DETECTION_TYPES order, and a fixed message', () => {
    const error = new PolicyBlockedError(['EMAIL', 'AADHAAR', 'EMAIL', 'IP']);
    expect([error.types, error.message, error.name]).toEqual([
      ['IP', 'AADHAAR', 'EMAIL'],
      'the request contains a type the policy blocks',
      'PolicyBlockedError',
    ]);
  });
});
