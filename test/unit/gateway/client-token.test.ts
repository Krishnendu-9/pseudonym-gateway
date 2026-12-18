// The client token's header rule and its 401 (ADR-052). The server-level
// behaviour (checked before the body is read, /health open, never logged)
// is in test/integration/client-token.test.ts.

import { describe, expect, it } from 'vitest';
import { bearerCheck, invalidToken } from '../../../src/gateway/client-token.js';

const TOKEN = 'gateway-token-0123456789abcdefghij';
const check = bearerCheck(TOKEN);

describe('bearerCheck', () => {
  it.each([
    ['the exact header', `Bearer ${TOKEN}`],
    ['the scheme in lower case', `bearer ${TOKEN}`],
    ['the scheme in capitals', `BEARER ${TOKEN}`],
    ['several spaces after the scheme', `Bearer   ${TOKEN}`],
    ['spaces after the token', `Bearer ${TOKEN}  `],
  ])('accepts %s', (_name, header) => {
    expect(check(header)).toBe(true);
  });

  it.each([
    ['no header', undefined],
    ['an empty header', ''],
    ['the scheme alone', 'Bearer'],
    ['the scheme and a space', 'Bearer '],
    ['the token with no scheme', TOKEN],
    ['another scheme', `Basic ${TOKEN}`],
    ['no space after the scheme', `Bearer${TOKEN}`],
    ['a leading space', ` Bearer ${TOKEN}`],
    ['the token minus its last character', `Bearer ${TOKEN.slice(0, -1)}`],
    ['the token plus a character', `Bearer ${TOKEN}x`],
    ['the token in another case', `Bearer ${TOKEN.toUpperCase()}`],
    ['the token, a space and more', `Bearer ${TOKEN} ${TOKEN}`],
    ['a tab instead of a space', `Bearer\t${TOKEN}`],
  ])('refuses %s', (_name, header) => {
    expect(check(header)).toBe(false);
  });

  it('each check holds only its own token', () => {
    const other = bearerCheck('another-token-0123456789abcdefghij');
    expect([other(`Bearer ${TOKEN}`), check(`Bearer ${TOKEN}`)]).toEqual([false, true]);
  });
});

describe('invalidToken', () => {
  it("is a 401 in OpenAI's shape, with OpenAI's code for a wrong key and fixed text", () => {
    const error = invalidToken();
    expect([error.statusCode, error.headers, error.body()]).toEqual([
      401,
      { 'www-authenticate': 'Bearer' },
      {
        error: {
          message: 'missing or invalid gateway token',
          type: 'invalid_request_error',
          param: null,
          code: 'invalid_api_key',
        },
      },
    ]);
  });
});
