# Running Pseudonym

How to run it locally, with Gemini, and in Docker; what it accepts and
refuses; and what CI checks. Moved here from the README on 2026-12-01 so
that the README stays short ([ADR-055](decisions.md#adr-055)). The text is
the README's as it stood then; only its links, and a word where "above" or
"below" no longer pointed at the right thing, were changed. Every setting
and every start-up message: the [user manual](user-manual.md).

## Running locally

Requires Node.js 22.20+ and, to actually talk to a model, either
[Ollama](https://ollama.com) with a model pulled or a Gemini API key
([below](#gemini-instead-of-ollama)). The demo model, a 4B
instruct model that runs on a CPU, is
`ollama pull qwen3:4b-instruct-2507-q4_K_M` (already set in
`.env.example`). The tests do not need Ollama.

```bash
npm install
npm test               # run the test suite (the timing tests last)
npm run test:coverage  # coverage, without the timing tests
npm run test:timing    # only the timing tests
npm run test:names     # person-name tests on the real model (needs npm run fetch:model)
npm run eval:names     # names through the gateway, against the published figures (needs the model)
npm run lint           # lint
npm run typecheck      # type-check

cp .env.example .env    # PSEUDONYM_MODEL is the demo model; change it to use another
npm run dev             # gateway on http://127.0.0.1:3000/v1
```

The start-up guard runs on every start. On Windows and macOS it only
warns. On Linux `npm run dev` refuses to start, because it does not pass
`--disable-sigusr1`, until you set `PSEUDONYM_DISABLE_HARDENING=true` in
your own `.env` (never in production;
[ADR-047](decisions.md#adr-047)).

`npm install` also installs the person-name runtime, an optional
dependency of about 303 MB (on Windows x64, measured 2026-10-07) that is
never loaded with names off. To run the
built gateway without it, install with `npm ci --omit=optional --omit=dev`
(after `npm run build`). Keep the plain install for development:
`--omit=optional` also removes the platform binaries of the development
tools, and esbuild's install script then downloads its binary outside the
lockfile, where no integrity hash checks it (the tests not starting is
only the symptom; [ADR-036](decisions.md#adr-036), step 4a).

The timing tests check that detection and restoration take linear time:
each times the same work on an input and on one four times as long, and
fails if the time grows 8 times or more (linear code grows about 4
times, quadratic about 16). Three tests of the machine sampler, which wait
on the operating system's real process listing, run with them (since
2026-11-04). They run after the other tests and need the
machine mostly to themselves; how often they fail when they do not, and
what a failure prints:
[testing guide](testing-guide.md#phase-5d-part-2--timing-tests-in-their-own-project-2026-10-02-adr-032-bug-logs-46-and-47)
([ADR-023](decisions.md#adr-023), [ADR-032](decisions.md#adr-032)).
Any test can also time out when the machine is short of memory (bug-log 57
in the [bug log](bug-log.md)): check free memory before a full run, as
the [testing guide](testing-guide.md) describes.

Point your OpenAI client at `http://127.0.0.1:3000/v1` and use the same model
name as `PSEUDONYM_MODEL`; requests naming any other model are rejected.
`.env.example` lists every setting (body and response limits, timeout,
restoration safety, the placeholder instruction). The timeout covers the
whole call when not streaming; when streaming it applies to each wait (for
the first chunk, then between chunks), so a long answer that keeps arriving
is never cut off by it. `GET /health` answers `{"status":"ok"}`; with
person names on it answers 503 `{"status":"unhealthy"}` while the name model
is held by a call past its timeout, and from a crash on, until the process
is restarted
([ADR-037](decisions.md#adr-037)).

### Gemini instead of Ollama

Set `PSEUDONYM_PROVIDER=gemini`, `PSEUDONYM_PROVIDER_API_KEY` and
`PSEUDONYM_MODEL` (for example `gemini-3.5-flash-lite`, the model whose
refusals were measured). The key is required: without it Pseudonym refuses
to start. The base URL defaults to
`https://generativelanguage.googleapis.com/v1beta/openai/`. Google calls
this OpenAI-compatible endpoint "still in beta", and everything this project
says about Gemini was measured against that compatibility layer (2026-10-07
to 2026-10-10), not against OpenAI's own API, which this project does not
call because it costs money. Before sending anything, read
[Google's free-tier terms](threat-model.md#what-it-protects-against-and-what-it-does-not)
([ADR-041](decisions.md#adr-041)).

### Start-up messages

The common causes of a first run refusing to start:

- `Invalid environment variables: PSEUDONYM_MODEL`: it is unset; it has no default.
- `Invalid environment variables: PSEUDONYM_PROVIDER_API_KEY`: `PSEUDONYM_PROVIDER=gemini` with no key.
- `Invalid environment variables: PSEUDONYM_PROVIDER_BASE_URL`: a key is set and the base URL is plain `http://` to another machine.

This is not the complete list. The
[user manual](user-manual.md#start-up-messages) has every start-up
message with its cause: fourteen when counted on 2026-11-30, seven of
which refuse to start.

## Running in Docker

The [Dockerfile](../Dockerfile) builds a Debian slim image (Node 22.23.3,
pinned by digest) that runs the built gateway as an unprivileged user,
with the start-up guard on. Measured on 2026-10-10 (sizes rounded up),
it is 594 MB unpacked and a 201 MB download (Docker Desktop shows 795 MB,
counting both). About 305 MB unpacked and 115 MB of the download is the
person-name runtime. That is kept deliberately, so that names can be
switched on by mounting the model, without another image. With names off
the runtime is never loaded, and an image without it would be 290 MB
unpacked and an 86 MB download. The model
is never inside it ([ADR-046](decisions.md#adr-046), amendment B).

First set a client token in `.env`: `PSEUDONYM_GATEWAY_TOKEN=` followed
by at least 32 characters (`openssl rand -hex 16` makes one), and give it
to your client as its API key. A container listens on 0.0.0.0, and
without a token it refuses to start (ADR-052 amendment). On your own
machine, where the port is published on loopback only,
`PSEUDONYM_ALLOW_NO_TOKEN=true` instead starts it without one.

```bash
docker compose up --build    # gateway on http://127.0.0.1:3000/v1
```

[compose.yaml](../compose.yaml) reads `.env` and adds what the container
needs:

- the core dump limit at zero, without which the start-up guard refuses to
  start;
- Docker's init process, so a stop is a clean exit, not a kill after
  Docker's default of 10 s (the Compose file reference,
  `stop_grace_period`, read 2026-10-16);
- a read-only filesystem, no Linux capabilities, and no privilege
  escalation;
- the port published on the host's loopback only.

**Core dumps on the host.** The limit is the container's, but where a
crashing process's memory goes is the host's: if the host's
`/proc/sys/kernel/core_pattern` starts with `|`, the kernel hands it to
that program and the limit does not stop it. A dump of this process can
hold request text, so on such a host turn off the handler's storage of
dumps (for systemd-coredump, `Storage=none` in
`/etc/systemd/coredump.conf`). The start-up guard can only warn
([ADR-016](decisions.md#adr-016)).

In `.env`, point `PSEUDONYM_PROVIDER_BASE_URL` at an address the container
can reach. For an Ollama on the same machine that is
`http://host.docker.internal:11434/v1`, not `localhost`. If `.env` also
sets `PSEUDONYM_PROVIDER_API_KEY`, the gateway refuses to start with that
address: it is plain `http://` and not this machine
([start-up messages](user-manual.md#start-up-messages)). Do not paste
the output of `docker compose config`: it prints the API key from `.env`.

Without compose:

```bash
docker build -t pseudonym-gateway .
TOKEN=$(openssl rand -hex 16)   # the client sends it as its API key
docker run --init --ulimit core=0 --read-only --cap-drop ALL \
  --security-opt no-new-privileges -p 127.0.0.1:3000:3000 \
  -e PSEUDONYM_MODEL=qwen3:4b-instruct-2507-q4_K_M \
  -e PSEUDONYM_PROVIDER_BASE_URL=http://host.docker.internal:11434/v1 \
  -e PSEUDONYM_GATEWAY_TOKEN="$TOKEN" \
  pseudonym-gateway
```

With a key added (`-e PSEUDONYM_PROVIDER_API_KEY`, or an `--env-file`
that sets one), the gateway refuses to start with that base URL: it is
plain `http://` and not this machine
([start-up messages](user-manual.md#start-up-messages)).

**A development `.env` and `docker run --env-file`.** The `.env` made
from `.env.example` says `HOST=127.0.0.1`, which nothing outside the
container can reach. The compose file overrides it; `docker run` cannot,
so pass `-e HOST=0.0.0.0` after it. Its `NODE_ENV=development` no longer
matters: the guard is on unless `PSEUDONYM_DISABLE_HARDENING=true`
([ADR-047](decisions.md#adr-047)). Never give a container a `.env`
with that set.

**The network is the boundary.** The image sets `HOST=0.0.0.0`. The
loopback default protects a process on a host, not a container, so
publish the port on `127.0.0.1` (as above) unless a network boundary in
front of the gateway is meant to decide who reaches it. To require a
token from every client as well, set `PSEUDONYM_GATEWAY_TOKEN`. Since
2026-12-24 a container without one refuses to start, unless
`PSEUDONYM_ALLOW_NO_TOKEN=true` is set
([Who can call it](threat-model.md#who-can-call-it)).

**Person names:** run `npm run fetch:model`, set `PSEUDONYM_NAMES=true`,
and mount the model read-only: uncomment the `volumes` lines in
`compose.yaml`, or add `-v "$PWD/models:/app/models:ro"`. With names on and
no model mounted, the container refuses to start.

`docker stop` gives the gateway 8 of Docker's 10 seconds to finish the
requests already running; a stream still open after that is cut
([ADR-053](decisions.md#adr-053)).

The container's health check calls `GET /health`, which never calls the
provider. A healthy container is not proof that it can be reached: the
check runs inside it. CI checks that separately (below)
([ADR-046](decisions.md#adr-046)).

## Continuous integration

[.github/workflows/ci.yml](../.github/workflows/ci.yml) runs on every push and
pull request, on GitHub's `ubuntu-24.04` runner with the Node version in
`.nvmrc` and read-only permissions. The runner's OS label is pinned, not
`ubuntu-latest`, so a new Ubuntu release never arrives unannounced; GitHub
still rebuilds the image under that label about weekly with tool updates (as
recorded on 2026-10-06), and that cannot be pinned
([ADR-036](decisions.md#adr-036)). One job, one step after another: `npm ci`,
typecheck, lint, format check, the tests with coverage (the run fails below
100% of lines, branches, functions and statements in `src` and `eval`), the
timing tests as their own step, then `npm run eval`, which fails if any
count moves from `eval/baseline.json` or the results block in `docs/results.md` is out
of date. The timing tests run one file at a time there: the three at a time
used locally was measured on 12 cores, and the runner had 4 when CI was
set up (2026-10-02)
([ADR-032](decisions.md#adr-032)).

A second job builds the Docker image and runs
[scripts/docker-smoke.ts](../scripts/docker-smoke.ts) on it. It checks the
built image, not the Dockerfile:

- a listing of its whole filesystem has no `.env` file, no `eval/` (where
  the held-out set lives), `test/`, `docs/` or model, and `/app` holds only
  the built code, its dependencies and `package.json`;
- it runs as a non-root user, configured and running;
- the start-up guard refuses a core dump limit, a debugger flag and a
  missing `--disable-sigusr1`, and still refuses with `.env.example` passed
  by `--env-file`;
- names on with no model mounted refuses to start;
- no client token refuses to start, and a request without the token
  gets a 401 (ADR-052 amendment);
- a real request with a synthetic email, sent through the published port
  to a stub provider, comes back with the email restored, and the stub
  received only its placeholder;
- the same with names on: the model, restored from a cache shared with
  the Names workflow (either one saves it, only on a miss and only after
  the files are verified; [ADR-046](decisions.md#adr-046), amendment
  G) and checked file by file, is mounted read-only, and a synthetic
  name reaches the stub only as its placeholder; the Windows-only telemetry
  line is not printed there.

As of 2026-10-10, six deliberately broken images each fail it (the last, with the
Windows-only check compiled as Linux's, fails exactly the telemetry-line
check), and a seventh, with `NODE_ENV=development`, passes it, as it
should since ADR-047 ([ADR-046](decisions.md#adr-046), amendment D).

![GitHub Actions log of the CI workflow's docker job, run 101 on main for commit 483cd69 on 2026-10-16: the step "Smoke test the image, names off and on" took 18 s, printed 40 ok checks and ended with "docker smoke: all 40 checks passed".](images/ci-smoke.png)

_CI run #101 (commit 483cd69, 2026-10-16), job `docker`: the built image is checked for what it holds and what it refuses, then serves a request with names off and on. The count was 40 in that run._

A separate workflow, [.github/workflows/audit.yml](../.github/workflows/audit.yml),
runs `npm audit` in two tiers on every push and pull request and once a
week: the runtime dependencies (what the Docker image installs) fail on a
moderate advisory or above, the whole tree including dev tooling only on a
critical one. The weekly run is the audit alone, not the rest of CI, so a
new advisory shows up on a quiet repository. GitHub switches scheduled
workflows off in a public repository after 60 days without activity
([ADR-050](decisions.md#adr-050)).

Not covered by CI:

- **The model measurement** (`scripts/measure-rewrites.ts`, the table
  under [What a real model does with placeholders](results.md#what-a-real-model-does-with-placeholders))
  needs Ollama and a model, so it is run by hand; CI only checks that the
  table matches `eval/model-rewrites.json`.
- **Recording a new Ollama stream** (`scripts/record-ollama-stream.ts`) needs
  Ollama too; CI replays the recorded fixture.
- **No real provider is called.** Every test talks to a mock or a recording.
- **Mutation checks** (`scripts/mutate.ts`), which show that the tests can
  fail, are run by hand. Their lists are in the repository only from
  2026-10-10 (`scripts/mutations/`); every earlier mutation count is
  recorded but cannot be re-run from the history
  ([ADR-043](decisions.md#adr-043)).
- **One platform and one Node version**: Linux with Node 22.23.3, not
  Windows or macOS, and not the oldest version `engines` allows (22.20).
- **The Docker image on arm64.** Only linux/amd64 is built. The names-on
  image check runs on whichever runner CPU GitHub assigns; it checks that a
  name is redacted, not that spans match a baseline (the Names workflow
  does that).

## GitHub's own security checks

Besides the workflows in `.github/workflows/`, the repository uses
GitHub's built-in security features. They are switched on in the
repository's settings, not by a file, so this section is where they are
written down. State checked on 2026-12-24.

**Every automated check at a glance:**

| Check                                                     | Runs                                    | What it is for                                                                                                               |
| --------------------------------------------------------- | --------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------- |
| CI (`ci.yml`)                                             | every push and pull request             | Proves the code works: typecheck, lint, format, tests with 100% coverage, the evaluation, the Docker image check (above)     |
| Audit (`audit.yml`)                                       | every push and pull request, and weekly | Known vulnerabilities in the dependencies, by `npm audit` (above)                                                            |
| Pages (`pages.yml`)                                       | every push to `main`                    | Builds and publishes the [browser demo](https://krishnendu-9.github.io/pseudonym-gateway/) ([ADR-063](decisions.md#adr-063)) |
| Names (`names.yml`)                                       | by hand only                            | Measures person-name detection against its recorded baseline; needs the model files ([ADR-036](decisions.md#adr-036))        |
| **Code scanning (CodeQL)**                                | run by GitHub (settings)                | Reads the code itself for known vulnerability patterns ([ADR-065](decisions.md#adr-065))                                     |
| **Dependabot alerts and security updates**                | run by GitHub (settings)                | Warns when a dependency has a published vulnerability, and opens a pull request with the fixed version                       |
| **Secret scanning**                                       | every push, by GitHub (settings)        | Warns if a key or token is ever pushed                                                                                       |
| **Private vulnerability reporting** and a security policy | on demand                               | Lets anyone report a problem privately ([SECURITY.md](../SECURITY.md))                                                       |

**Why these, when the tests already prove the promise.** The tests check
what the project claims: that detected values never leave, that errors
never carry them, and that the tests can fail. The GitHub features check
what the tests cannot: a vulnerability published tomorrow in a
dependency (Dependabot, and `npm audit` weekly), a key committed by
mistake (secret scanning, with the repo-hygiene test as a second check
before anything is pushed), and a known-dangerous pattern in code that
the tests happen not to exercise (CodeQL). Each finds a different kind
of mistake.

**Code scanning (CodeQL).** Switched on 2026-12-24 with GitHub's default
setup: GitHub runs and configures it, there is no workflow file, and its
runs show in the Actions tab as "CodeQL". Its first scan raised two
alerts. One was real: the test that the demo page loads only its own
script read tag names in lower case only, so a `<SCRIPT …>` tag would
have passed it ([bug-log 88](bug-log.md)). The other was not a leak: a
script printed the provider's base URL, read from an object that also
holds the API key; the script now works out the URL without that
object, with the same result. Both are closed. Later alerts follow the
rule in ADR-065: read first; a real one is a bug with a bug-log entry,
a fix and a test; a false positive is dismissed on GitHub with its
reason written down.

**Dependabot.** Alerts and security updates are on. On 2026-12-24 it
showed 0 open alerts and 27 closed, each closed as "Fixed" by a
dependency update. Its pull requests run CI and the audit like any
other change.
There is no `dependabot.yml`, so it opens pull requests for security
fixes, not for every new version: version bumps are chosen by hand and
recorded when they matter ([ADR-060](decisions.md#adr-060) is one).

**Secret scanning.** On; no secret has ever been found (0 open, 0
closed, 2026-12-24). Every API key in this project lives in a
gitignored `.env`, and `test/unit/repo-hygiene.test.ts` fails the build
on anything credential-shaped in a committed file.

## Unsupported input

Pseudonym handles text chat messages (system, user and assistant roles),
streamed or not. It reads text, not documents: a file, an image or a PDF
is rejected, never opened. Everything else is **rejected with a 4xx error**, never
forwarded unredacted ([ADR-014](decisions.md#adr-014)):

- a message `name` (it is never redacted, whether person names are on or
  off);
- tool/function calls and tool messages, the `developer` role;
- image, audio and file content parts;
- `metadata`/`store`, logprobs, `n` other than 1, `json_schema` response
  formats; `stream_options` other than `include_usage`, or without
  `stream: true`;
- a `model` other than the one Pseudonym is configured for;
- **any request field Pseudonym does not know**;
- other endpoints (embeddings, `/v1/models`, …), bodies over 256 KiB, and
  anything that is not `application/json` (the body limit:
  [ADR-015](decisions.md#adr-015)).

**Parameters the provider is measured refusing.** For a model with
measured refusals (today Gemini's `gemini-3.5-flash-lite`), a request
carrying a refused parameter is answered 400 before name detection,
redaction or any call, so **it sends nothing to the provider**, while a
refusal the profile does not know is sent, the redacted request goes out,
and the provider's own 400 comes back (below); which fields and values,
the exact errors and the probes behind each are in the
[user manual](user-manual.md#parameters-a-model-is-measured-refusing)
([ADR-041](decisions.md#adr-041), section 16).

The `user` and `safety_identifier` fields are accepted and dropped: they
exist to identify the end user to the provider. Error messages never repeat
what was sent, and a provider's own error message is never passed on (it can
echo the prompt). A provider 400 reaches the client as a 400
`provider_rejected_request`; any other provider error as a 502
`provider_error` with the provider's status code
([ADR-041](decisions.md#adr-041), section 16). The exception is a
provider 429. The gateway's upstream is limiting
requests on a key every client shares, so the client gets a 503
`provider_rate_limited` with `Retry-After: 30`, the gateway's own value,
never the provider's ([ADR-041](decisions.md#adr-041), section 15).
Pseudonym reads at most 1 MiB of a provider's response when not streaming
(`PSEUDONYM_MAX_RESPONSE_BYTES`) and at most 32 MiB of a streamed one
(`PSEUDONYM_MAX_STREAM_BYTES`); beyond that the answer fails with
`provider_response_too_large`. Why the stream limit is larger
([ADR-020](decisions.md#adr-020)):
[notes](results-notes.md#why-the-stream-limit-is-32-mib).

**Refusals and empty answers.** A refusal the provider names in its own
`refusal` field reaches the client in OpenAI's shape: `content: null` and
the refusal text, restored like any answer, restoration safety included;
streamed, it arrives as `delta.refusal` chunks. A non-streamed message
always carries `refusal`, `null` when there was none, as OpenAI's own
response does. An answer with no text, no refusal and `finish_reason:
"stop"` cannot be told from a refusal, so it is a 502
`provider_empty_response`, streamed or not. Neither provider has been
recorded naming a refusal: none of the 12 Gemini answers recorded from
2026-10-07 to 2026-10-10 carries
a `refusal` key, and nor does the recorded Ollama stream
([ADR-041](decisions.md#adr-041), section 15).

**Fields Pseudonym does not know are stripped from answers.** An answer is
rebuilt field by field, so nothing else a provider adds reaches the client.
Gemini adds `extra_content` (a `thought_signature`) to every answer, 12 of
12 recorded (2026-10-07 to 2026-10-10); it is stripped, and only counted
in the log (see [Threat model](threat-model.md#what-the-logs-contain)).
