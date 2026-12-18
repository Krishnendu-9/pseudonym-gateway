// The optional client token (ADR-052): with PSEUDONYM_GATEWAY_TOKEN set,
// every chat request must carry `Authorization: Bearer <token>`.
//
// The comparison hashes both sides first: crypto.timingSafeEqual needs
// inputs of equal length, and comparing fixed-length digests keeps both the
// token's content and its length out of the time a check takes. Nothing
// here ever puts the header or the token into a message.

import { createHash, timingSafeEqual } from 'node:crypto';
import { GatewayError } from './errors.js';

// What a token may be is checked at start-up (GATEWAY_TOKEN_PATTERN, env.ts).

const sha256 = (text: string): Buffer => createHash('sha256').update(text, 'utf8').digest();

// The scheme in any case (RFC 7235), one or more spaces, then the token,
// and nothing after it but spaces. No nested quantifiers: linear.
const BEARER = /^bearer +([^ ]+) *$/i;

/**
 * Returns a check for `token`: true only for an `Authorization` value that is
 * `Bearer <token>`. Absent, empty, another scheme or another token: false.
 */
export function bearerCheck(token: string): (authorization: string | undefined) => boolean {
  const expected = sha256(token);
  return (authorization) => {
    const sent = authorization === undefined ? undefined : BEARER.exec(authorization)?.[1];
    // Hashed and compared even when nothing usable was sent, so that a
    // missing token takes as long as a wrong one.
    const same = timingSafeEqual(sha256(sent ?? ''), expected);
    return sent !== undefined && same;
  };
}

/** The 401 every refused request gets: fixed text, OpenAI's code for a wrong key. */
export const invalidToken = (): GatewayError =>
  new GatewayError(401, 'invalid_api_key', 'missing or invalid gateway token', {
    'www-authenticate': 'Bearer',
  });
