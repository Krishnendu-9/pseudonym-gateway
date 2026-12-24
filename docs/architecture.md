# Architecture

One page: what happens to a request, which module does each part, and
where each guarantee is enforced and tested. Written on 2026-11-30. The
reasons behind each part are in the [decision record](decisions.md); this
page links the ADR for each.

## A request's life

```
client ──► POST /v1/chat/completions
             │
             ├─ 1. client token, if set (onRequest, before the body is read)   ADR-052
             ├─ 2. JSON body, application/json only, 256 KiB by default       ADR-015
             ├─ 3. allowlist: every field redacted, forwarded, dropped or 400  ADR-014
             ├─ 4. model check; fields the provider was measured refusing      ADR-041
             ├─ 5. names on: person names found in a worker thread, or 503     ADR-036/037
             ├─ 6. one PlaceholderMapping for this request
             ├─ 7. every message, then `stop`, analysed in a worker thread
             │       (full queue or deadline ─► 503, nothing sent)             ADR-061
             │       normalise ─► detectors ─► overlap rules ─► widen ─► safety net
             │     then, on the main thread, redacted into the mapping:
             │       ─► replace in the original text                           ADR-003/007/010/011
             ├─ 8. policy: a blocked type found anywhere ─► 422, nothing sent;
             │       allowed types and values left as written                  ADR-057
             │
             ▼
           provider (Ollama or Gemini, OpenAI-compatible; placeholders only)  ADR-041
             │
             ▼
             ├─ 9. answer read under a size cap; extra fields dropped          ADR-020
             ├─ 10. placeholders restored, except in URLs, links, attributes  ADR-013/018
             │       (streamed: held back only while a placeholder could
             │        still be forming, at most 16 characters)                 ADR-019
             ├─ 11. response built field by field, in OpenAI's shape
             └─ 12. the mapping goes out of scope; nothing is stored           ADR-012
client ◄──
```

Every failure along the way becomes fixed text in OpenAI's error shape; no
error, log line or response carries a request value (`gateway/errors.ts`,
`gateway/logging.ts`).

## Module map (`src/`)

| Folder or file | What it holds                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                  |
| -------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `main.ts`      | Wiring only: read configuration, run the start-up guard, start names if on, listen, drain on a stop signal. The one file not under coverage.                                                                                                                                                                                                                                                                                                                                                                                                                                                                   |
| `config/`      | `env.ts` parses and validates every variable (errors name the variable, never the value); `wiring.ts` turns the parsed configuration into each part's settings and the start-up warnings.                                                                                                                                                                                                                                                                                                                                                                                                                      |
| `hardening.ts` | The start-up guard: no debugger, heap snapshot or core dump (ADR-016, ADR-047).                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                |
| `shutdown.ts`  | The drain on `SIGTERM`/`SIGINT`, with its 8 s deadline (ADR-053).                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                              |
| `gateway/`     | The HTTP layer. `server.ts` (the route, steps 1 to 12), `schema.ts` (the allowlist), `client-token.ts`, `metrics.ts` (opt-in counts and timings, ADR-058), `refusals.ts` (option 3), `redact-request.ts` (one mapping, texts in order), `stream.ts` (server-sent events out), `errors.ts`, `logging.ts`, `instruction.ts` (the optional placeholder instruction, off by default), `detection-pool.ts` (the worker threads that run detection, their queue and deadline, ADR-061), and the names machinery: `names.ts` (queue, timeout, fail closed), `name-worker.ts`, `name-model.ts` (pinned files, hashes). |
| `providers/`   | `openai-compatible.ts`: the one adapter (request built field by field, size caps, timeouts, the stream contract, redirects refused). `ollama.ts` and `gemini.ts` are profiles: data, from measurements only. `sse.ts` is a hand-written server-sent-events parser; `body.ts` the capped reader.                                                                                                                                                                                                                                                                                                                |
| `redaction/`   | `redact.ts` (one message into the mapping: literals, detections, reserved indices), `mapping.ts`, `placeholder.ts` (the `[TYPE_N]` format, index at most 9999), `variants.ts` (the one grammar that detection of typed placeholders and restoration share), `restore.ts` (whole and streamed), `unsafe-regions.ts` (where restoration is withheld), `policy.ts` (blocked and allowed types and values, ADR-057).                                                                                                                                                                                               |
| `detection/`   | `detect.ts` runs the pipeline. `normalise.ts` (NFKC, every Unicode digit to ASCII, invisible characters out, with an offset map back), one file per detector, `overlap.ts` and `resolve.ts` (ADR-003, ADR-029), `number.ts` (the 9+-digit safety net), `context.ts` (keywords). `names/` holds the request-time name logic.                                                                                                                                                                                                                                                                                    |
| `synthetic/`   | Seeded generators for test and evaluation data, and the Wikidata name list. The request path uses only that list, and only the half the evaluation does not use (`detection/names/gazetteer.ts`, ADR-035).                                                                                                                                                                                                                                                                                                                                                                                                     |

