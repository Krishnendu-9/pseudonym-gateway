// Mutations of the redaction policy (ADR-057), for scripts/mutate.ts:
//
//   npx tsx scripts/mutate.ts --out <dir outside the repo> scripts/mutations/policy.ts
//
// Written with the change they check, on 2026-12-01. PO7 brings back
// bug-log 80 (every allowed value kept from the safety net, so a number
// inside an allowed email is sent); PO8 is the opposite mistake (no allowed
// value kept from it, so an allowed IPv4 address is redacted as NUMBER).
// PO9 treats allowed values like ADR-026's netmasks, which drop a
// detection with exactly their span: allowing emails would send UPI IDs.
//
// PO17 to PO19, added on 2026-12-18 with test/integration/no-leak-policy.test.ts,
// run that test alone, to show it can fail by itself: PO17 is the naive
// policy (detect as usual, then drop the allowed type), PO18 brings back
// bug-log 80 as PO7 does, and PO19 bug-log 82 as PO9 does.

import type { Mutation } from '../mutate.js';

const DETECT = 'src/detection/detect.ts';
const REDACT = 'src/redaction/redact.ts';
const POLICY = 'src/redaction/policy.ts';
const REQUEST = 'src/gateway/redact-request.ts';
const SERVER = 'src/gateway/server.ts';
const ERRORS = 'src/gateway/errors.ts';
const ENV = 'src/config/env.ts';
const TESTS = [
  'test/unit/redaction/policy.test.ts',
  'test/unit/detection/detect-policy.test.ts',
  'test/unit/redaction/redact-policy.test.ts',
  'test/unit/gateway/redact-request-policy.test.ts',
  'test/unit/gateway/errors.test.ts',
  'test/unit/config/env.test.ts',
  'test/unit/config/wiring.test.ts',
  'test/integration/policy.test.ts',
];
const NO_LEAK = ['test/integration/no-leak-policy.test.ts'];

