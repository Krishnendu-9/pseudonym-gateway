// Mutations of the adapter's redirect rule (ADR-051), for scripts/mutate.ts:
//
//   npx tsx scripts/mutate.ts --out <dir outside the repo> scripts/mutations/redirects.ts
//
// Written with the change they check, on 2026-11-30. RD1 is the code before
// the change. RD2 keeps the target from receiving anything but turns a
// redirect into an `http` failure with the redirect's status, which ADR-051
// rules out: the status is the provider's, and the failure is "could not
// reach the provider".

import type { Mutation } from '../mutate.js';

const ADAPTER = 'src/providers/openai-compatible.ts';
const TESTS = ['test/unit/providers/ollama.test.ts'];

export const MUTATIONS: readonly Mutation[] = [
  {
    id: 'RD1',
    what: 'redirects are followed again',
    file: ADAPTER,
    tests: TESTS,
    find: "redirect: 'error',",
    replace: "redirect: 'follow',",
  },
  {
    id: 'RD2',
    what: 'a redirect is returned as a response, and fails as http with its status',
    file: ADAPTER,
    tests: TESTS,
    find: "redirect: 'error',",
    replace: "redirect: 'manual',",
  },
];