Outside `src/`: `eval/` is the evaluation (datasets, scoring, the
baseline CI compares against); `scripts/` holds measurement, mutation and
maintenance scripts, and the local playground (`npm run playground`, the
real gateway against a stub, ADR-059); `test/` holds unit, integration and timing tests.

## Where each guarantee is enforced

| Guarantee                                                                           | Enforced by                                                                                                                          | Shown by                                                                                                                                |
| ----------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------ | --------------------------------------------------------------------------------------------------------------------------------------- |
| Every detected value is replaced before the request leaves (default policy)         | `redactRequest` redacts every text; provider messages are typed `RedactedText`, which only `applyAnalysis` makes, on the main thread | `test/integration/no-leak.test.ts` (and its streaming block)                                                                            |
| Unsupported input is refused, never forwarded                                       | `schema.ts`: an allowlist, unknown fields rejected                                                                                   | `test/unit/gateway/schema.test.ts`                                                                                                      |
| No value in a response, log line or error                                           | fixed error text (`errors.ts`); log serializers keep method, route, status and timing only (`logging.ts`)                            | `test/integration/canary.test.ts`                                                                                                       |
| The same value gets the same placeholder; earlier placeholders never change         | one mapping per request, numbered by first appearance                                                                                | `test/unit/redaction/round-trip.test.ts`                                                                                                |
| A real value is never restored where a client would fetch it                        | `unsafe-regions.ts`, on by default                                                                                                   | `test/unit/redaction/unsafe-regions.test.ts`, `restore.test.ts`                                                                         |
| A streamed answer restores exactly as the whole answer would                        | `StreamRestorer`, holding back at most 16 characters                                                                                 | `test/unit/redaction/stream-restore.test.ts` (property tests)                                                                           |
| With a type blocked, a request holding one is never sent                            | `redactRequest` checks every text, then refuses (422) before the provider                                                            | `test/integration/policy.test.ts`                                                                                                       |
| Allowing a type never sends a value of another type                                 | `detect()` keeps allowed candidates out of overlap resolution; the safety net still reads inside an allowed value with letters       | `test/integration/no-leak-policy.test.ts` (once per allowed type, and nested values)                                                    |
| With names on, a request is never sent without its names                            | `names.ts`: queue, timeout and crash all give 503                                                                                    | `test/unit/gateway/names.test.ts`, `test/integration/names.test.ts`                                                                     |
| The worker threads find exactly what the event loop would, and overload never sends | `analyseMessage()` is the one analysis both paths run; the pool refuses (503) on a full queue, a deadline or a crash                 | `test/integration/detection-pool.test.ts` (every no-leak history, both ways, byte for byte), `test/unit/gateway/detection-pool.test.ts` |
| A burst of large requests does not stall the event loop                             | detection runs in the pool (ADR-061)                                                                                                 | `test/integration/detection-pool.timing.test.ts` (bug-log 79)                                                                           |
| Only the configured provider address gets the request                               | `redirect: 'error'` in the adapter                                                                                                   | `test/unit/providers/ollama.test.ts`, "a redirect is never followed"                                                                    |
| Metrics hold counts and timings, never a value                                      | labels only from the code's own lists (`metrics.ts`); off unless switched on, behind the token                                       | `test/integration/metrics.test.ts`, "never holds a value"                                                                               |
| With a token set, no request is served without it                                   | the route's `onRequest` hook                                                                                                         | `test/integration/client-token.test.ts`                                                                                                 |
| Off loopback, it does not start without a token (unless told to)                    | `clientTokenRefusal()` in `config/wiring.ts`, called by `main.ts` before listening (ADR-052 amendment)                               | `test/unit/config/wiring.test.ts`; the Docker smoke test's refusal check                                                                |
| How much is detected is measured, per type                                          | `eval/`: two datasets, counts compared with `eval/baseline.json` in CI                                                               | `npm run eval`; [Measured results](results.md)                                                                                          |
| The tests can fail                                                                  | mutation lists in `scripts/mutations/`, run by `scripts/mutate.ts`                                                                   | the [testing guide](testing-guide.md)                                                                                                   |

What is not guaranteed, and why: [the threat model](threat-model.md), and
the README's summary of it.
