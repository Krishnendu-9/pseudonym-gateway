// The no-leak test's seeded histories (test/integration/no-leak.test.ts),
// shared with the no-leak test under each allowed type
// (test/integration/no-leak-policy.test.ts). Moved here unchanged from
// no-leak.test.ts on 2026-12-18; only `export` was added.
//
// Values are placed everywhere client text can travel: system, user and
// assistant messages, text-part arrays, `stop`, and the dropped `user`
// field; written plainly, grouped with spaces or hyphens, and disguised
// (digits in other scripts, invisible characters between them). Every
// planted value is generated in memory from a seed (ADR-009).

import {
  dateOfBirth,
  ifsc,
  ipAddress,
  passportNumber,
  secret,
  upiId,
  voterId,
  type SecretKind,
} from '../../src/synthetic/identifiers.js';
import { obfuscate } from '../../src/synthetic/obfuscate.js';
import { createRng, type Rng } from '../../src/synthetic/rng.js';
import {
  aadhaar,
  cardNumber,
  email,
  groupDigits,
  indianMobile,
  pan,
} from '../../src/synthetic/values.js';
import { TEST_MODEL } from './gateway.js';

export type PlantedType =
  | 'AADHAAR'
  | 'CARD'
  | 'PAN'
  | 'EMAIL'
  | 'PHONE'
  | 'NUMBER'
  | 'SECRET'
  | 'UPI'
  | 'IFSC'
  | 'IP'
  | 'PASSPORT'
  | 'VOTER'
  | 'DOB';

export interface Planted {
  readonly type: PlantedType;
  readonly value: string;
}

export const PLANTED_TYPES: readonly PlantedType[] = [
  'AADHAAR',
  'CARD',
  'PAN',
  'EMAIL',
  'PHONE',
  'NUMBER',
  'SECRET',
  'UPI',
  'IFSC',
  'IP',
  'PASSPORT',
  'VOTER',
  'DOB',
];

// The keyword-only types (ADR-031) are written after one of their keywords:
// without one they are not personal by design. The keyword is text around
// the value, not part of it: only the value is looked for in what was sent.
const KEYWORDS: Partial<Record<PlantedType, readonly string[]>> = {
  PASSPORT: ['Passport no: ', 'passport ', 'पासपोर्ट '],
  VOTER: ['Voter ID: ', 'EPIC ', 'मतदाता पहचान पत्र '],
  DOB: ['DOB: ', 'born on ', 'Date of birth ', 'जन्म तिथि '],
};

// Secrets in a known format: the ones found without a keyword, which the
// sentences below do not have.
const SECRET_KINDS: readonly SecretKind[] = [
  'openai',
  'anthropic',
  'github',
  'aws',
  'stripe',
  'razorpay',
  'slack',
  'google',
  'jwt',
];

// A value in one of the ways real text writes it. Every form here is one the
// detectors are specified to catch (validated values; NUMBER is 9+ digits).
// Aadhaar, card and phone numbers are sometimes wrapped onto the next line
// (ADR-030); a wrapped phone needs its keyword, so it is planted with one.
// Not an Aadhaar wrapped as two unbroken groups (6 / 6): with a number beside
// it, which the histories add, that is a known gap (ADR-030).
function plantValue(rng: Rng, type: PlantedType): string {
  const disguise = (text: string): string => (rng.chance(0.25) ? obfuscate(text, rng) : text);
  const lineBreak = (): string => rng.pick(['\n', '\r\n', ' \n']);
  switch (type) {
    case 'AADHAAR': {
      const v = aadhaar(rng);
      return disguise(
        rng.pick([
          v,
          groupDigits(v, [4, 4, 4], ' '),
          groupDigits(v, [4, 4, 4], '-'),
          `${groupDigits(v.slice(0, 8), [4, 4], ' ')}${lineBreak()}${v.slice(8)}`,
        ]),
      );
    }
    case 'CARD': {
      const v = cardNumber(rng);
      const sizes = v.length === 15 ? [4, 6, 5] : [4, 4, 4, 4];
      const wrapAt = v.length === 15 ? 10 : 8;
      const wrapped = `${groupDigits(v.slice(0, wrapAt), sizes.slice(0, 2), ' ')}${lineBreak()}${groupDigits(v.slice(wrapAt), sizes.slice(2), ' ')}`;
      return disguise(
        rng.pick([v, groupDigits(v, sizes, ' '), groupDigits(v, sizes, '-'), wrapped]),
      );
    }
    case 'PAN': {
      const v = pan(rng);
      return rng.chance(0.2) ? v.toLowerCase() : v;
    }
    case 'EMAIL':
      return disguise(email(rng));
    case 'PHONE': {
      const v = indianMobile(rng);
      return disguise(
        rng.pick([
          v,
          groupDigits(v, [5, 5], ' '),
          `+91 ${groupDigits(v, [5, 5], ' ')}`,
          `+91-${v}`,
          `0${v}`,
          `+91${v}`,
          `Mobile: ${v.slice(0, 5)}${lineBreak()}${v.slice(5)}`,
        ]),
      );
    }
    case 'NUMBER':
      // A bank-account-like number, 9-16 digits, no checks to pass.
      return disguise(String(rng.int(1, 9)) + rng.digits(rng.int(8, 15)));
    case 'SECRET':
      return disguise(secret(rng, rng.pick(SECRET_KINDS)));
    case 'UPI': {
      // At a known handle: the sentences below have no UPI keyword.
      const v = upiId(rng, rng.pick(['name', 'mobile'] as const));
      return disguise(rng.chance(0.2) ? v.toUpperCase() : v);
    }
    case 'IP':
      // A documentation address standing in for a public one (ADR-026),
      // IPv4 or IPv6: the sentences below have no IP keyword.
      return disguise(ipAddress(rng, rng.pick(['v4', 'v6'] as const)));
    case 'IFSC': {
      // With a known bank code: the sentences below have no IFSC keyword.
      const v = ifsc(rng);
      return disguise(rng.chance(0.2) ? v.toLowerCase() : v);
    }
    case 'PASSPORT': {
      const v = passportNumber(rng);
      return disguise(rng.chance(0.2) ? v.toLowerCase() : v);
    }
    case 'VOTER': {
      const v = voterId(rng);
      return disguise(rng.chance(0.2) ? v.toLowerCase() : v);
    }
    case 'DOB':
      return disguise(dateOfBirth(rng));
  }
}

