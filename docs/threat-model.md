# Threat model

What Pseudonym protects against, what it does not, and why. The README
keeps a summary. The first three sections moved here from the README on
2026-12-01 so that the README stays short
([ADR-055](decisions.md#adr-055)); the rest moved on 2026-10-14, except
"Restoration safety: known gaps", written here on 2026-10-16. The text is
the README's as it stood then; only its links, and a word where "above" no
longer pointed at the right thing, were changed. The decision behind each
part, and what was measured for it, is in the
[decision record](decisions.md).

## What it protects against, and what it does not

**Protects against:** the AI provider seeing detected personal values, and
provider-side logging or training on them.

**Does not protect against:** values the detectors miss (today that includes
every person's name with names off, the default, and with names on the names the model and the list miss: 111 of 612 on the generated set, 4 of 45 on the held-out one (2026-10-03, [ADR-035](decisions.md#adr-035)), an IFSC code with an unknown bank code and no keyword nearby, any secret with neither a known format
nor a keyword directly before it, a UPI ID at an unknown handle with no
keyword nearby, a passport number, voter ID or date of birth with no
keyword nearby, a number split across two messages, an IP address inside a host name, the part of an email
address before a `/`, `=` or `?` in its local part, a secret after a
credential word and a placeholder-shaped text with a space in it, numbers
written as words or with letters for digits, postal addresses and vehicle
numbers);
anything your application
logs before
calling Pseudonym; a compromised Pseudonym host; prompt injection that
manipulates answers (only the URL-exfiltration path is mitigated);
unsupported content types, if the rejection of them is bypassed. The
URL-exfiltration mitigation has known gaps, all in plain text that no
client fetches on its own:
[Restoration safety: known gaps](#restoration-safety-known-gaps).

**Google's free tier.** Gemini's API terms for the Unpaid Services say that
Google uses the content submitted "to provide, improve, and develop Google
products" and that "human reviewers may read, annotate, and process your
API input and output" (terms last modified 2026-04-28, read 2026-10-07),
and they ask: "Do not submit sensitive, confidential, or personal
information to the Unpaid Services" (as read on 2026-10-11). Pseudonym
narrows that exposure to the values it detects; it does not remove it.
In the generated main cases with names off, the default, 198 of 1,683
labelled personal values are sent as written: all 153 person names, and
45 of the other 1,530 values ([Measured results](results.md#the-evaluation), 2026-10-06). In
the held-out set, 8 of the 73 values other than names (10.9%) are not
redacted at all, in the same block. That
gap is why the figures are published, per type, rather than a claim that
nothing personal leaves. Names are off by default because they failed the
speed and false-positive limits set before measuring, not because the gap
is small: with them off, every name goes to Google as written. An operator
using the free tier either switches them on, with their measured cost and
the names they still miss, or accepts that every name is sent
([ADR-035](decisions.md#adr-035),
[ADR-040](decisions.md#adr-040),
[ADR-041](decisions.md#adr-041)).

## Who can call it

**Who can call it.** Without a token the gateway authenticates no one: anyone
who can reach its port sends requests with the provider's key, using the
operator's quota, and with names on can fill the name queue. They cannot
read another request's values (the mapping lives for one request). Set
`PSEUDONYM_GATEWAY_TOKEN` and every chat request must carry
`Authorization: Bearer <token>`, which is what an OpenAI client sends as
its `apiKey`; one without it gets a 401 before its body is read. It is one
token shared by every client, not per-client keys, and over plain HTTP it
travels in clear: off loopback, put TLS in front. Without a token, on an
address other machines may reach, the gateway refuses to start unless
`PSEUDONYM_ALLOW_NO_TOKEN=true` asks for it, and then says so
([ADR-052](decisions.md#adr-052) and its amendment).

## The policy: blocked and allowed types

Everything above assumes the default policy, which redacts every detected
type. An operator can change it ([ADR-057](decisions.md#adr-057)):

- **Allowed types and values are outside the promise.** They are sent as
  written, by the operator's choice. Allowing one type is not meant to
  let another through: another type's detection over an allowed value
  still wins, and a long number inside an allowed value with letters in
  it is still redacted. A no-leak test checks exactly that, once per
  allowed type (`no-leak-policy.test.ts`, since 2026-12-18). A value of
  another type that the detectors miss inside an allowed value is sent
  with it, as it would be anywhere else.
- **A block is only as good as detection.** A blocked type that the
  detectors miss is sent, redacted or not, exactly as without the
  policy: blocking adds no detection. A false positive refuses a request
  that held no such value.
- **A refusal tells the client which types were found.** The client sent
  the text, so it learns nothing it did not have, but anything that sees
  the 422 (a proxy, the client's own logs) learns that a value of that
  type was in the request.

## Metrics

Off by default ([ADR-058](decisions.md#adr-058)). With
`PSEUDONYM_METRICS=true`, `GET /metrics` holds counts and timings only:
no value, and no label taken from a request. It is still a side channel.
On a quiet gateway, a count per type that moves by one at a known time
can say that a request held, say, an Aadhaar number, and the timings say
roughly how long it was. So it is behind the client token when one is
set, and the gateway warns at start-up when anyone who can reach the
port could read it.

## What the logs contain

Logs contain the method, route, status and timing of each request, never a
body, a URL or an error message. Two kinds of line add numbers and nothing
else: an empty answer from the provider (one line each), and fields the
provider sent that Pseudonym drops. For Gemini's `extra_content` that is
how many there were and each thought signature's length, never the
signature itself ([ADR-041](decisions.md#adr-041), section 15). A
request the policy refuses is logged with the names of the blocked types
found, never a value ([ADR-057](decisions.md#adr-057)).

## Inside Pseudonym

**Inside Pseudonym:** the mapping from placeholders back to real values
exists only in memory for one request, and is never logged, stored or put in
an error. It is not encrypted (the key would sit in the same process), and
JavaScript strings cannot be reliably wiped, so someone who can read the
process's memory can read values ([ADR-012](decisions.md#adr-012)).
On every start, Pseudonym refuses to start if the debugger, heap snapshots
or diagnostic reports could be switched on, or, on Linux, if core dumps are
enabled or `--disable-sigusr1` is missing. Only
`PSEUDONYM_DISABLE_HARDENING=true` turns that check off, and Pseudonym then
says so on every start. `NODE_ENV` does not affect it: a development
`.env`, which says `NODE_ENV=development`, used to switch it off silently
([ADR-047](decisions.md#adr-047)). It cannot stop a host that pipes
core dumps to a handler (the kernel then ignores the limit; Pseudonym
warns), and it can verify none of this on Windows or macOS. Production
means Linux ([ADR-016](decisions.md#adr-016)).

## In a container

**In a container,** the loopback default does not protect anything. The
image listens on `0.0.0.0`, because inside a container `127.0.0.1` cannot
be reached from outside it. Who can reach the gateway is then decided by
the network in front of it: the Docker networks the container is on, and
which ports are published on which host interface. The compose file
publishes on the host's loopback only
([ADR-046](decisions.md#adr-046)).

## Restoration safety: known gaps

Written for this page on 2026-10-16 (ADR-049), not moved from the README.
Restoration safety leaves a placeholder unrestored inside a URL, a markdown
link or image target, or an HTML attribute value, so that the user's own
client never fetches a real value when it renders an answer
([ADR-013](decisions.md#adr-013), [ADR-018](decisions.md#adr-018)). It is
pattern matching, not a parser. In these shapes the placeholder is still
restored. Each one was re-derived from the code on 2026-10-16 and is pinned
by a negative test that runs through restoration end to end; a test also
checks that this page names each one:

- **a bare host with a query and no path:** `a.example?d=[AADHAAR_1]` in
  plain text, with no scheme and no "/";
- **a bare IP address with no scheme:** `203.0.113.9/?d=[AADHAAR_1]` in
  plain text;
- **an unquoted HTML attribute that is not a full URL:**
  `<img src=a.example?d=[AADHAAR_1]>`. An unquoted value is covered only
  when it is a URL with a scheme, and this one is relative to the client's
  own site;
- **a value glued to the end of a bare host's last label:**
  `a.example-[AADHAAR_1]/p` in plain text. A value followed by "." and a
  label is held back by the host rule, so `x-[AADHAAR_1].example/p` is not
  a gap.

No client fetches any of these on its own: a user would have to click a
linkified one. What restoration safety costs the other way, placeholders
it leaves unrestored by design, is a separate list:
[Known costs of restoration safety](results-notes.md#known-costs-of-restoration-safety).

## A dependency's telemetry

**Disclosed: a dependency's telemetry (found 2026-10-10).** ONNX Runtime
1.30.0, the library that runs the person-name model, sends usage telemetry
to Microsoft by default. Pseudonym loads it only with names on; with names
off it is never loaded.

**What ships does not send it.** The shipped artifact is the Linux
container. There, telemetry is forced off in code and proven off by a
negative control. The exposure is the development environment on Windows,
not the product.

- **What it sends:** the CPU model, a device ID, and for each model it
  loads the model's file name, hashes and metadata. It does not send
  request text.
- **How it was found:** while testing the Docker image, by a line in the
  container's log, then confirmed in ONNX Runtime's source.

**Linux: a bug, fixed.** Out of the box, the runtime's own client queues
the events on disk and sends them to `mobile.events.data.microsoft.com`.
Since 2026-10-10 Pseudonym forces it off in code before the model loads,
whatever the environment says.

- **Shown by a negative control, not asserted:** in the shipped image,
  with the switch set back to "on" from outside, the runtime wrote nothing.
  The shipped image built before the fix wrote a device ID and a queue of
  unsent events.
- **The shipped image could not have uploaded, even with telemetry on.** It
  is built on `node:22.23.3-bookworm-slim`, which has no `ca-certificates`.
  None of the six certificate files the runtime looks for is present, and
  `SSL_CERT_FILE` is unset. The queued events were observed; an upload was
  not, and could not have happened. (Checked 2026-10-10 on the built
  image.)
- **What was probably sent and cannot be undone: the Phase 6c run, not the
  shipped image.** That run (2026-10-07) used a different image, the full
  `node:22.23.3-bookworm` at the digest recorded in ADR-036. That image
  carries `ca-certificates` (version 20250419~deb12u1, checked 2026-10-10
  on that same digest), and the run set no CI variable. It ran names, and
  so **probably uploaded one session's events**. That cannot be verified or
  taken back.
- **GitHub's runners had telemetry off:** the runtime turns it off itself
  when it sees a CI variable.

**Windows: a platform limitation, not fixable from Pseudonym.** At ONNX
Runtime 1.30.0, the Windows build ignores the off switch. The only other
off switch is a C API call that the Node binding does not expose.

- **Where the events go:** the runtime hands them to Windows' own
  diagnostic pipeline, which uploads according to the machine's
  diagnostic-data setting.
- **Shown at start-up:** with names on, Pseudonym prints one line on
  Windows saying this cannot be turned off, and pointing here.
- **An operator's options:** keep names off (the runtime is then never
  loaded); run the Linux container; or set Windows' own diagnostic-data
  setting as low as the edition allows. Whether Windows' lowest available
  setting (Required, on Home) leaves these events out is not established.
- **Unobserved, and resting on inference.** The DLL registers Microsoft's
  telemetry provider, and the source says it is on by default, but no
  telemetry event has been observed firing on Windows. Watching for them
  needs an elevated trace (the testing guide has the `logman` commands).
  That check is the maintainer's to run, and this entry stays marked
  unobserved until it is.

([ADR-046](decisions.md#adr-046), item 8 and amendments A and D.)

(The start-up line points to the README's threat model, entry
"Disclosed: a dependency's telemetry", which summarises this and links
here.)
