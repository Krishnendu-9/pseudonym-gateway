// The optional client token on the real server (ADR-052): with it set,
// a chat request without `Authorization: Bearer <token>` gets a 401 before
// its body is read, the provider is never called, /health stays open, and
// the token appears in no log line and at no provider. With it unset,
// nothing changes.

import { afterEach, describe, expect, it } from 'vitest';
import {
  chatBody,
  post,
  readStreamed,
  startTestGateway,
  type TestGateway,
} from '../support/gateway.js';
import { okCompletion, ollamaStreamEvents, streamed } from '../support/mock-provider.js';

const TOKEN = 'gateway-token-0123456789abcdefghij';
const WRONG = 'gateway-token-9876543210zyxwvutsrq';
const CARD = '4111 1111 1111 1111';

let gateway: TestGateway;
afterEach(async () => {
  await gateway?.close();
});

const REFUSED = {
  error: {
    message: 'missing or invalid gateway token',
    type: 'invalid_request_error',
    param: null,
    code: 'invalid_api_key',
  },
};

describe('with a gateway token set', () => {
  it('serves a request that carries it, redacted and restored as usual', async () => {
    gateway = await startTestGateway({ gatewayToken: TOKEN });
    gateway.provider.respondWith(okCompletion('Refunded to [CARD_1].'));
    const response = await post(gateway, chatBody(`Refund card ${CARD}`), {
      authorization: `Bearer ${TOKEN}`,
    });
    expect(response.statusCode).toBe(200);
    expect(response.json().choices[0].message.content).toBe(`Refunded to ${CARD}.`);
    expect(gateway.provider.requests).toHaveLength(1);
  });

  it.each([
    ['no Authorization header', {}],
    ['a wrong token', { authorization: `Bearer ${WRONG}` }],
    ['the token under another scheme', { authorization: `Basic ${TOKEN}` }],
  ])('%s: 401, and the provider is never called', async (_name, headers) => {
    gateway = await startTestGateway({ gatewayToken: TOKEN });
    const response = await post(gateway, chatBody(`Refund card ${CARD}`), headers);
    expect([
      response.statusCode,
      response.headers['www-authenticate'],
      response.json(),
      gateway.provider.requests.length,
    ]).toEqual([401, 'Bearer', REFUSED, 0]);
  });

  it.each([
    ['invalid JSON', 'application/json', '{"model": nope'],
    ['a body over the limit', 'application/json', 'x'.repeat(262_145)],
    ['a content type that is never parsed', 'text/plain', 'hello'],
  ])('%s without the token: 401, not the body error (never parsed)', async (_name, type, body) => {
    gateway = await startTestGateway({ gatewayToken: TOKEN });
    const response = await gateway.app.inject({
      method: 'POST',
      url: '/v1/chat/completions',
      headers: { 'content-type': type },
      payload: body,
    });
    expect([response.statusCode, response.json()]).toEqual([401, REFUSED]);
  });

  it('streams too: with the token a stream, without it a 401 and no provider call', async () => {
    gateway = await startTestGateway({ gatewayToken: TOKEN });
    gateway.provider.respondWith(streamed(ollamaStreamEvents(['Refunded to ', '[CARD_1].'])));
    const body = { ...chatBody(`Refund card ${CARD}`), stream: true };
    const refused = await post(gateway, body);
    const served = await post(gateway, body, { authorization: `Bearer ${TOKEN}` });
    expect([refused.statusCode, served.statusCode, readStreamed(served.body).content]).toEqual([
      401,
      200,
      `Refunded to ${CARD}.`,
    ]);
    expect(gateway.provider.requests).toHaveLength(1);
  });

  it('GET /health needs no token, and an unknown endpoint is still a 404', async () => {
    gateway = await startTestGateway({ gatewayToken: TOKEN });
    const health = await gateway.app.inject({ method: 'GET', url: '/health' });
    const unknown = await gateway.app.inject({ method: 'GET', url: '/v1/models' });
    expect([health.statusCode, health.json(), unknown.statusCode]).toEqual([
      200,
      { status: 'ok' },
      404,
    ]);
  });

  it('never logs a token, right or wrong, and never sends it to the provider', async () => {
    gateway = await startTestGateway({
      gatewayToken: TOKEN,
      apiKey: 'provider-key-0123456789abcdefghij',
    });
    await post(gateway, chatBody('Hello'), { authorization: `Bearer ${TOKEN}` });
    await post(gateway, chatBody('Hello'), { authorization: `Bearer ${WRONG}` });
    const logs = gateway.logs.join('\n');
    const sent = JSON.stringify(gateway.provider.requests.map((r) => r.headers));
    expect([
      gateway.logs.length > 0,
      logs.includes(TOKEN),
      logs.includes(WRONG),
      gateway.provider.requests.length,
      sent.includes(TOKEN),
      gateway.provider.requests[0]?.headers.authorization,
    ]).toEqual([true, false, false, 1, false, 'Bearer provider-key-0123456789abcdefghij']);
  });

  it('logs a refusal at info, with its code and status only', async () => {
    gateway = await startTestGateway({ gatewayToken: TOKEN });
    await post(gateway, chatBody('Hello'));
    const refusal = gateway.logs
      .map((line) => JSON.parse(line) as { msg?: string; level?: number; error?: unknown })
      .find((entry) => entry.msg === 'request rejected');
    expect([refusal?.level, refusal?.error]).toEqual([
      30,
      { name: 'GatewayError', code: 'invalid_api_key' },
    ]);
  });
});

describe('with no gateway token (the default)', () => {
  it.each([
    ['no Authorization header', {}],
    ['any Authorization header', { authorization: `Bearer ${WRONG}` }],
  ])('%s: served as before', async (_name, headers) => {
    gateway = await startTestGateway();
    const response = await post(gateway, chatBody('Hello'), headers);
    expect(response.statusCode).toBe(200);
  });
});