export const MUTATIONS: readonly Mutation[] = [
  {
    id: 'PO1',
    what: 'the policy never reaches redaction',
    file: SERVER,
    tests: TESTS,
    find: '...(config.policy === undefined ? {} : { policy: config.policy }),',
    replace: '',
  },
  {
    id: 'PO2',
    what: 'a blocked type is redacted instead',
    file: REDACT,
    tests: TESTS,
    // Retargeted 2026-12-19: applyAnalysis() holds these lines since ADR-061.
    find: 'if (blocked.length > 0) throw new PolicyBlockedError(blocked);',
    replace: '',
  },
  {
    id: 'PO3',
    what: 'allowed values are ignored',
    file: REDACT,
    tests: TESTS,
    find: 'policy.allowValues.get(span.namespace)?.has(span.key) !== true,',
    replace: 'true,',
  },
  {
    id: 'PO4',
    what: 'allowed values are compared as written, not by value key',
    file: REDACT,
    tests: TESTS,
    find: 'policy.allowValues.get(span.namespace)?.has(span.key) !== true,',
    replace:
      'policy.allowValues.get(span.namespace)?.has(text.slice(span.start, span.end)) !== true,',
  },
  {
    id: 'PO5',
    what: "only the first blocked message's types are named",
    file: REQUEST,
    tests: TESTS,
    find: 'blocked.push(...error.types);',
    replace: 'if (blocked.length === 0) blocked.push(...error.types);',
  },
  {
    id: 'PO6',
    what: 'a blocked request is sent without its blocked messages',
    file: REQUEST,
    tests: TESTS,
    find: 'if (blocked.length > 0) throw new RequestBlocked(new PolicyBlockedError(blocked).types);',
    replace: '',
  },
  {
    id: 'PO7',
    what: 'every allowed value is kept from the safety net (bug-log 80)',
    file: DETECT,
    tests: TESTS,
    find: 'const allNumber = allowed.filter((a) => !LETTER.test(text.slice(a.start, a.end)));',
    replace: 'const allNumber = allowed;',
  },
  {
    id: 'PO8',
    what: 'no allowed value is kept from the safety net',
    file: DETECT,
    tests: TESTS,
    find: 'const allNumber = allowed.filter((a) => !LETTER.test(text.slice(a.start, a.end)));',
    replace: 'const allNumber: Detection[] = [];',
  },
  {
    id: 'PO9',
    what: 'an allowed value drops a detection with exactly its span',
    file: DETECT,
    tests: TESTS,
    find: 'const keptSpans = new Set(kept.map(spanKey));',
    replace: 'const keptSpans = new Set([...kept, ...allowed].map(spanKey));',
  },
  {
    id: 'PO10',
    what: 'NUMBER allowed leaves the safety net on',
    file: DETECT,
    tests: TESTS,
    find: "const numbers = allow.has('NUMBER')",
    replace: 'const numbers = false',
  },
  {
    id: 'PO11',
    what: 'allowed types are detected anyway',
    file: DETECT,
    tests: TESTS,
    find: '(allow.has(candidate.type) ? allowed : accepted).push({ ...candidate, context });',
    replace: 'accepted.push({ ...candidate, context });',
  },
  {
    id: 'PO12',
    what: 'a PERSON policy starts with names off',
    file: ENV,
    tests: TESTS,
    find: "return person === undefined || (env.PSEUDONYM_NAMES === 'true' && person !== 'allow');",
    replace: "return person === undefined || person !== 'allow';",
  },
  {
    id: 'PO13',
    what: 'PERSON:allow starts with names on',
    file: ENV,
    tests: TESTS,
    find: "return person === undefined || (env.PSEUDONYM_NAMES === 'true' && person !== 'allow');",
    replace: "return person === undefined || env.PSEUDONYM_NAMES === 'true';",
  },
  {
    id: 'PO14',
    what: 'a type listed twice is accepted (the last one wins)',
    file: POLICY,
    tests: TESTS,
    find: 'if (!isDetectionType(type) || !isPolicyAction(action) || policy.has(type)) return undefined;',
    replace: 'if (!isDetectionType(type) || !isPolicyAction(action)) return undefined;',
  },
  {
    id: 'PO15',
    what: 'the 422 does not name the blocked types',
    file: ERRORS,
    tests: TESTS,
    find: "does not send: ${types.join(', ')}`,",
    replace: 'does not send`,',
  },
  {
    id: 'PO16',
    what: 'the refusal is logged without its types',
    file: ERRORS,
    tests: TESTS,
    find: 'if (error instanceof RequestBlocked) details.blocked = error.types;',
    replace: '',
  },
  {
    id: 'PO17',
    what: 'the naive policy: detected as usual, then the allowed type dropped',
    file: REDACT,
    tests: NO_LEAK,
    find: 'const detected: AnalysedSpan[] = detect(text, nameSpans, allow)',
    replace:
      'const detected: AnalysedSpan[] = detect(text, nameSpans).filter((d) => !allow.has(d.type))',
  },
  {
    id: 'PO18',
    what: 'every allowed value is kept from the safety net (bug-log 80), no-leak test alone',
    file: DETECT,
    tests: NO_LEAK,
    find: 'const allNumber = allowed.filter((a) => !LETTER.test(text.slice(a.start, a.end)));',
    replace: 'const allNumber = allowed;',
  },
  {
    id: 'PO19',
    what: 'an allowed value drops a detection with exactly its span (bug-log 82), no-leak test alone',
    file: DETECT,
    tests: NO_LEAK,
    find: 'const keptSpans = new Set(kept.map(spanKey));',
    replace: 'const keptSpans = new Set([...kept, ...allowed].map(spanKey));',
  },
  // PO20 to PO23: the start-up warning for allowed values that never match
  // (ADR-057 amendment, 2026-12-18).
  {
    id: 'PO20',
    what: 'readsAs never tries the keyword, so keyword-only types always warn',
    file: REDACT,
    tests: TESTS,
    find: "return ['', PROBE_PREFIX[type]].some((prefix) => {",
    replace: "return [''].some((prefix) => {",
  },
  {
    id: 'PO21',
    what: 'readsAs counts a detection that covers only part of the value',
    file: REDACT,
    tests: TESTS,
    find: '(d) => d.type === type && d.start === prefix.length && d.end === text.length,',
    replace: '(d) => d.type === type,',
  },
  {
    id: 'PO22',
    what: 'readsAs counts a detection of any type',
    file: REDACT,
    tests: TESTS,
    find: '(d) => d.type === type && d.start === prefix.length && d.end === text.length,',
    replace: '(d) => d.start === prefix.length && d.end === text.length,',
  },
  {
    id: 'PO23',
    what: 'no allowed value is ever reported as never matching',
    file: POLICY,
    tests: TESTS,
    find: 'return values.filter(([type, value]) => !readsAs(type, value)).map(([type]) => type);',
    replace: 'return [];',
  },
];
