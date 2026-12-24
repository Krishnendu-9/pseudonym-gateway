# Pseudonym

[![CI](https://github.com/Krishnendu-9/pseudonym-gateway/actions/workflows/ci.yml/badge.svg)](https://github.com/Krishnendu-9/pseudonym-gateway/actions/workflows/ci.yml)
[![Demo](https://img.shields.io/badge/demo-try%20it%20in%20your%20browser-0369a1)](https://krishnendu-9.github.io/pseudonym-gateway/)

**An OpenAI-compatible privacy gateway that pseudonymises the personal data it
detects before it reaches an LLM, and restores it in the reply.**

**Try it in your browser:** [krishnendu-9.github.io/pseudonym-gateway](https://krishnendu-9.github.io/pseudonym-gateway/) (runs on your machine, nothing is uploaded).

> **Status: complete (all eight phases). Not ready for production use:
> every figure here is measured on synthetic data.** Built and checked in
> CI: detection, the gateway (streamed and not), the evaluation, optional
> person names, two providers and a Docker image.

**Scope, in three lines:**

- **What it finds:** Indian identifiers (Aadhaar, PAN, IFSC, UPI, voter ID,
  passport) and universal ones (cards, emails, phone numbers, IP addresses,
  secrets, dates of birth), plus any long number nothing else claimed.
  Person names only with `PSEUDONYM_NAMES=true`. No detector for IBANs, US
  Social Security numbers or postal addresses
  ([known gaps](docs/detection.md#known-gaps)).
- **What it handles:** text chat, streamed or not. Tool calls, images and
  audio get a 400, and nothing is sent.
- **What it limits:** nothing per client unless
  `PSEUDONYM_RATE_LIMIT_PER_MINUTE` is set
  ([ADR-066](docs/decisions.md#adr-066)); behind a reverse proxy, limit
  there.

**Start here:** [the design on one page](docs/design.md), then
[a request's path through the code](docs/architecture.md).

---

## The idea in 30 seconds

Apps increasingly send user text (support tickets, emails, chat logs) to hosted
AI models. That text is full of personal data. Pseudonym sits between your app and
the AI provider:

```
Your app ──► Pseudonym ──► AI provider
                │               │
   detects personal data   sees a placeholder for
   swaps it for            each detected value,
   placeholders            the rest as written
                │               │
Your app ◄── Pseudonym ◄── AI answer
   real values restored in the answer
```

<img src="docs/images/demo.gif" alt="Terminal recording of three PowerShell commands. First, a chat request carrying a published test card number, an example.com email address, a documentation IP address and an IFSC code. Second, the answer through Pseudonym from a local Ollama model, with all four values restored. Third, the request body recorded on its way to Gemini on 2026-10-15, where the four values are [CARD_1], [EMAIL_1], [IP_1] and [IFSC_1].">

_The third command prints a recording ([`attempt-8`](test/fixtures/gemini-7b/attempt-8)); today's code redacts the same message to the same text, byte for byte._

**Person names are not detected unless you set `PSEUDONYM_NAMES=true`.**
The local name model is slow and takes some ordinary words for names, so
it is off by default ([Person names](docs/person-names.md)). The example
below uses the default.

**What the user sends:**

> Hi, I'm Krishnendu Ghosh (krishnendu@example.com). My card 4111 1111 1111 1111
> was charged twice. Can you help?

**What the AI provider receives, out of the box:**

> Hi, I'm Krishnendu Ghosh ([EMAIL_1]). My card [CARD_1] was charged twice. Can you help?

The email address and the card number are replaced. The name is sent as
written, because names are off.

**What the user gets back:**

> Sorry about that, Krishnendu Ghosh. I've flagged the duplicate charge on card
> 4111 1111 1111 1111 and we'll email krishnendu@example.com within 24 hours.

**With person names switched on** (`PSEUDONYM_NAMES=true`), the provider
receives:

> Hi, I'm [PERSON_1] ([EMAIL_1]). My card [CARD_1] was charged twice. Can you help?

Names are found by a local model and a name list: 501 of 612 names (81.8%)
in the generated set's name block and 41 of 45 in the held-out set (measured 2026-10-03
on an Intel Core i5-12450H). A name it misses is sent as written. It is
off by default because it is slow and takes some ordinary words for names
(see [Person names](docs/person-names.md)).

To adopt it, an app changes its API base URL and sets the model name to the one
Pseudonym is configured for. No other code changes.

_(The name in this example is the author's own; the email address is at
the reserved `example.com` domain, and 4111 1111 1111 1111 is a published
test card number. All other example data in this repo is synthetic. The
provider's view with names off and on, and the reply restored from a
scripted model answer, were produced by the gateway itself on
2026-12-24, names on with the model on that CPU.)_

## The promise

> Every personal value Pseudonym detects is replaced before the request leaves
> your network, and the answer the user receives still reads naturally. How much
> Pseudonym detects is measured and published, per data type.

That holds for the default policy. An operator can
[block a type or allow one](docs/user-manual.md#a-policy-per-type-2026-12-01-adr-057):
a request with a blocked type is refused and nothing is sent, and an
allowed type or value is sent as written.

No detector catches everything, so this project doesn't claim to. Instead, it
proves that everything it detects is replaced, and it publishes measured
detection rates instead of marketing numbers.

## Results, in short

Measured by `npm run eval` on 2026-10-06, and compared with
`eval/baseline.json` on every push. Quote the held-out set: it was
drafted with AI assistance in a separate session that did not write the
detectors, then reviewed by the author, and it is never used for tuning.
The generated set and the detectors share an author.

| Default settings (person names off)                  | Generated set, 500 main cases | Held-out set, 76 cases |
| ---------------------------------------------------- | ----------------------------- | ---------------------- |
| Personal values other than names, not fully redacted | 45 of 1,530                   | 8 of 73                |
| Person names, not redacted                           | 153 of 153                    | 45 of 45               |

Read the held-out column as a rough guide: with 73 values, the 95%
interval for the share of them not fully redacted is 5.6% to 20.2%
(Wilson score, [ADR-064](docs/decisions.md#adr-064)).

**Against Microsoft Presidio** (measured 2026-12-24,
[all three tables](docs/results.md#compared-with-microsoft-presidio)): on
the generated set, Pseudonym redacts 88.2% of values with names off,
against 64.2% for Presidio's best setup. On ai4privacy, a public English
dataset neither project wrote, Presidio redacts more: 91.3% with its
default setup, against 79.5% for Pseudonym with names on, mostly because
of dates of birth and account numbers. Pseudonym over-redacts far less on
all three datasets.

Names are off by default because they failed the speed and
false-positive limits set before measuring; how many they find when
switched on is in [The idea in 30 seconds](#the-idea-in-30-seconds). Per
type, with recall, precision, the hard layouts measured one at a time and
what the model does with placeholders: [Measured results](docs/results.md).

## How it works

The path of one request, with the module and the decision behind each
step: [Architecture](docs/architecture.md). The design on one page,
with the alternatives rejected: [Design](docs/design.md).

- **Stateless and deterministic.** Chat APIs resend the whole history on
  every request, so Pseudonym redacts all of it again each time: values
  are numbered by first appearance, and the same value always gets the
  same placeholder. Nothing is stored between requests; the mapping lives
  for one request ([ADR-012](docs/decisions.md#adr-012),
  [ADR-013](docs/decisions.md#adr-013)).
- **Validators, not just patterns.** Verhoeff for Aadhaar, Luhn and
  issuer prefixes for cards, libphonenumber for phones, lists of bank
  codes and UPI handles, a hand-written IP parser, known secret formats.
  A keyword nearby decides a borderline match, a fixed rule decides
  overlaps, and any number of nine or more digits that nothing else
  claimed is redacted anyway. Every type and how it is checked:
  [Detection](docs/detection.md).
- **Unicode-hardened, replaced in the original.** Detection runs on
  normalised text (digits in any script made ASCII, invisible characters
  removed), and an offset map carries every match back, so a value split
  by zero-width spaces is replaced whole in what is actually sent
  ([ADR-007](docs/decisions.md#adr-007)).
- **Tolerant, careful restoration.** A model may write `EMAIL_1` or
  `[email_1]` for `[EMAIL_1]`; restoration reads those forms, but only
  for placeholders this request created. It does not restore inside URLs,
  markdown links or HTML attributes, which blocks a known image-URL
  exfiltration trick and nothing broader: it is not a defence against
  prompt injection ([ADR-013](docs/decisions.md#adr-013),
  [ADR-018](docs/decisions.md#adr-018)).
- **Streaming.** A placeholder split across chunks (`[CAR` + `D_1]`) is
  restored correctly, holding back at most 16 characters and only while
  the text could still become a placeholder. A whole answer goes through
  the same restorer, so the two paths cannot drift apart
  ([ADR-018](docs/decisions.md#adr-018),
  [ADR-019](docs/decisions.md#adr-019)).
- **Refuse rather than leak.** Every request field is on an allowlist;
  anything else gets a 4xx and is never forwarded. With names on, a
  request whose names cannot be found gets a 503 rather than being sent
  without them ([ADR-014](docs/decisions.md#adr-014),
  [ADR-037](docs/decisions.md#adr-037)).
- **Detection off the event loop.** Each text is analysed in a pool of
  worker threads behind a bounded queue, so large requests cannot stall
  the gateway; a full queue gets a 503, and nothing is sent
  ([ADR-061](docs/decisions.md#adr-061)). Measured on 2026-12-20 on an
  Intel i5-12450H with Node 22, 16 clients each sending 240 KiB: 0 of 200
  requests failed and the event loop's p99 was 25 ms, against 75 to 86
  failures and a 10.2 s stall without the pool
  ([what the gateway costs a request](docs/results.md#what-the-gateway-itself-costs-a-request)).
- **The compiler guards the boundary.** Provider adapters accept only
  `RedactedText`, a branded string type that the redaction step returns,
  so text that skipped redaction cannot reach a provider without a type
  error ([redact.ts](src/redaction/redact.ts)).
- **Placeholder instruction.** Off by default (`PSEUDONYM_PLACEHOLDER_INSTRUCTION`):
  asking the model to copy placeholders exactly did not help on the demo
  model ([measured](docs/results.md#what-a-real-model-does-with-placeholders);
  [ADR-017](docs/decisions.md#adr-017)).

## How it is proven

- **No-leak tests**, streaming and non-streaming: seeded histories full of
  planted values go through the real gateway to a recording mock
  provider, and none may arrive in any form.
- **Canary tests:** every error path is forced, before and during a
  stream; no planted value, and not the provider's own API key, may
  appear in any response, log line or error.
- **Property-based streaming tests:** any way of cutting a streamed answer
  gives exactly the same result as restoring it whole.
- **Shown able to fail:** each of those fails when one detector or check
  is switched off at a time, and the mutation lists in `scripts/mutations/`
  record which deliberate breakages the tests catch
  ([testing guide](docs/testing-guide.md)).
- **An evaluation in CI** on two datasets, one of them blind, which fails
  if any count moves from the recorded baseline, better or worse
  ([Measured results](docs/results.md)).
- **Real providers:** runs against a real Ollama and Gemini's endpoint,
  recorded and replayed in the tests
  ([details](docs/results.md#real-providers)).
- **Checked by GitHub as well:** CodeQL code scanning, Dependabot and
  secret scanning, with no open alert on 2026-12-24; the first CodeQL
  scan found a weak test, now fixed
  ([details](docs/running.md#githubs-own-security-checks)).

## A five-minute tour of the code

| Read                                                                                       | For                                                                                   |
| ------------------------------------------------------------------------------------------ | ------------------------------------------------------------------------------------- |
| [`src/gateway/server.ts`](src/gateway/server.ts)                                           | A request's whole life in one route handler                                           |
| [`src/redaction/redact.ts`](src/redaction/redact.ts)                                       | One pass over a message: typed placeholders kept as literals, detections replaced     |
| [`src/detection/normalise.ts`](src/detection/normalise.ts)                                 | Normalising for detection while keeping an offset map back to the original text       |
| [`src/redaction/restore.ts`](src/redaction/restore.ts)                                     | `StreamRestorer`: a bounded lookahead, one implementation for streamed and whole text |
| [`src/redaction/unsafe-regions.ts`](src/redaction/unsafe-regions.ts)                       | Where restoration is withheld: URLs, links, attributes                                |
| [`test/integration/no-leak.test.ts`](test/integration/no-leak.test.ts)                     | The promise, as a test                                                                |
| [`test/unit/redaction/stream-restore.test.ts`](test/unit/redaction/stream-restore.test.ts) | The streaming property tests                                                          |

## Quick start

**To try it without installing anything:** [the demo
page](https://krishnendu-9.github.io/pseudonym-gateway/) runs the real
detection, redaction and restoration code in your browser, with a stub in
place of a model; nothing you type leaves the page
([ADR-063](docs/decisions.md#adr-063)). It shows the redaction code, not
the gateway around it.

**To see the gateway without a model:** `npm install`, then `npm run playground`,
and open http://127.0.0.1:4000/. A page sends a message through the real
gateway to a stub provider and shows, side by side, what you sent, what
the provider saw, what it answered and what came back. It can also show
loose rewrites, an image-URL injection attempt and a split stream
([ADR-059](docs/decisions.md#adr-059)).

To use it with a model, you need Node.js 22.20+ (or Docker) and either
[Ollama](https://ollama.com) with the demo model pulled
(`ollama pull qwen3:4b-instruct-2507-q4_K_M`, a 4B instruct model that runs
on a CPU) or a Gemini API key.

```bash
npm install
cp .env.example .env    # PSEUDONYM_MODEL is the demo model
npm run dev             # gateway on http://127.0.0.1:3000/v1
npm test                # the tests need no model
```

Point your OpenAI client at `http://127.0.0.1:3000/v1` and use the model
name in `PSEUDONYM_MODEL`. On Linux, `npm run dev` refuses to start until
you set `PSEUDONYM_DISABLE_HARDENING=true` in your own `.env`, never in
production. Docker, Gemini, every setting and every start-up message:
[Running Pseudonym](docs/running.md).

## What it accepts

Text chat messages (system, user and assistant roles), streamed or not,
on `POST /v1/chat/completions`. Everything else is **refused with a 4xx,
never forwarded unredacted**: tool and function calls, images, audio and
files, a message `name`, other endpoints, a model other than the
configured one, and any request field Pseudonym does not know. The full
list, the size limits and how provider errors reach the client:
[Unsupported input](docs/running.md#unsupported-input).

## Threat model (summary)

**Protects against:** the AI provider seeing the personal values
Pseudonym detects, and provider-side logging or training on them.

**Does not protect against:**

- values the detectors miss: with names off (the default) every person's
  name, with them on the names the model and the list miss, and the gaps
  listed in [Detection](docs/detection.md#known-gaps);
- anything your application logs before calling Pseudonym;
- a compromised Pseudonym host: the mapping is in memory, unencrypted, for
  the life of one request;
- prompt injection that manipulates answers (only the URL-exfiltration
  path is mitigated);
- unsupported content types, if their rejection is bypassed.

Set `PSEUDONYM_GATEWAY_TOKEN` to require a bearer token from every
client. Without one, the gateway starts only on a loopback address
(`PSEUDONYM_ALLOW_NO_TOKEN=true` overrides that). Off loopback, put TLS
in front of it. Under Gemini's free-tier terms Google uses what it
receives, and human reviewers may read it; Pseudonym narrows that
exposure, it does not remove it.

**Disclosed: a dependency's telemetry.** ONNX Runtime, which runs the
optional name model, sends usage telemetry to Microsoft by default: the
CPU model, a device ID and model file metadata, never request text.
Pseudonym loads it only with names on, forces it off in the Linux
container, and says so at start-up on Windows, where it cannot be turned
off. One run on 2026-10-07, in a different image, probably uploaded one
session's events.

Every entry in full: [Threat model](docs/threat-model.md).

## Documentation

- [Design](docs/design.md): the design on one page: goals, the main
  decisions, what was rejected and why, and the weak points. Start here.
- [Architecture](docs/architecture.md): a request's path through the
  gateway, the module map, and where each guarantee is enforced and
  tested.
- [Measured results](docs/results.md): every table, both datasets, the
  model measurement and the choice of name detector;
  [notes](docs/results-notes.md) on reading them.
- [Detection](docs/detection.md): every type, its rule, its cost in
  ordinary text, and every known gap.
- [Threat model](docs/threat-model.md): what is and is not protected, in
  full.
- [Running Pseudonym](docs/running.md): locally, with Gemini, in Docker;
  what it refuses; what CI and GitHub's security checks cover.
- [Person names](docs/person-names.md): what they cost, install, licence,
  and which CPUs reproduce the figures.
- [User manual](docs/user-manual.md): every setting and start-up message.
- [Testing guide](docs/testing-guide.md): how every part is tested, with
  the mutation checks that show the tests can fail.
- [Decision record](docs/decisions.md) and [bug log](docs/bug-log.md):
  every design decision as an ADR, and every real bug with its root cause
  and the test that now guards it.
- [Security policy](SECURITY.md): how to report a problem, and how the
  repository checks itself.

## Tech stack

TypeScript (strict) · Node.js 22 · Fastify (with its Pino logger) · Zod ·
libphonenumber-js (phone validation) · Vitest · fast-check · ESLint · Prettier.
The provider is called with Node's built-in `fetch`. Person names, an
optional dependency loaded only with names on: ONNX Runtime
(`onnxruntime-node`) and `@huggingface/tokenizers`.

## License

[MIT](LICENSE). Material by others copied into this repository, the IFSC
bank codes from Razorpay's dataset, keeps its own notice:
[THIRD-PARTY-NOTICES.md](THIRD-PARTY-NOTICES.md).
