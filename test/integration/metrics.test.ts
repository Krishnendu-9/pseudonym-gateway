// GET /metrics on the real server (ADR-058). Off by default; on, it counts
// chat requests by status and stream, values redacted and requests blocked
// by type, how started streams ended, and times them, behind the gateway
// token when one is set. In the canary test's spirit: values planted in
// requests never appear in it.

import { request as httpRequest } from 'node:http';
import type { AddressInfo } from 'node:net';
import { afterEach, describe, expect, it } from 'vitest';
import { verhoeffCheckDigit } from '../../src/detection/verhoeff.js';
import { redactionPolicy } from '../../src/redaction/policy.js';
import { valueKey } from '../../src/redaction/redact.js';
import {
  chatBody,
  post,
  readStreamed,
  startTestGateway,
  type TestGateway,
} from '../support/gateway.js';
import { ollamaStreamEvents, sseData, streamed, streamPiece } from '../support/mock-provider.js';

const AADHAAR = ((payload: string) => payload + verhoeffCheckDigit(payload))('23456789012');
const CARD = '4111 1111 1111 1111';
const TOKEN = 'gateway-token-0123456789abcdefghij';

let gateway: TestGateway;
afterEach(async () => {
  await gateway?.close();
});

// onResponse runs as the response finishes; let it run before scraping.
const scrape = async (headers: Record<string, string> = {}) => {
  await new Promise((resolve) => setImmediate(resolve));
  return gateway.app.inject({ method: 'GET', url: '/metrics', headers });
};

const series = (text: string, prefix: string): string[] =>
  text.split('\n').filter((line) => line.startsWith(prefix));

describe('metrics off (the default)', () => {
  it('there is no /metrics, and chat is served as before', async () => {
    gateway = await startTestGateway();
    const chat = await post(gateway, chatBody('Hello'));
    const metrics = await scrape();
    expect([chat.statusCode, metrics.statusCode]).toEqual([200, 404]);
  });
});

describe('metrics on', () => {
  it('counts a request, its distinct values by type, and its timings', async () => {
    gateway = await startTestGateway({ metrics: true });
    await post(
      gateway,
      chatBody(`Card ${CARD}, mail asha@example.org`, `Again: ${CARD}, ravi@example.org`),
    );
    const response = await scrape();
    const text = response.body;
    expect([
      response.statusCode,
      response.headers['content-type'],
      series(text, 'pseudonym_requests_total{'),
      series(text, 'pseudonym_values_redacted_total{type="CARD"}'),
      series(text, 'pseudonym_values_redacted_total{type="EMAIL"}'),
      series(text, 'pseudonym_request_duration_seconds_count'),
      series(text, 'pseudonym_redaction_duration_seconds_count'),
    ]).toEqual([
      200,
      'text/plain; version=0.0.4; charset=utf-8',
      ['pseudonym_requests_total{status="200",stream="false"} 1'],
      ['pseudonym_values_redacted_total{type="CARD"} 1'],
      ['pseudonym_values_redacted_total{type="EMAIL"} 2'],
      ['pseudonym_request_duration_seconds_count 1'],
      ['pseudonym_redaction_duration_seconds_count 1'],
    ]);
  });

  it('labels a stream, and a request refused before its body was parsed', async () => {
    gateway = await startTestGateway({ metrics: true });
    gateway.provider.respondWith(streamed(ollamaStreamEvents(['Done.'])));
    await post(gateway, { ...chatBody('Hello'), stream: true });
    await gateway.app.inject({
      method: 'POST',
      url: '/v1/chat/completions',
      headers: { 'content-type': 'application/json' },
      payload: '{"model": nope',
    });
    expect(series((await scrape()).body, 'pseudonym_requests_total{')).toEqual([
      'pseudonym_requests_total{status="200",stream="true"} 1',
      'pseudonym_requests_total{status="400",stream="unknown"} 1',
    ]);
  });

  it('counts a request the policy blocked by type; its values were never redacted', async () => {
    gateway = await startTestGateway({
      metrics: true,
      policy: redactionPolicy(new Map([['AADHAAR', 'block'] as const]), [], valueKey),
    });
    const blocked = await post(gateway, chatBody(`Aadhaar ${AADHAAR}, card ${CARD}`));
    const text = (await scrape()).body;
    expect([
      blocked.statusCode,
      series(text, 'pseudonym_requests_blocked_total{type="AADHAAR"}'),
      series(text, 'pseudonym_values_redacted_total{type="CARD"}'),
      series(text, 'pseudonym_requests_total{'),
    ]).toEqual([
      422,
      ['pseudonym_requests_blocked_total{type="AADHAAR"} 1'],
      ['pseudonym_values_redacted_total{type="CARD"} 0'],
      ['pseudonym_requests_total{status="422",stream="false"} 1'],
    ]);
  });

  it('counts chat requests only: not /health, /metrics or an unknown path', async () => {
    gateway = await startTestGateway({ metrics: true });
    await gateway.app.inject({ method: 'GET', url: '/health' });
    await gateway.app.inject({ method: 'GET', url: '/v1/models' });
    await scrape();
    const text = (await scrape()).body;
    expect([
      series(text, 'pseudonym_requests_total{'),
      series(text, 'pseudonym_request_duration_seconds_count'),
    ]).toEqual([[], ['pseudonym_request_duration_seconds_count 0']]);
  });

  it('never holds a value from a request (canary)', async () => {
    gateway = await startTestGateway({ metrics: true });
    await post(gateway, chatBody(`Aadhaar ${AADHAAR}, card ${CARD}, mail canary@example.org`));
    await post(gateway, '{"model": "canary@example.org"');
    const text = (await scrape()).body;
    // The whole card number, as sent and without its spaces: not a part of
    // it, since timing sums print every digit a float has (bug-log 84).
    expect([
      text.includes(AADHAAR),
      text.includes(CARD),
      text.includes(CARD.replaceAll(' ', '')),
      text.includes('canary'),
      text.includes('example'),
    ]).toEqual([false, false, false, false, false]);
  });
});

