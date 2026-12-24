# Security policy

## What this project is

Pseudonym is a portfolio project: a gateway that replaces detected personal
data with placeholders before a chat request reaches an AI provider, and
puts the real values back in the answer. It is **not ready for production
use**, its author does not run it anywhere, and it has no known users. It is
maintained by one person in their own time. Fixes, when made, go to the
`main` branch.

## Known limits are not vulnerabilities

Detection is never complete, and the project says so. The
[threat model in the README](README.md#threat-model-summary) and its
[detail page](docs/threat-model.md) list what Pseudonym does not protect
against: values the detectors miss, anything an application logs before
calling it, a compromised host, prompt injection beyond the one
URL-exfiltration path it mitigates, and more. How much it detects is
measured and published per data type.

**Per-client limits are off by default.** The gateway is meant to sit
behind one application, so out of the box it has no rate limit and no
fairness between clients. One client can fill the shared detection queue
(64 requests by default), and everyone else then gets a 503 until it
drains. With person names on, one large request holds the name model for
up to about two minutes, and that call cannot be cancelled once it has
started. Behind a reverse proxy, put the rate limit there. Where clients
reach the gateway directly, `PSEUDONYM_RATE_LIMIT_PER_MINUTE` limits each
client address ([ADR-066](docs/decisions.md#adr-066)); it limits how
often a client can send, not how large each request is.

A report that a listed limit exists is not a vulnerability. A report that a
limit is wider than documented, or that a documented protection does not
hold, is welcome. Examples:

- a value Pseudonym **detects** still reaching the provider, in any form;
- a personal value appearing in a log line, an error response or a stack
  trace;
- a real value restored inside a URL, a markdown link or image target, or
  an HTML attribute, with the default settings;
- unsupported input (tool calls, images, other content types) forwarded
  instead of rejected;
- a request within the body limit that crashes or hangs the gateway.

## How the repository checks itself

- **On every push and pull request:** the CI workflow runs the tests,
  including the no-leak and canary tests, at 100% coverage, the
  evaluation, and a check of the built Docker image; the audit workflow
  runs `npm audit`, which also runs weekly.
- **Code scanning:** GitHub's CodeQL reads the code for known
  vulnerability patterns (default setup, since 2026-12-24,
  [ADR-065](docs/decisions.md#adr-065)).
- **Dependencies:** Dependabot alerts and security updates are on.
- **Secrets:** GitHub's secret scanning is on, and a repository test
  fails on anything credential-shaped in a committed file.

On 2026-12-24 the workflows were green and no alert was open. What each one is for,
and what the first CodeQL scan found:
[running.md](docs/running.md#githubs-own-security-checks).

## Reporting

- **In public:** open a [GitHub issue](https://github.com/Krishnendu-9/pseudonym-gateway/issues).
- **In private:** use **Report a vulnerability** on the repository's
  Security tab (GitHub's private vulnerability reporting). If that button
  is not there, open an issue asking for a private contact, without the
  details.

Use synthetic data only. Never put real personal data, or a real API key, in
a report.

There is no bounty and no promised response time. Reports are read when
the author can, and a confirmed bug and its fix are recorded in
[the bug log](docs/bug-log.md).
