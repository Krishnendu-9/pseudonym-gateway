// JSON escapes in a message (ADR-068, bug-log 89): a value written with
// them, or right after one, is found and replaced like the same value
// written plainly. Generated values stay in memory, and a failure names the
// type and the form, never the text (ADR-009).

import fc from 'fast-check';
import { describe, expect, it } from 'vitest';
import { detect } from '../../../src/detection/detect.js';
import { decodeEscapes } from '../../../src/detection/escapes.js';
import { PlaceholderMapping } from '../../../src/redaction/mapping.js';
import { redactMessage, valueKey } from '../../../src/redaction/redact.js';
import { restore } from '../../../src/redaction/restore.js';
import {
  dateOfBirth,
  ifsc,
  ipAddress,
  passportNumber,
  upiId,
  voterId,
} from '../../../src/synthetic/identifiers.js';
import { createRng, type Rng } from '../../../src/synthetic/rng.js';
import {
  aadhaar,
  cardNumber,
  email,
  groupDigits,
  indianMobile,
  pan,
} from '../../../src/synthetic/values.js';
import { assertPropertyQuietly, seedArb } from '../../support/quiet-property.js';

const hex = (unit: string): string => unit.charCodeAt(0).toString(16).padStart(4, '0');
const escapeAll = (s: string): string =>
  s
    .split('')
    .map((unit) => `\\u${hex(unit)}`)
    .join('');
const escapeMarks = (s: string): string => s.replace(/[^A-Za-z0-9]/g, escapeAll);

const VALUES: readonly (readonly [string, string, (rng: Rng) => string])[] = [
  ['EMAIL', 'mail:', email],
  ['PHONE', 'phone:', indianMobile],
  ['AADHAAR', 'aadhaar:', (rng) => groupDigits(aadhaar(rng), [4, 4, 4], ' ')],
  ['CARD', 'card:', cardNumber],
  ['PAN', 'PAN:', pan],
  ['IFSC', 'IFSC:', ifsc],
  ['UPI', 'UPI:', upiId],
  ['VOTER', 'voter id:', voterId],
  ['PASSPORT', 'passport:', passportNumber],
  ['DOB', 'born:', dateOfBirth],
  ['IP', 'from:', ipAddress],
];

// The value as it stands in the message.
const FORMS: readonly (readonly [string, (value: string) => readonly [string, string]])[] = [
  ['after a line break', (v) => ['\\n', v]],
  ['after a tab', (v) => ['\\t', v]],
  ['after a line break in JSON inside JSON', (v) => ['\\\\n', v]],
  ['with its marks escaped', (v) => [' ', escapeMarks(v)]],
  ['with every character escaped', (v) => [' ', escapeAll(v)]],
  ['escaped, in JSON inside JSON', (v) => [' ', escapeAll(v).replaceAll('\\', '\\\\')]],
];

describe('a value written with JSON escapes', () => {
  for (const [type, keyword, make] of VALUES) {
    it.each(FORMS)(`${type} is redacted whole %s`, (_name, form) => {
      const rng = createRng(89);
      let missed = 0;
      for (let i = 0; i < 25; i++) {
        const [before, value] = form(make(rng));
        const text = `{"note":"${keyword}${before}${value}"}`;
        const start = text.length - 2 - value.length;
        const end = start + value.length;
        const found = detect(text);
        for (let at = start; at < end; at++) {
          if (found.some((d) => d.start <= at && at < d.end)) continue;
          missed++;
          break;
        }
      }
      expect(missed).toBe(0);
    });
  }

  it('is redacted when json.dumps wrote its Devanagari digits as escapes', () => {
    const digits = [...'9876543210'].map((d) => String.fromCharCode(0x966 + Number(d))).join('');
    const mapping = new PlaceholderMapping();
    expect(redactMessage(`{"phone":"${escapeAll(digits)}"}`, mapping)).toBe(
      '{"phone":"[PHONE_1]"}',
    );
  });

  it('keeps the line break outside a number, and holds only the number', () => {
    const mapping = new PlaceholderMapping();
    expect(redactMessage('Call\\n9876543210\\nor\\t9876543211', mapping)).toBe(
      'Call\\n[PHONE_1]\\nor\\t[PHONE_2]',
    );
    expect(mapping.lookup('PHONE', 1)?.value).toBe('9876543210');
  });

  it('shares a placeholder with the same value written plainly', () => {
    const mapping = new PlaceholderMapping();
    expect(redactMessage('user@example.com is user\\u0040example.com', mapping)).toBe(
      '[EMAIL_1] is [EMAIL_1]',
    );
  });

  it('does not change what a secret is compared by', () => {
    expect(valueKey('SECRET', 'a\\u0062c')).toBe('a\\u0062c');
    expect(valueKey('NUMBER', '98765\\u002d43210')).toBe('9876543210');
  });
});

