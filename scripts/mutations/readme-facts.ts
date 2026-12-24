// Mutations of the README figures tied to the code and to the names
// baseline (README part 2, chunk 1, 2026-10-11), for scripts/mutate.ts:
//
//   npx tsx scripts/mutate.ts --out <dir outside the repo> scripts/mutations/readme-facts.ts
//
// Written with the change they check. R1 to R9 change a number in the
// README, the drift these checks exist for; B1 changes the stored baseline
// instead, so the README no longer matches what eval:names compares with.
// R10 to R13 and E1 to E3 (added 2026-10-13) do the same for the
// threat model's free-tier figures and eval/baseline.json. R14, R15 and M1
// (added 2026-10-15) for the name model's download and file sizes: R14 is
// the error the manual had, the model file's size given as the download's.
// R16 (added 2026-10-16, ADR-049): sizes are costs and round up, so the
// download is 181.5 MB; R16 writes the nearest-rounded 181.4 back.
// Since 2026-12-01 (ADR-055) most of these figures are in docs/, moved
// there from the README word for word: each mutation names the page its
// text is on now. R14 to R16 target the person-names page's install
// section, the one place that states the download (its line breaks
// differ from the README's old sentence).

import type { Mutation } from '../mutate.js';

const TESTS = ['test/unit/readme-facts.test.ts'];
const RESULTS = 'docs/results.md';
const NAMES = 'docs/person-names.md';
const THREAT = 'docs/threat-model.md';
const DETECTION = 'docs/detection.md';
const RUNNING = 'docs/running.md';

const onPage =
  (file: string) =>
  (id: string, what: string, find: string, replace: string): Mutation => ({
    id,
    what,
    file,
    tests: TESTS,
    find,
    replace,
  });
const results = onPage(RESULTS);
const names = onPage(NAMES);
const threat = onPage(THREAT);
const detection = onPage(DETECTION);
const running = onPage(RUNNING);

