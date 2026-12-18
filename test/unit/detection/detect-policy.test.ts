// detect() with types the policy allows (ADR-057). An allowed type is not
// reported, but it never costs another type its detection, and the safety
// net still reaches into an allowed value that has letters in it
// (bug-log 80). Diagnostics compare types and offsets, never text: some
// inputs hold a Verhoeff-valid number built at run time (rule 4).

import { describe, expect, it } from 'vitest';
import { detect } from '../../../src/detection/detect.js';
import type { DetectionType } from '../../../src/detection/types.js';
import { verhoeffCheckDigit } from '../../../src/detection/verhoeff.js';

const AADHAAR = ((payload: string) => payload + verhoeffCheckDigit(payload))('23456789012');
// Put together at run time: a UPI ID at a known handle is never written
// into a file (repo-hygiene).
const UPI_HANDLE = ['ok', 'axis'].join('');
const IPV4 = '198.51.100.200'; // a documentation address, 11 digits
// An IPv4 address that is also a valid Indian mobile number, digit for
// digit. Public, so put together at run time (repo-hygiene, bug-log 77).
const IP_AND_MOBILE = ['98', '98', '123', '123'].join('.');

const found = (text: string, allow?: readonly DetectionType[]) =>
  detect(text, undefined, allow && new Set(allow)).map((d) => [d.type, d.start, d.end]);

describe('detect() with allowed types (ADR-057)', () => {
  it('nothing allowed: the same detections as before the policy existed', () => {
    const text = `Login from ${IPV4} by support@example.com`;
    expect(found(text, [])).toEqual(found(text));
    expect(found(text).map(([type]) => type)).toEqual(['IP', 'EMAIL']);
  });

  it('an allowed type is not reported; the others still are', () => {
    const text = `Login from ${IPV4} by support@example.com`;
    expect(found(text, ['IP']).map(([type]) => type)).toEqual(['EMAIL']);
    expect(found(text, ['EMAIL']).map(([type]) => type)).toEqual(['IP']);
    expect(found(text, ['IP', 'EMAIL'])).toEqual([]);
  });

  // Each of these, unspaced, is a number the safety net would take on its own.
  it('an allowed value of digits alone is kept from the safety net (an 11-digit IPv4 address, a card, an Aadhaar)', () => {
    expect([
      found(`Login from ${IPV4} failed.`, ['IP']),
      found('Card 4111111111111111 please', ['CARD']),
      found(`Aadhaar ${AADHAAR} on file`, ['AADHAAR']),
    ]).toEqual([[], [], []]);
  });

  it("a long number inside an allowed email or UPI ID is still the safety net's (bug-log 80)", () => {
    const email = `Write to a.${AADHAAR}@example.com today`;
    const upi = `Pay 9876543210@${UPI_HANDLE} now`;
    // Without the policy, the whole address is one detection.
    expect([found(email), found(upi)]).toEqual([[['EMAIL', 9, 35]], [['UPI', 4, 21]]]);
    // Allowed: exactly the digits are taken, as NUMBER; the rest is sent.
    expect([found(email, ['EMAIL']), found(upi, ['UPI'])]).toEqual([
      [['NUMBER', 11, 23]],
      [['NUMBER', 4, 14]],
    ]);
  });

  it('an allowed IP address never drops a phone reading with exactly its span (unlike ADR-026 keep; bug-log 82)', () => {
    const text = `Server ${IP_AND_MOBILE} is down`;
    // Without the policy the address wins (ADR-026: IP first). Allowed, it
    // is still redacted, as the phone number it also is.
    expect([found(text), found(text, ['IP'])]).toEqual([[['IP', 7, 20]], [['PHONE', 7, 20]]]);
  });

  it('allowing emails does not send UPI IDs (a UPI ID has no domain, so it is never an email)', () => {
    const text = `Pay asha.rao@${UPI_HANDLE} now`;
    expect([found(text), found(text, ['EMAIL']), found(text, ['UPI'])]).toEqual([
      [['UPI', 4, 19]],
      [['UPI', 4, 19]],
      [],
    ]);
  });

  it('another type over an allowed value still wins: allowing Aadhaar does not send a card', () => {
    expect(found('Card 4111 1111 1111 1111 please', ['AADHAAR'])).toEqual([['CARD', 5, 24]]);
  });

  it('NUMBER allowed turns the safety net off', () => {
    const text = 'Order 123456789012345 shipped.';
    expect([found(text), found(text, ['NUMBER'])]).toEqual([[['NUMBER', 6, 21]], []]);
  });

  it("a candidate the type would not have accepted is not allowed: it stays the safety net's", () => {
    // Twelve digits that fail the Verhoeff check, with no keyword: not an
    // Aadhaar detection, so allowing AADHAAR does not touch it. With the
    // keyword it is one, and then it is allowed.
    const bare = 'ref 234567890123 ok';
    const keyword = 'Aadhaar 234567890123 ok';
    expect([found(bare), found(bare, ['AADHAAR']), found(keyword, ['AADHAAR'])]).toEqual([
      [['NUMBER', 4, 16]],
      [['NUMBER', 4, 16]],
      [],
    ]);
  });
});
