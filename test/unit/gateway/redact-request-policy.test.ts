// redactRequest() with a policy (ADR-057): every text of the request, the
// whole history and `stop`, is checked, and the 422 names every blocked
// type found, once each, in DETECTION_TYPES order. Nothing else of the
// request reaches the error.

import { describe, expect, it } from 'vitest';
import type { DetectionType } from '../../../src/detection/types.js';
import { RequestBlocked } from '../../../src/gateway/errors.js';
import { redactRequest } from '../../../src/gateway/redact-request.js';
import { parseChatRequest } from '../../../src/gateway/schema.js';
import { PlaceholderMapping } from '../../../src/redaction/mapping.js';
import {
  redactionPolicy,
  type PolicyAction,
  type RedactionPolicy,
} from '../../../src/redaction/policy.js';
import { valueKey } from '../../../src/redaction/redact.js';

const CARD = '4111 1111 1111 1111';

const POLICY = redactionPolicy(
  new Map<DetectionType, PolicyAction>([
    ['CARD', 'block'],
    ['EMAIL', 'block'],
    ['IP', 'block'],
  ]),
  [],
  valueKey,
);

const outcome = (body: Record<string, unknown>, policy?: RedactionPolicy) => {
  const mapping = new PlaceholderMapping();
  try {
    const request = redactRequest(parseChatRequest({ model: 'm', ...body }), mapping, {
      placeholderInstruction: false,
      ...(policy === undefined ? {} : { policy }),
    });
    return { sent: request.messages.map((m) => m.content), stop: request.stop };
  } catch (error) {
    if (!(error instanceof RequestBlocked)) throw error;
    return { blocked: error.types, status: error.statusCode, code: error.code };
  }
};

describe('redactRequest() with a policy', () => {
  it('names every blocked type in the request, from every message and stop, once each, in priority order', () => {
    expect(
      outcome(
        {
          messages: [
            { role: 'user', content: 'mail asha@example.org' },
            { role: 'assistant', content: 'Noted.' },
            { role: 'user', content: `card ${CARD}, and mail ravi@example.org` },
          ],
          stop: ['203.0.113.5'],
        },
        POLICY,
      ),
    ).toEqual({ blocked: ['IP', 'CARD', 'EMAIL'], status: 422, code: 'blocked_by_policy' });
  });

  it('a blocked type only in an old message still refuses the request (the client resends history)', () => {
    expect(
      outcome(
        {
          messages: [
            { role: 'user', content: `card ${CARD}` },
            { role: 'assistant', content: 'Noted.' },
            { role: 'user', content: 'Thanks' },
          ],
        },
        POLICY,
      ),
    ).toMatchObject({ blocked: ['CARD'] });
  });

  it('a blocked type only in stop refuses the request', () => {
    expect(
      outcome({ messages: [{ role: 'user', content: 'Hi' }], stop: 'asha@example.org' }, POLICY),
    ).toMatchObject({ blocked: ['EMAIL'] });
  });

  it('no blocked type: redacted as with no policy', () => {
    const body = { messages: [{ role: 'user', content: 'Call +91 80 1234 5678' }] };
    expect(outcome(body, POLICY)).toEqual(outcome(body));
    expect(outcome(body, POLICY)).toEqual({ sent: ['Call [PHONE_1]'], stop: undefined });
  });
});