describe('metrics on: how streams end (ADR-058 amendment)', () => {
  const outcomes = (text: string): string[] => series(text, 'pseudonym_stream_outcomes_total{');

  it('a stream that ends with [DONE] is completed; a request not streamed is no stream', async () => {
    gateway = await startTestGateway({ metrics: true });
    gateway.provider.respondWith(streamed(ollamaStreamEvents(['Done.'])));
    await post(gateway, { ...chatBody('Hello'), stream: true });
    await post(gateway, chatBody('Hello'));
    expect(outcomes((await scrape()).body)).toEqual([
      'pseudonym_stream_outcomes_total{outcome="completed"} 1',
      'pseudonym_stream_outcomes_total{outcome="failed"} 0',
      'pseudonym_stream_outcomes_total{outcome="client_left"} 0',
    ]);
  });

  it('a provider failure mid-stream is failed, though the request was answered with 200', async () => {
    gateway = await startTestGateway({ metrics: true });
    gateway.provider.respondWith(
      streamed([streamPiece('Working on it. '), sseData({ error: { message: 'overloaded' } })]),
    );
    const response = await post(gateway, { ...chatBody('Hello'), stream: true });
    const text = (await scrape()).body;
    expect([
      response.statusCode,
      readStreamed(response.body).error !== undefined,
      series(text, 'pseudonym_requests_total{'),
      outcomes(text),
    ]).toEqual([
      200,
      true,
      ['pseudonym_requests_total{status="200",stream="true"} 1'],
      [
        'pseudonym_stream_outcomes_total{outcome="completed"} 0',
        'pseudonym_stream_outcomes_total{outcome="failed"} 1',
        'pseudonym_stream_outcomes_total{outcome="client_left"} 0',
      ],
    ]);
  });

  it('a client that leaves mid-stream is client_left, and not a request answered', async () => {
    gateway = await startTestGateway({ metrics: true, timeoutMs: 20_000 });
    await gateway.app.listen({ port: 0, host: '127.0.0.1' });
    const { port } = gateway.app.server.address() as AddressInfo;
    // The first piece, then nothing: the stream is still open when the client leaves.
    gateway.provider.respondWith(streamed([streamPiece('Working on it. ')], { end: false }));
    const client = httpRequest({
      host: '127.0.0.1',
      port,
      method: 'POST',
      path: '/v1/chat/completions',
      headers: { 'content-type': 'application/json' },
    });
    client.on('error', () => undefined);
    client.on('response', (response) => response.once('data', () => client.destroy()));
    client.end(JSON.stringify({ ...chatBody('Hello'), stream: true }));

    // The outcome is counted once the stream has wound down.
    let text = '';
    for (let i = 0; i < 100; i++) {
      text = (await scrape()).body;
      if (!text.includes('outcome="client_left"} 0')) break;
      await new Promise((resolve) => setTimeout(resolve, 20));
    }
    expect([series(text, 'pseudonym_requests_total{'), outcomes(text)]).toEqual([
      [],
      [
        'pseudonym_stream_outcomes_total{outcome="completed"} 0',
        'pseudonym_stream_outcomes_total{outcome="failed"} 0',
        'pseudonym_stream_outcomes_total{outcome="client_left"} 1',
      ],
    ]);
  });
});

describe('metrics on, with a gateway token', () => {
  it('/metrics needs the token, like chat; a refused chat request is counted as unknown', async () => {
    gateway = await startTestGateway({ metrics: true, gatewayToken: TOKEN });
    await post(gateway, chatBody('Hello'));
    const without = await scrape();
    const withToken = await scrape({ authorization: `Bearer ${TOKEN}` });
    expect([
      without.statusCode,
      withToken.statusCode,
      series(withToken.body, 'pseudonym_requests_total{'),
    ]).toEqual([401, 200, ['pseudonym_requests_total{status="401",stream="unknown"} 1']]);
  });
});
