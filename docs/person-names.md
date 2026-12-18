# Person names: what they cost, install, licence and CPUs

Everything about the optional person-name detection. The first section,
and the figures table in it, moved here from the README on 2026-12-01 so
that the README stays short ([ADR-055](decisions.md#adr-055)); the rest
moved on 2026-10-14. The text is the README's as it stood then; only its
links were changed to work from this folder. Every setting is in the
[user manual](user-manual.md); the measurement that chose the detector is
in [Measured results](results.md#choosing-a-person-name-detector-phase-6a).

## What it does and what it costs

**Off by default.** With `PSEUDONYM_NAMES=true`, every request's names
are found before anything is sent and replaced like every other value
(`[PERSON_1]`, restored in the answer). They are off by default because
they fail two of the three limits set before measuring
([ADR-035](decisions.md#adr-035)): too slow, and too many ordinary
words taken for names.

- **How:** a multilingual named-entity model
  ([`Xenova/bert-base-multilingual-cased-ner-hrl`](https://huggingface.co/Xenova/bert-base-multilingual-cased-ner-hrl),
  pinned to a commit, run locally in a worker thread of the gateway's own)
  joined with a list of given and family names from Wikidata (CC0). Names
  never leave the machine to be found.
- **Found, on an Intel Core i5-12450H (2026-10-03):** 81.8% of the
  generated set's 612 names, 41 of 45 on the held-out set
  ([Measured results](results.md#choosing-a-person-name-detector-phase-6a)). On that
  CPU the gateway reproduces the published measurement exactly: `npm run
eval:names` sends the 1,998 measured messages through it and compares
  every span by SHA-256 ([ADR-036](decisions.md#adr-036), step 4b).
  Every machine tried since gave one of two results: the same spans on
  machines without AVX-512, and on machines with it one detection more, a
  correct name (934 instead of 933, in runs of 2026-10-07 to 2026-10-10;
  the table below, [ADR-036](decisions.md#adr-036)).
- **Missed:** names in all lower case (3 of 59 found, 2026-10-03); a name broken by an
  invisible character is covered to the end of the word only when part of
  that word was found, and its second word is not reached that way; "Asha"
  and "Asha Rao" are two values, not linked.
- **Taken though not names:** about 5.85 words in 1,000 of ordinary text
  (2026-10-03),
  most often names of deities, places, companies and festivals. **Public
  figures are names and are redacted**: a question about a well-known
  person reaches the provider without the name. No allowlist.
- **Cost, measured through the gateway** (2026-10-07, Intel i5-12450H, no
  GPU; each figure is the worst of three runs, rounded up to the precision
  shown, never down): 332 ms per KiB of text; 0.15 s added to a 1 KiB
  request, 1.2 s to 4 KiB, 23 s to 64 KiB; 287 MiB more memory while idle,
  369 MiB at its peak
  ([ADR-036](decisions.md#adr-036), step 4b).
- **Fails closed:** if names cannot be found (the model failed, timed out,
  is busy, crashed) the request gets a 503 and is never sent without them.
  A call that runs past its timeout cannot be interrupted, so the model
  finishes it while `GET /health` reports unhealthy
  ([ADR-037](decisions.md#adr-037)). The timeout's default, 202 s, is
  derived from the slowest speed measured on the largest body the 256 KiB
  limit allows; **raising `PSEUDONYM_MAX_BODY_BYTES` invalidates both that
  and the decision not to stop long calls**, and would call for the model
  in a separate process (ADR-037, step 4b).
- **Which CPUs the figures hold on:** measured on an Intel Core i5-12450H.
  Every machine tried since gave one of exactly two sets of spans, split
  by whether it has AVX-512: without it the published figures reproduce
  exactly; with it the gateway's result differs by one detection in 933, one
  extra correct name. Why is a hypothesis, not shown. Which machines, and
  why the names check does not run on every push:
  [details](#which-cpus-the-figures-hold-on),
  [ADR-036](decisions.md#adr-036). The two sets of figures (runs of
  2026-10-07 to 2026-10-10), the second beside the published ones, never
  in their place:

| Generated set (1,998 messages)  | Without AVX-512     | With AVX-512    |
| ------------------------------- | ------------------- | --------------- |
| Names found (612)               | 501 (81.8%)         | 502 (82.0%)     |
| Detections, precision           | 933, 70.8%          | 934, 70.8%      |
| False positives per 1,000 words | 5.85                | 5.85            |
| Main cases, PERSON              | 145/153             | 145/153         |
| Held-out (45)                   | 41 (i5-12450H only) | not run (spent) |

## Install

- **Install:** the runtime (`onnxruntime-node` 1.30.0,
  `@huggingface/tokenizers` 0.2.0) is an exact optional dependency, about
  303 MB on Windows and 302 MB of it on Linux (measured 2026-10-07,
  rounded up), never loaded with names off
  (on Linux x64 set `ONNXRUNTIME_NODE_INSTALL=skip` when installing, or its
  install script also downloads 274 MB of GPU libraries that names never
  load: measured, ADR-036);
  the model comes from `npm run fetch:model` (four files, 181.5 MB, of
  which the model file is 178.5 MB), each kept only if its SHA-256
  matches, and checked again at start-up: with names on, the
  gateway refuses to start if the list, a file or the runtime is wrong or
  missing ([ADR-036](decisions.md#adr-036)).

## Licence

- **Licence** (not legal advice;
  [ADR-036](decisions.md#adr-036), licence amendment of 2026-10-11):
  - **The files state no licence.** Xenova's repository, which the files
    are downloaded from, gives none. They are used on the strength of its
    card's statement that they are
    [Davlan's model](https://huggingface.co/Davlan/bert-base-multilingual-cased-ner-hrl)
    (AFL-3.0) converted to ONNX; Davlan's model is a fine-tune of Google's
    multilingual BERT (Apache-2.0). If that statement were wrong, there
    would be no stated licence for these files. The files are never in
    this repository or the Docker image: `npm run fetch:model` downloads
    them and prints the licence and its link.
  - **The training data's terms were not checked.** Davlan's card lists
    CoNLL 2002 and 2003, ANERcorp, Europeana Newspapers, I-CAB, Latvian
    NER, Paramopama + Second HAREM and MSRA. Whether a dataset's terms
    reach a model trained on it is legally unsettled. Names are off by
    default; an operator who switches them on should assess those terms
    for their own use.

## Which CPUs the figures hold on

- **Which CPUs the figures hold on.** They were measured on an Intel Core
  i5-12450H. Under a rule written and committed before any Linux run
  ([ADR-036](decisions.md#adr-036), Phase 6c), the same comparison,
  every span by SHA-256:
  - **Two answers, split by instruction set, not by CPU model.** Every
    machine so far gave one of exactly two sets of spans, byte for byte.
    Which one followed whether the machine has AVX-512:
    - **without AVX-512, the published figures reproduce exactly:** the
      i5-12450H under Linux (Debian 12 in a container), GitHub runners'
      **AMD EPYC 7763** (six runs), and a runner reporting **AMD EPYC
      9V74** whose virtual machine hid AVX-512;
    - **with AVX-512, one extra name is found:** runners' **Intel Xeon
      Platinum 8573C** and **Intel Xeon 6973P-C**, and a runner reporting
      the **same AMD EPYC 9V74** model name whose virtual machine showed
      AVX-512.

    So one CPU model name sits on both sides. The two Xeons' runs, and an
    earlier EPYC 9V74 run, did not log what their virtual machine showed.
    Their chips have AVX-512, so they are consistent with the split, but not
    observations of it. The operating system is ruled out (the same Linux
    on both sides). Their figures (runs of 2026-10-07 to 2026-10-10),
    beside the published ones, never in their place, are the table in
    [What it does and what it costs](#what-it-does-and-what-it-costs).

  - **What the difference is.** From the counts, it is one extra correct
    name: a three-part English name in a sentence, the rest unchanged. Counts
    cannot rule out changes that cancel each other out.
  - **Why: a hypothesis, not a finding.** The likely reason is that the
    runtime picks its compute kernels by instruction set. It predicted
    four later runs' results before they were looked at: three of those
    predictions were committed in advance, including the two for the runs
    that share the EPYC 9V74 name. It is still
    **not shown**: no run has looked at which kernels were chosen. The
    held-out figure stays the i5-12450H's. **Not adopted: names checks on every push.** A rule set
    in advance decided it, closed out early on 2026-10-10 at 10 counted
    runs. One CPU model name turned out to cover two instruction sets on
    GitHub's runners, so two runs from before the CPU flags were logged can
    never be matched to a baseline, and the rule's condition can never be
    met. On the one CPU key with a baseline, the names reproduced exactly
    in six runs of six ([ADR-036](decisions.md#adr-036), close-out).
    The Names workflow still runs by hand (its temporary daily run was
    removed on 2026-10-10), comparing each run with its own CPU model's
    baseline (a CPU with none passes with a warning).
