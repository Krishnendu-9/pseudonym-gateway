// Mutations of the optional client token (ADR-052), for scripts/mutate.ts:
//
//   npx tsx scripts/mutate.ts --out <dir outside the repo> scripts/mutations/client-token.ts
//
// Written with the change they check, on 2026-11-30. CT6 is the check
// moved after body parsing: a request without the token would then get the
// body's error (400, 413, 415) instead of the 401, and its body would be
// read. CT8 hands the provider's key to the client check.

import type { Mutation } from '../mutate.js';

const TOKEN = 'src/gateway/client-token.ts';
const SERVER = 'src/gateway/server.ts';
const ENV = 'src/config/env.ts';
const WIRING = 'src/config/wiring.ts';
const TESTS = [
  'test/unit/gateway/client-token.test.ts',
  'test/integration/client-token.test.ts',
  'test/unit/config/env.test.ts',
  'test/unit/config/wiring.test.ts',
];

export const MUTATIONS: readonly Mutation[] = [
  {
    id: 'CT1',
    what: 'the server never refuses a request',
    file: SERVER,
    tests: TESTS,
    find: 'if (authorized !== undefined && !authorized(request.headers.authorization)) {',
    replace: 'if (false) {',
  },
  {
    id: 'CT2',
    what: 'any bearer token is accepted',
    file: TOKEN,
    tests: TESTS,
    find: 'return sent !== undefined && same;',
    replace: 'return sent !== undefined;',
  },
  {
    id: 'CT3',
    what: 'a request with no usable token is accepted',
    file: TOKEN,
    tests: TESTS,
    find: 'return sent !== undefined && same;',
    replace: 'return sent === undefined || same;',
  },
  {
    id: 'CT4',
    what: 'the scheme must be written in lower case',
    file: TOKEN,
    tests: TESTS,
    find: 'const BEARER = /^bearer +([^ ]+) *$/i;',
    replace: 'const BEARER = /^bearer +([^ ]+) *$/;',
  },
  {
    id: 'CT5',
    what: 'anything after the token is ignored',
    file: TOKEN,
    tests: TESTS,
    find: 'const BEARER = /^bearer +([^ ]+) *$/i;',
    replace: 'const BEARER = /^bearer +([^ ]+).*$/i;',
  },
  {
    id: 'CT6',
    what: 'the token is checked after the body is parsed',
    file: SERVER,
    tests: TESTS,
    find: 'app.post(CHAT_PATH, { onRequest: [limit, onRequest] },',
    replace: 'app.post(CHAT_PATH, { onRequest: [limit], preHandler: onRequest },',
  },
  {
    id: 'CT7',
    what: 'the token never reaches the server',
    file: WIRING,
    tests: TESTS,
    find: ': { gatewayToken: env.PSEUDONYM_GATEWAY_TOKEN }),',
    replace: ': {}),',
  },
  {
    id: 'CT8',
    what: "the provider's key is used as the client token",
    file: WIRING,
    tests: TESTS,
    find: ': { gatewayToken: env.PSEUDONYM_GATEWAY_TOKEN }),',
    replace: ': { gatewayToken: env.PSEUDONYM_PROVIDER_API_KEY }),',
  },
  {
    id: 'CT9',
    what: 'a token of any length is accepted at start-up',
    file: ENV,
    tests: TESTS,
    find: '{32,}=*$/;',
    replace: '{1,}=*$/;',
  },
  {
    id: 'CT10',
    what: 'the warning is printed on loopback instead of off it',
    file: WIRING,
    tests: TESTS,
    find: '|| isLoopbackListenHost(env.HOST)) {',
    replace: '|| !isLoopbackListenHost(env.HOST)) {',
  },
  {
    id: 'CT11',
    what: '::1 is not recognised as loopback',
    file: ENV,
    tests: TESTS,
    find: "return isLoopbackHost(lower === '::1' ? '[::1]' : lower);",
    replace: 'return isLoopbackHost(lower);',
  },
  {
    id: 'CT12',
    what: 'the 401 carries no WWW-Authenticate',
    file: TOKEN,
    tests: TESTS,
    find: "'www-authenticate': 'Bearer',",
    replace: '',
  },
  // Added 2026-12-24 with the ADR-052 amendment: no token off loopback
  // refuses to start unless PSEUDONYM_ALLOW_NO_TOKEN=true.
  {
    id: 'CT13',
    what: 'the refusal never fires: an open gateway starts, as before the amendment',
    file: WIRING,
    tests: TESTS,
    find: 'if (env.PSEUDONYM_ALLOW_NO_TOKEN || clientTokenWarning(env) === undefined) return undefined;',
    replace: 'return undefined;',
  },
  {
    id: 'CT14',
    what: 'the opt-out is ignored: it still refuses',
    file: WIRING,
    tests: TESTS,
    find: 'if (env.PSEUDONYM_ALLOW_NO_TOKEN || clientTokenWarning(env) === undefined) return undefined;',
    replace: 'if (clientTokenWarning(env) === undefined) return undefined;',
  },
  {
    id: 'CT15',
    what: 'the opt-out is on by default',
    file: ENV,
    tests: TESTS,
    find: "PSEUDONYM_ALLOW_NO_TOKEN: booleanFlag('false'),",
    replace: "PSEUDONYM_ALLOW_NO_TOKEN: booleanFlag('true'),",
  },
  {
    id: 'CT16',
    what: 'the refusal fires on loopback too',
    file: WIRING,
    tests: TESTS,
    find: 'if (env.PSEUDONYM_ALLOW_NO_TOKEN || clientTokenWarning(env) === undefined) return undefined;',
    replace:
      'if (env.PSEUDONYM_ALLOW_NO_TOKEN || env.PSEUDONYM_GATEWAY_TOKEN !== undefined) return undefined;',
  },
];