export const MUTATIONS: readonly Mutation[] = [
  running('R1', 'the docs say Retry-After 31', '`Retry-After: 30`', '`Retry-After: 31`'),
  detection(
    'R2',
    'the docs say the safety net needs 10 digits',
    '| Any other number of 9+ digits ',
    '| Any other number of 10+ digits',
  ),
  detection(
    'R3',
    'the docs say the keyword window is 41 characters',
    'naming them within 40 characters, before or after',
    'naming them within 41 characters, before or after',
  ),
  names(
    'R4',
    "the docs say the names timeout's default is 203 s",
    "The timeout's default, 202 s, is",
    "The timeout's default, 203 s, is",
  ),
  results(
    'R5',
    'the results page says 502 of 612 names on the generated set',
    '| **501/612 (81.8%)** |',
    '| **502/612 (82.0%)** |',
  ),
  names(
    'R6',
    'the docs say 5.84 false positives per 1,000 words',
    'about 5.85 words in 1,000',
    'about 5.84 words in 1,000',
  ),
  names(
    'R7',
    'the docs say 4 of 59 lower-case names were found',
    '(3 of 59 found, 2026-10-03)',
    '(4 of 59 found, 2026-10-03)',
  ),
  names(
    'R8',
    'the docs say 146 of 153 names in the main cases',
    '| Main cases, PERSON              | 145/153             |',
    '| Main cases, PERSON              | 146/153             |',
  ),
  names(
    'R9',
    'the docs say one detection in 934',
    'differs by one detection in 933, one',
    'differs by one detection in 934, one',
  ),
  {
    id: 'B1',
    what: 'the stored baseline says 500 names found',
    file: 'eval/names-baseline.json',
    tests: TESTS,
    find: '"recall": {\n      "hit": 501,',
    replace: '"recall": {\n      "hit": 500,',
  },
  threat(
    'R10',
    'the threat model says 199 of 1,683 values are sent',
    'names off, the default, 198 of 1,683',
    'names off, the default, 199 of 1,683',
  ),
  threat(
    'R11',
    'the threat model says all 152 person names are sent',
    'all 153 person names, and',
    'all 152 person names, and',
  ),
  threat(
    'R12',
    'the threat model says 46 of the other values are sent',
    '45 of the other 1,530 values',
    '46 of the other 1,530 values',
  ),
  threat(
    'R13',
    'the threat model dates the results a day later',
    '(results.md#the-evaluation), 2026-10-06)',
    '(results.md#the-evaluation), 2026-10-07)',
  ),
  {
    id: 'E1',
    what: 'the stored baseline says 199 main values sent',
    file: 'eval/baseline.json',
    tests: TESTS,
    find: '"values": 1683,\n        "sent": 198',
    replace: '"values": 1683,\n        "sent": 199',
  },
  {
    id: 'E2',
    what: 'the stored baseline says one person name was found',
    file: 'eval/baseline.json',
    tests: TESTS,
    find: '"partial": 0,\n        "missed": 153,\n        "detections": 0,',
    replace: '"partial": 0,\n        "missed": 152,\n        "detections": 0,',
  },
  {
    id: 'E3',
    what: 'the stored baseline says one more card was redacted',
    file: 'eval/baseline.json',
    tests: TESTS,
    find: '"CARD": {\n        "values": 153,\n        "redacted": 150,',
    replace: '"CARD": {\n        "values": 153,\n        "redacted": 151,',
  },
  names(
    'R14',
    "the docs give the model file's size as the download's",
    '181.5 MB, of\n  which the model file is 178.5 MB)',
    '178.5 MB, of\n  which the model file is 178.5 MB)',
  ),
  names(
    'R15',
    "the docs give the download's size as the model file's",
    '181.5 MB, of\n  which the model file is 178.5 MB)',
    '181.5 MB, of\n  which the model file is 181.5 MB)',
  ),
  names(
    'R16',
    'the docs round the download to the nearest (181.4), not up (ADR-049)',
    '181.5 MB, of\n  which the model file is 178.5 MB)',
    '181.4 MB, of\n  which the model file is 178.5 MB)',
  ),
  // Added 2026-12-01 (ADR-055): the README's headline table, read from the
  // same baseline. T1 to T3 change the README; E4 changes the stored
  // held-out counts, so the README no longer matches them.
  {
    id: 'T1',
    what: 'the README says 46 of 1,530 generated values are not fully redacted',
    file: 'README.md',
    tests: TESTS,
    find: '| 45 of 1,530 ',
    replace: '| 46 of 1,530 ',
  },
  {
    id: 'T2',
    what: 'the README says 7 of 73 held-out values are not fully redacted',
    file: 'README.md',
    tests: TESTS,
    find: '| 8 of 73 ',
    replace: '| 7 of 73 ',
  },
  {
    id: 'T3',
    what: 'the README says 44 of 45 held-out names are not redacted',
    file: 'README.md',
    tests: TESTS,
    find: '| 45 of 45 ',
    replace: '| 44 of 45 ',
  },
  {
    id: 'E4',
    what: 'the stored baseline says one more held-out card was redacted',
    file: 'eval/baseline.json',
    tests: TESTS,
    find: '"CARD": {\n        "values": 7,\n        "redacted": 4,',
    replace: '"CARD": {\n        "values": 7,\n        "redacted": 5,',
  },
  {
    id: 'M1',
    what: 'the pinned tokenizer.json is 2 MB smaller',
    file: 'src/gateway/name-model.ts',
    tests: TESTS,
    find: '      bytes: 2_919_362,',
    replace: '      bytes: 919_362,',
  },
  // Added 2026-12-24: the held-out interval (ADR-064) and the Presidio line
  // (ADR-062), each drifting from the counts it is computed from.
  {
    id: 'I1',
    what: "the README's held-out interval is rounded the wrong way at its high end",
    file: 'README.md',
    tests: TESTS,
    find: 'not fully redacted is 5.6% to 20.2%',
    replace: 'not fully redacted is 5.6% to 20.1%',
  },
  {
    id: 'PR1',
    what: "the README gives Presidio's best generated-set figure one tenth higher",
    file: 'README.md',
    tests: TESTS,
    find: 'against 64.2% for Presidio',
    replace: 'against 64.3% for Presidio',
  },
  {
    id: 'PR2',
    what: 'the stored comparison has three more ai4privacy names for Pseudonym with names on',
    file: 'eval/presidio-result.json',
    tests: TESTS,
    find: '"values": 1005,\n              "redacted": 861,',
    replace: '"values": 1005,\n              "redacted": 864,',
  },
];
