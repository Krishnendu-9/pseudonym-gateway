// The redaction policy on the real server (ADR-057). A blocked type: a 422
// before the provider is called, streaming or not, with no value in the
// response or the logs. An allowed type or value: sent as written, and
// nothing else with it. No policy: nothing changes.

import { afterEach, describe, expect, it } from 'vitest';
import { verhoeffCheckDigit } from '../../src/detection/verhoeff.js';
import type { DetectionType } from '../../src/detection/types.js';
import {
  redactionPolicy,
  type PolicyAction,
  type RedactionPolicy,
} from '../../src/redaction/policy.js';
import { valueKey } from '../../src/redaction/redact.js';
import { chatBody, post, startTestGateway, type TestGateway } from '../support/gateway.js';
import { okCompletion } from '../support/mock-provider.js';

const AADHAAR = ((payload: string) => payload + verhoeffCheckDigit(payload))('23456789012');
const CARD = '4111 1111 1111 1111';

const policyOf = (
  actions: Partial<Record<DetectionType, PolicyAction>>,
  values: readonly (readonly [DetectionType, string])[] = [],
): RedactionPolicy =>
  redactionPolicy(
    new Map(Object.entries(actions) as [DetectionType, PolicyAction][]),
    values,
    valueKey,
  );

const sentContents = (gateway: TestGateway): string[] =>
  gateway.provider.requests.map(
    (r) =>
      (JSON.parse(r.body) as { messages: { content: string }[] }).messages.at(-1)?.content ?? '',
  );

let gateway: TestGateway;
afterEach(async () => {
  await gateway?.close();
});

const BLOCKED = {
  error: {
    message: 'the request contains values of a type this gateway does not send: AADHAAR, CARD',
    type: 'invalid_request_error',
    param: null,
    code: 'blocked_by_policy',
  },
};

describe('a blocked type', () => {
  it.each([
    ['not streamed', {}],
    ['streamed', { stream: true }],
  ])('%s: 422, the provider is never called, no value in the response', async (_name, extra) => {
    gateway = await startTestGateway({ policy: policyOf({ AADHAAR: 'block', CARD: 'block' }) });
    const response = await post(gateway, {
      ...chatBody(`Card ${CARD}`, `Aadhaar ${AADHAAR}, mail asha@example.org`),
      ...extra,
    });
    expect([
      response.statusCode,
      response.json(),
      gateway.provider.requests.length,
      response.body.includes(AADHAAR),
      response.body.includes('asha'),
    ]).toEqual([422, BLOCKED, 0, false, false]);
  });

  it('logs the refusal at info with the types, and no value in any log line', async () => {
    gateway = await startTestGateway({ policy: policyOf({ AADHAAR: 'block', CARD: 'block' }) });
    await post(gateway, chatBody(`Card ${CARD}, Aadhaar ${AADHAAR}`));
    const logs = gateway.logs.join('\n');
    const refusal = gateway.logs
      .map((line) => JSON.parse(line) as { msg?: string; level?: number; error?: unknown })
      .find((entry) => entry.msg === 'request rejected');
    expect([refusal?.level, refusal?.error, logs.includes(AADHAAR), logs.includes('4111')]).toEqual(
      [
        30,
        { name: 'RequestBlocked', code: 'blocked_by_policy', blocked: ['AADHAAR', 'CARD'] },
        false,
        false,
      ],
    );
  });

  it('a request without it is served as usual', async () => {
    gateway = await startTestGateway({ policy: policyOf({ AADHAAR: 'block' }) });
    gateway.provider.respondWith(okCompletion('Refunded to [CARD_1].'));
    const response = await post(gateway, chatBody(`Refund card ${CARD}`));
    expect([response.statusCode, response.json().choices[0].message.content]).toEqual([
      200,
      `Refunded to ${CARD}.`,
    ]);
    expect(sentContents(gateway)).toEqual(['Refund card [CARD_1]']);
  });
});

describe('an allowed type or value', () => {
  it('an allowed type is sent as written; the other values are not', async () => {
    gateway = await startTestGateway({ policy: policyOf({ IP: 'allow' }) });
    await post(gateway, chatBody('Login from 203.0.113.5 by asha@example.org'));
    expect(sentContents(gateway)).toEqual(['Login from 203.0.113.5 by [EMAIL_1]']);
  });

  it('an allowed value is sent as written, another of its type is not', async () => {
    gateway = await startTestGateway({
      policy: policyOf({}, [['EMAIL', 'support@example.com']]),
    });
    await post(gateway, chatBody('Copy support@example.com and asha@example.org'));
    expect(sentContents(gateway)).toEqual(['Copy support@example.com and [EMAIL_1]']);
  });

  it('an Aadhaar number written inside an allowed email is not sent (bug-log 80)', async () => {
    gateway = await startTestGateway({ policy: policyOf({ EMAIL: 'allow' }) });
    await post(gateway, chatBody(`Write to a.${AADHAAR}@example.com`));
    const sent = gateway.provider.requests[0]?.body ?? '';
    expect([sent.includes(AADHAAR), sentContents(gateway)]).toEqual([
      false,
      ['Write to a.[NUMBER_1]@example.com'],
    ]);
  });
});

describe('no policy (the default)', () => {
  it('every detected value is redacted, as before', async () => {
    gateway = await startTestGateway();
    await post(gateway, chatBody(`Card ${CARD}, Aadhaar ${AADHAAR}, from 203.0.113.5`));
    const sent = gateway.provider.requests[0]?.body ?? '';
    expect([sent.includes(AADHAAR), sentContents(gateway)]).toEqual([
      false,
      ['Card [CARD_1], Aadhaar [AADHAAR_1], from [IP_1]'],
    ]);
  });
});