const TEMPLATES: readonly ((v: string) => string)[] = [
  (v) => `Please update my records, the value is ${v} as discussed.`,
  (v) => `Customer wrote: ${v}. Can you check this today?`,
  (v) => `Mera detail ${v} hai, kripya jaldi check karein.`,
  (v) => `Forwarding from the ticket: "${v}" (see attachment).`,
  (v) => `${v} is what they gave us on the call.`,
  (v) => `Details below:\n- ${v}\n- nothing else on file`,
];

export interface History {
  readonly body: Record<string, unknown>;
  readonly planted: readonly Planted[];
  /** The last user message's text as the client wrote it (parts joined). */
  readonly lastUserText: string;
  /** Values written with a digit beside them, and pairs of numbers side by side. */
  readonly neighbours: { readonly beside: number; readonly pairs: number };
}

// Neighbours (bug-log 34): a digit, a digit group or a digit-led token right
// before or after a value; or two values of any types, with only a space,
// " - ", ". " or a hyphen between them (bug-log 35, ADR-029). No pair is
// left out.
const BESIDE: readonly ((v: string, rng: Rng) => string)[] = [
  (v, rng) => `${rng.int(1, 9)} ${v}`,
  (v, rng) => `${v} ${rng.int(1, 9)}`,
  (v, rng) => `${v} ${rng.int(10000, 99999)}`,
  (v) => `${v} 24x7`,
];
const PAIR_SEPARATORS = [' ', ' - ', '. ', '-'] as const;

function makeHistory(rng: Rng): History {
  const planted: Planted[] = [];
  const neighbours = { beside: 0, pairs: 0 };
  const plant = (types: readonly PlantedType[]): string => {
    const type = rng.pick(types);
    const value = plantValue(rng, type);
    planted.push({ type, value });
    const keywords = KEYWORDS[type];
    return keywords ? `${rng.pick(keywords)}${value}` : value;
  };
  const text = (): string => {
    const count = rng.int(1, 3);
    const sentences: string[] = [];
    for (let i = 0; i < count; i++) {
      let written: string;
      if (rng.chance(0.15)) {
        written = `${plant(PLANTED_TYPES)}${rng.pick(PAIR_SEPARATORS)}${plant(PLANTED_TYPES)}`;
        neighbours.pairs++;
      } else {
        written = plant(PLANTED_TYPES);
        if (rng.chance(0.15)) {
          written = rng.pick(BESIDE)(written, rng);
          neighbours.beside++;
        }
      }
      sentences.push(rng.pick(TEMPLATES)(written));
    }
    return sentences.join(' ');
  };

  const messages: Record<string, unknown>[] = [];
  if (rng.chance(0.3)) messages.push({ role: 'system', content: `Account context: ${text()}` });
  const turns = rng.int(1, 3);
  let lastUserText = '';
  for (let turn = 0; turn < turns; turn++) {
    if (turn > 0) messages.push({ role: 'assistant', content: text() });
    if (rng.chance(0.3)) {
      const parts = [text(), text()];
      lastUserText = parts.join(' ');
      messages.push({ role: 'user', content: parts.map((p) => ({ type: 'text', text: p })) });
    } else {
      lastUserText = text();
      messages.push({ role: 'user', content: lastUserText });
    }
  }

  const body: Record<string, unknown> = { model: TEST_MODEL, messages };
  if (rng.chance(0.2)) body.stop = [text()];
  if (rng.chance(0.2)) {
    const value = email(rng);
    planted.push({ type: 'EMAIL', value });
    body.user = value;
  }
  return { body, planted, lastUserText, neighbours };
}

/** Histories totalling at least 300 messages, from one seed. */
export function makeHistories(seed: number): History[] {
  const rng = createRng(seed);
  const histories: History[] = [];
  let messageCount = 0;
  while (messageCount < 300) {
    const history = makeHistory(rng);
    histories.push(history);
    messageCount += (history.body.messages as unknown[]).length;
  }
  return histories;
}