describe('text that only looks escaped', () => {
  it.each([
    ['a Windows path', 'C:\\new\\table\\report.txt'],
    ['a share', '\\\\server\\backup\\notes'],
    ['a regular expression', '^\\d+\\s\\w+$'],
    ['a broken escape', 'price \\u20 and \\u'],
  ])('%s goes out as written', (_name, text) => {
    expect(redactMessage(text, new PlaceholderMapping())).toBe(text);
  });

  it('still redacts a value that starts with the letter after the backslash', () => {
    const mapping = new PlaceholderMapping();
    redactMessage('C:\\nuser@example.com', mapping);
    expect(mapping.lookup('EMAIL', 1)?.value).toBe('nuser@example.com');
  });

  it('keeps that letter redacted when the rest of the value is longer decoded', () => {
    const text = 'C:\\nuser@example.com\\u002ein';
    const found = detect(text);
    const covered = (at: number): boolean => found.some((d) => d.start <= at && at < d.end);
    expect(covered(text.indexOf('nuser'))).toBe(true);
    expect(covered(text.length - 1)).toBe(true);
  });

  it('keeps a country code redacted after a broken escape', () => {
    // Read as an escape and ten digits: the "91" belongs to the number.
    const found = detect('\\u00919876543210');
    expect(found.some((d) => d.start <= 4 && d.end >= 6)).toBe(true);
    expect(found.some((d) => d.type === 'PHONE' && d.start === 6)).toBe(true);
  });

  it('still redacts digits that also read as part of an escape', () => {
    const covered = detect('from \\u0020.30.40.50');
    expect(covered.some((d) => d.start <= 8 && d.end > 10)).toBe(true);
  });
});

describe('decodeEscapes', () => {
  it('reads hex digits in either case', () => {
    expect(decodeEscapes('a\\uFF20b\\uff20c')?.text).toBe('a\uFF20b\uFF20c');
  });

  it('is undefined when there is no escape', () => {
    expect(decodeEscapes('plain text')).toBeUndefined();
    expect(decodeEscapes('C:\\Users\\Data \\u12')).toBeUndefined();
  });

  it('decodes what JSON.parse does, and maps every character back to where it was', () => {
    const unit = fc.oneof(
      fc.string({ unit: 'binary', minLength: 1, maxLength: 1 }),
      fc.constantFrom('"', '/', '\b', '\f', '\n', '\r', '\t', 'n', 'u', '0'),
    );
    assertPropertyQuietly(
      fc.property(fc.array(fc.tuple(unit, fc.boolean()), { maxLength: 30 }), (units) => {
        // A backslash run is read as one backslash, so none is planted here.
        const chars = units.filter(([c]) => c !== '\\');
        const written = chars.map(([c, all]) =>
          all ? escapeAll(c) : JSON.stringify(c).slice(1, -1),
        );
        const original = written.join('');
        const decoded = decodeEscapes(original);
        if (decoded === undefined) return !original.includes('\\');
        if (decoded.text !== (JSON.parse(`"${original}"`) as string)) return false;
        let at = 0;
        let from = 0;
        return chars.every(([c], i) => {
          const span = decoded.toOriginal({ start: at, end: at + c.length });
          const right = span.start === from && span.end === from + written[i]!.length;
          at += c.length;
          from += written[i]!.length;
          return right;
        });
      }),
    );
  });
});

describe('the round trip', () => {
  it('restores a message with escapes exactly', () => {
    const between = ['\\n', '\\t', '\\\\n', ' ', '\\u0020', '\\', '\\"', ', '];
    assertPropertyQuietly(
      fc.property(seedArb, (seed) => {
        const rng = createRng(seed);
        let text = '';
        for (let i = 0; i < 5; i++) {
          const [, keyword, make] = rng.pick(VALUES);
          const value = make(rng);
          text += keyword + rng.pick(between);
          text += rng.pick([value, escapeMarks(value), escapeAll(value)]) + rng.pick(between);
        }
        const mapping = new PlaceholderMapping();
        const sent = redactMessage(text, mapping);
        return restore(sent, mapping, { restoreInUnsafeRegions: true }) === text;
      }),
    );
  });
});
