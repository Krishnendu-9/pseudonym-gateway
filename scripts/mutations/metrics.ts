// Mutations of the opt-in metrics (ADR-058), for scripts/mutate.ts:
//
//   npx tsx scripts/mutate.ts --out <dir outside the repo> scripts/mutations/metrics.ts
//
// Written with the change they check, on 2026-12-01. ME2 serves /metrics
// without the gateway token; ME10 turns metrics on by default. Both would
// expose counts per type that ADR-058 keeps behind a switch and a token.

import type { Mutation } from '../mutate.js';

const METRICS = 'src/gateway/metrics.ts';
const SERVER = 'src/gateway/server.ts';
const MAPPING = 'src/redaction/mapping.ts';
const ENV = 'src/config/env.ts';
const WIRING = 'src/config/wiring.ts';
const TESTS = [
  'test/unit/gateway/metrics.test.ts',
  'test/integration/metrics.test.ts',
  'test/unit/redaction/mapping.test.ts',
  'test/unit/config/env.test.ts',
  'test/unit/config/wiring.test.ts',
];

export const MUTATIONS: readonly Mutation[] = [
  {
    id: 'ME1',
    what: 'metrics are never created, whatever the setting',
    file: SERVER,
    tests: TESTS,
    find: 'const metrics = config.metrics === true ? new Metrics() : undefined;',
    replace: 'const metrics: Metrics | undefined = undefined;',
  },
  {
    id: 'ME2',
    what: '/metrics is served without the gateway token',
    file: SERVER,
    tests: TESTS,
    find: "app.get('/metrics', { onRequest }, ",
    replace: "app.get('/metrics', {}, ",
  },
  {
    id: 'ME3',
    what: 'every route is counted as a chat request',
    file: SERVER,
    tests: TESTS,
    find: 'if (request.routeOptions.url !== CHAT_PATH) return;',
    replace: '',
  },
  {
    id: 'ME4',
    what: 'a request refused before its body was parsed is labelled not streamed',
    file: SERVER,
    tests: TESTS,
    find: "const label = stream === undefined ? 'unknown' : stream ? 'true' : 'false';",
    replace: "const label = stream ? 'true' : 'false';",
  },
  {
    id: 'ME5',
    what: 'typed placeholders (literals) are counted as values',
    file: METRICS,
    tests: TESTS,
    find: "if (namespace === 'LITERAL') continue;",
    replace: '',
  },
  {
    id: 'ME6',
    what: 'redacted values are never counted',
    file: SERVER,
    tests: TESTS,
    find: 'metrics?.redacted(mapping.countsByNamespace());',
    replace: '',
  },
  {
    id: 'ME7',
    what: 'a policy refusal is not counted',
    file: METRICS,
    tests: TESTS,
    find: 'if (error instanceof RequestBlocked) metrics.blocked(error.types);',
    replace: '',
  },
  {
    id: 'ME8',
    what: 'the event-loop figures are never reset',
    file: METRICS,
    tests: TESTS,
    find: 'this.#loop.reset();',
    replace: '',
  },
  {
    id: 'ME9',
    what: 'a histogram counts each observation in one bucket only (not cumulative)',
    file: METRICS,
    tests: TESTS,
    find: 'if (seconds <= le) this.#counts[i]! += 1;',
    replace: 'if (seconds <= le) { this.#counts[i]! += 1; break; }',
  },
  {
    id: 'ME10',
    what: 'metrics are on by default',
    file: ENV,
    tests: TESTS,
    find: "PSEUDONYM_METRICS: booleanFlag('false'),",
    replace: "PSEUDONYM_METRICS: booleanFlag('true'),",
  },
  {
    id: 'ME11',
    what: 'the warning ignores the token and the address',
    file: WIRING,
    tests: TESTS,
    find: 'if (!env.PSEUDONYM_METRICS || clientTokenWarning(env) === undefined) return undefined;',
    replace: 'if (!env.PSEUDONYM_METRICS) return undefined;',
  },
  {
    id: 'ME12',
    what: 'a namespace with only reservations is reported with 0',
    file: MAPPING,
    tests: TESTS,
    find: 'if (state.byIndex.size > 0) counts.set(namespace, state.byIndex.size);',
    replace: 'counts.set(namespace, state.byIndex.size);',
  },
  {
    id: 'ME13',
    what: 'the event-loop delay is reported in milliseconds, labelled seconds',
    file: METRICS,
    tests: TESTS,
    find: 'const NS_PER_SECOND = 1e9;',
    replace: 'const NS_PER_SECOND = 1e6;',
  },
  {
    id: 'ME14',
    what: 'closing the server leaves the event-loop monitor running',
    file: METRICS,
    tests: TESTS,
    find: 'this.#loop.disable();',
    replace: '',
  },
  // ME15 to ME19: how started streams end (ADR-058 amendment, 2026-12-18).
  {
    id: 'ME15',
    what: 'a stream outcome is never counted',
    file: SERVER,
    tests: TESTS,
    find: 'metrics?.streamEnded(streamOutcome(finished, controller.signal.aborted, failed));',
    replace: '',
  },
  {
    id: 'ME16',
    what: 'a stream that failed after it started is counted as completed',
    file: SERVER,
    tests: TESTS,
    find: '          failed = true;',
    replace: '',
  },
  {
    id: 'ME17',
    what: 'a client leaving is counted by how the stream ended instead',
    file: METRICS,
    tests: TESTS,
    find: "if (clientLeft || !finished) return 'client_left';",
    replace: "if (!finished) return 'client_left';",
  },
  {
    id: 'ME18',
    what: 'a stream stopped by its consumer is counted as completed',
    file: SERVER,
    tests: TESTS,
    find: '    finished = true;\n',
    replace: '',
  },
  {
    id: 'ME19',
    what: 'the outcomes do not start at 0 (absent from a scrape, then NaN)',
    file: METRICS,
    tests: TESTS,
    find: 'new Map<StreamOutcome, number>(STREAM_OUTCOMES.map((o) => [o, 0]));',
    replace: 'new Map<StreamOutcome, number>();',
  },
];
