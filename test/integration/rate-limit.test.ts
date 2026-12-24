// The optional limit per client address on the real server (ADR-066): past
// the limit a 429 with Retry-After, before the token check and before the
// provider; another address is still served, /health is never limited, and
// with no limit set nothing changes.

import { afterEach, describe, expect, it } from 'vitest';
import { chatBody, post, startTestGateway, type TestGateway } from '../support/gateway.js';
import { okCompletion } from '../support/mock-provider.js';

const TOKEN = 'gateway-token-0123456789abcdefghij';

let gateway: TestGateway;
afterEach(async () => {
  await gateway?.close();
});

const fromAddress = (address: string, headers: Record<string, string> = {}) =>
  gateway.app.inject({
    method: 'POST',
    url: '/v1/chat/completions',
    remoteAddress: address,
    headers: { 'content-type': 'application/json', ...headers },
    payload: JSON.stringify(chatBody('hello')),
  });

describe('with a rate limit set', () => {
  it('serves the limit, then a 429 with Retry-After, and the provider is not called', async () => {
    gateway = await startTestGateway({ rateLimitPerMinute: 2 });
    gateway.provider.respondWith(okCompletion('hi'));
    const statuses = [];
    for (let i = 0; i < 3; i++) statuses.push(await fromAddress('203.0.113.7'));
    expect(statuses.map((r) => r.statusCode)).toEqual([200, 200, 429]);
    const refused = statuses[2]!;
    expect(Number(refused.headers['retry-after'])).toBeGreaterThan(0);
    expect(refused.json().error.code).toBe('rate_limit_exceeded');
    expect(gateway.provider.requests).toHaveLength(2);
  });

  it('serves another address while one is limited', async () => {
    gateway = await startTestGateway({ rateLimitPerMinute: 1 });
    gateway.provider.respondWith(okCompletion('hi'));
    await fromAddress('203.0.113.7');
    expect([
      (await fromAddress('203.0.113.7')).statusCode,
      (await fromAddress('198.51.100.4')).statusCode,
    ]).toEqual([429, 200]);
  });

  it('counts requests with a wrong token too: the limit comes first', async () => {
    gateway = await startTestGateway({ rateLimitPerMinute: 1, gatewayToken: TOKEN });
    const wrong = { authorization: 'Bearer gateway-token-9876543210zyxwvutsrq' };
    expect([
      (await fromAddress('203.0.113.7', wrong)).statusCode,
      (await fromAddress('203.0.113.7', wrong)).statusCode,
    ]).toEqual([401, 429]);
  });

  it('never limits /health', async () => {
    gateway = await startTestGateway({ rateLimitPerMinute: 1 });
    gateway.provider.respondWith(okCompletion('hi'));
    await fromAddress('127.0.0.1');
    const health = await gateway.app.inject({ method: 'GET', url: '/health' });
    expect(health.statusCode).toBe(200);
  });
});

describe('with no rate limit set', () => {
  it('serves every request, as before', async () => {
    gateway = await startTestGateway();
    gateway.provider.respondWith(okCompletion('hi'));
    const statuses = [];
    for (let i = 0; i < 5; i++) statuses.push((await post(gateway, chatBody('hello'))).statusCode);
    expect(statuses).toEqual([200, 200, 200, 200, 200]);
  });
});
