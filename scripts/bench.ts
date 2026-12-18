// What the gateway itself costs a request (ADR-056): latency through the
// gateway against the same request sent straight to the provider, requests
// per second, and how long the gateway's event loop is held up.
//
//   npx tsx scripts/bench.ts                 the run ADR-056 describes
//   npx tsx scripts/bench.ts --quick         a twentieth of the requests, to
//                                            check the script works; its
//                                            numbers are not a measurement
//   npx tsx scripts/bench.ts --out <file>    also writes the results as JSON
//
// The real gateway (buildServer, the real adapter, logging on, to a stream
// that discards it) runs on this thread, so `monitorEventLoopDelay` sees its
// event loop alone. A worker thread runs a stub provider, which echoes the
// last message back as the answer (so restoration works on as much text as
// redaction did), and the load generator. Non-streaming only; person names
// off, the default.
//
// The messages hold only values allowed in this repository: published test
// card numbers, example.com addresses and the documentation IP range
// 192.0.2.0/24. Nothing of any message is printed or written: timings only.

import { cpus, totalmem } from 'node:os';
import { writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { monitorEventLoopDelay } from 'node:perf_hooks';
import { Worker } from 'node:worker_threads';
import { loadEnv } from '../src/config/env.js';
import { chatProvider, serverConfig } from '../src/config/wiring.js';
import { buildServer } from '../src/gateway/server.js';
import { PUBLISHED_TEST_CARDS } from '../test/fixtures/published-test-cards.js';
import { leftoverMutation } from './mutation-marker.js';

const refusal = leftoverMutation(join(import.meta.dirname, '..'), process.env);
if (refusal) {
  process.stderr.write(`REFUSED. ${refusal}\n`);
  process.exit(2);
}

const args = process.argv.slice(2);
const quick = args.includes('--quick');
const out = args.includes('--out') ? args[args.indexOf('--out') + 1] : undefined;
// How long the stub keeps an idle connection open: Node's default, 5 s,
// unless given (bug-log 79 used 65 s to show the failure's cause).
const stubKeepAliveMs = args.includes('--stub-keepalive-ms')
  ? Number(args[args.indexOf('--stub-keepalive-ms') + 1])
  : 5000;

const MODEL = 'bench-model';

/** One scenario: a message of about `bytes` of text, sent `requests` times. */
interface Scenario {
  readonly label: string;
  readonly bytes: number;
  readonly concurrency: number;
  readonly requests: number;
}

// The body limit is 256 KiB for the whole JSON body; 240 KiB of text leaves
// room for the envelope.
const SIZES = [
  { label: '1 KiB', bytes: 1024, requests: 2000 },
  { label: '16 KiB', bytes: 16 * 1024, requests: 1000 },
  { label: '240 KiB', bytes: 240 * 1024, requests: 200 },
];
const CONCURRENCY = [1, 16];

const SCENARIOS: Scenario[] = SIZES.flatMap((size) =>
  CONCURRENCY.map((concurrency) => ({
    label: size.label,
    bytes: size.bytes,
    concurrency,
    requests: quick ? Math.max(20, Math.floor(size.requests / 20)) : size.requests,
  })),
);

const CARDS = PUBLISHED_TEST_CARDS.map((card) => card.number.replace(/(\d{4})(?=\d)/g, '$1 '));

/** Support-ticket text of at least `bytes` UTF-8 bytes, the same every run. */
function messageText(bytes: number): string {
  let text = '';
  for (let i = 0; Buffer.byteLength(text) < bytes; i++) {
    text +=
      `Ticket ${i % 1000}: customer${i}@example.com says the card ${CARDS[i % CARDS.length]} ` +
      `was charged twice from 192.0.2.${i % 256}; the order went out last week and the ` +
      'refund has still not arrived. ';
  }
  return text;
}

// The worker: a stub provider and the load generator, in plain JavaScript so
// that it needs no loader. It reports timings in milliseconds.
const WORKER = `
const { parentPort, workerData } = require('node:worker_threads');
const http = require('node:http');
const { createHistogram, performance } = require('node:perf_hooks');

const messages = [];
parentPort.on('message', (m) => messages.push(m));
const next = async () => {
  while (messages.length === 0) await new Promise((r) => setTimeout(r, 1));
  return messages.shift();
};

const stub = http.createServer((req, res) => {
  const chunks = [];
  req.on('data', (c) => chunks.push(c));
  req.on('end', () => {
    const body = JSON.parse(Buffer.concat(chunks).toString('utf8'));
    const content = body.messages[body.messages.length - 1].content;
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(JSON.stringify({
      id: 'bench', object: 'chat.completion', created: 0, model: body.model,
      choices: [{ index: 0, message: { role: 'assistant', content }, finish_reason: 'stop' }],
    }));
  });
});

async function run(url, body, requests, concurrency) {
  const histogram = createHistogram();
  let started = 0;
  let failures = 0;
  const statuses = {};
  const lane = async () => {
    while (started < requests) {
      started++;
      const t = performance.now();
      const response = await fetch(url, {
        method: 'POST', headers: { 'content-type': 'application/json' }, body,
      });
      await response.arrayBuffer();
      if (!response.ok) {
        failures++;
        statuses[response.status] = (statuses[response.status] || 0) + 1;
      }
      histogram.record(Math.max(1, Math.round((performance.now() - t) * 1000)));
    }
  };
  const t0 = performance.now();
  await Promise.all(Array.from({ length: concurrency }, lane));
  const seconds = (performance.now() - t0) / 1000;
  return {
    p50: histogram.percentile(50) / 1000,
    p99: histogram.percentile(99) / 1000,
    max: histogram.max / 1000,
    perSecond: requests / seconds,
    failures,
    statuses,
  };
}

stub.keepAliveTimeout = workerData.stubKeepAliveMs;
stub.listen(0, '127.0.0.1', async () => {
  parentPort.postMessage({ type: 'stub', port: stub.address().port });
  const { port } = await next();
  const results = [];
  for (const s of workerData.scenarios) {
    const warmup = Math.max(10, Math.floor(s.requests / 10));
    const direct = 'http://127.0.0.1:' + stub.address().port + '/v1/chat/completions';
    const gateway = 'http://127.0.0.1:' + port + '/v1/chat/completions';
    await run(direct, s.body, warmup, s.concurrency);
    const directResult = await run(direct, s.body, s.requests, s.concurrency);
    await run(gateway, s.body, warmup, s.concurrency);
    parentPort.postMessage({ type: 'begin' });
    await next();
    const gatewayResult = await run(gateway, s.body, s.requests, s.concurrency);
    parentPort.postMessage({ type: 'end' });
    const loop = await next();
    results.push({ direct: directResult, gateway: gatewayResult, loop: loop.loop });
  }
  parentPort.postMessage({ type: 'done', results });
  stub.close();
});
`;

interface Timing {
  readonly p50: number;
  readonly p99: number;
  readonly max: number;
  readonly perSecond: number;
  readonly failures: number;
  /** Failed responses by HTTP status code. */
  readonly statuses: Readonly<Record<string, number>>;
}

interface Result {
  readonly direct: Timing;
  readonly gateway: Timing;
  readonly loop: { readonly p99: number; readonly max: number };
}

const bodies = SCENARIOS.map((s) =>
  JSON.stringify({ model: MODEL, messages: [{ role: 'user', content: messageText(s.bytes) }] }),
);

const worker = new Worker(WORKER, {
  eval: true,
  workerData: {
    scenarios: SCENARIOS.map((s, i) => ({ ...s, body: bodies[i] })),
    stubKeepAliveMs,
  },
});

const loop = monitorEventLoopDelay({ resolution: 10 });
loop.enable();
// The gateway logs as it would in production, and the lines are thrown
// away, except that a failed request's kind is counted: its `error` holds
// a name, a code and the provider failure kind, never request text
// (safeErrorDetails).
const failureKinds: Record<string, number> = {};
const discard = {
  write: (line: string): void => {
    if (!line.includes('"request failed"')) return;
    const { error } = JSON.parse(line) as {
      error?: { name?: string; code?: string; failure?: string };
    };
    const kind = error?.failure ?? error?.code ?? error?.name ?? 'unknown';
    failureKinds[kind] = (failureKinds[kind] ?? 0) + 1;
  },
};

const results = await new Promise<Result[]>((resolve, reject) => {
  worker.on('error', reject);
  worker.on('message', (message: { type: string; port?: number; results?: Result[] }) => {
    void (async () => {
      if (message.type === 'stub') {
        const env = loadEnv({
          PSEUDONYM_MODEL: MODEL,
          PSEUDONYM_PROVIDER_BASE_URL: `http://127.0.0.1:${message.port}/v1`,
        });
        const app = buildServer({ ...serverConfig(env), logStream: discard }, chatProvider(env));
        await app.listen({ host: '127.0.0.1', port: 0 });
        const address = app.server.address();
        worker.postMessage({ port: typeof address === 'object' && address ? address.port : 0 });
        worker.once('exit', () => void app.close());
      } else if (message.type === 'begin') {
        loop.reset();
        worker.postMessage({});
      } else if (message.type === 'end') {
        worker.postMessage({ loop: { p99: loop.percentile(99) / 1e6, max: loop.max / 1e6 } });
      } else if (message.type === 'done') {
        resolve(message.results!);
      }
    })().catch(reject);
  });
});

const ms = (n: number): string => n.toFixed(2);
const rows = SCENARIOS.map((s, i) => {
  const r = results[i]!;
  return {
    size: s.label,
    bodyBytes: Buffer.byteLength(bodies[i]!),
    concurrency: s.concurrency,
    requests: s.requests,
    direct: r.direct,
    gateway: r.gateway,
    loop: r.loop,
  };
});

process.stdout.write(
  `${quick ? 'QUICK RUN: a check that the script works, not a measurement.\n' : ''}` +
    '| Size | Concurrency | Requests | Direct p50 / p99 ms | Gateway p50 / p99 ms | Gateway req/s | Event loop p99 / max ms | Failures |\n' +
    '| --- | --- | --- | --- | --- | --- | --- | --- |\n',
);
for (const row of rows) {
  process.stdout.write(
    `| ${row.size} | ${row.concurrency} | ${row.requests} | ${ms(row.direct.p50)} / ${ms(row.direct.p99)} | ` +
      `${ms(row.gateway.p50)} / ${ms(row.gateway.p99)} | ${row.gateway.perSecond.toFixed(0)} | ` +
      `${ms(row.loop.p99)} / ${ms(row.loop.max)} | ${row.direct.failures + row.gateway.failures} |\n`,
  );
}
for (const row of rows) {
  if (row.gateway.failures > 0) {
    process.stdout.write(
      `Gateway failures, ${row.size} at ${row.concurrency}: ${JSON.stringify(row.gateway.statuses)}\n`,
    );
  }
}
if (Object.keys(failureKinds).length > 0) {
  process.stdout.write(`Failure kinds in the gateway's log: ${JSON.stringify(failureKinds)}\n`);
}

if (out !== undefined) {
  writeFileSync(
    out,
    `${JSON.stringify(
      {
        measuredOn: new Date().toISOString().slice(0, 10),
        quick,
        node: process.version,
        cpu: cpus()[0]?.model ?? 'unknown',
        cores: cpus().length,
        memoryGiB: Math.round(totalmem() / 2 ** 30),
        rows,
      },
      null,
      2,
    )}\n`,
  );
}

await worker.terminate();
