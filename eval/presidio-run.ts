// Pseudonym against Microsoft Presidio's analyzer (ADR-062), on three
// datasets, scored by this project's own scorer. No npm script: its flags
// go to tsx directly, since PowerShell drops them through npm.
//
//   npx tsx eval/presidio-run.ts --ai4privacy <file> --image <ref@sha256:...> --out <file>
//       the measured run: both Presidio configurations must be running
//   npx tsx eval/presidio-run.ts --ai4privacy <file> --quick
//       the plumbing check: 20 texts per dataset, prints no result
//
// Options: --default-url (http://127.0.0.1:5002), --india-url
// (http://127.0.0.1:5003), --names (adds Pseudonym with names on; needs
// the model, `npm run fetch:model`).
//
// Presidio runs in Docker, two containers of the same pinned image: one
// with its default recognizers, one with the four India recognizers on
// (ADR-062 gives the commands). Nothing here starts or stops them.
//
// Prints counts and percentages only; never a text, a value or a span. The
// held-out set as counts per type, like `npm run eval`, and never with
// names on (ADR-035: it is spent for names). Wiring only; every decision is
// in a tested module (eval/presidio/).

import { createHash } from 'node:crypto';
import { readFileSync, writeFileSync } from 'node:fs';
import { arch, cpus, platform, release } from 'node:os';
import { join } from 'node:path';
import { parseArgs } from 'node:util';
import { leftoverMutation } from '../scripts/mutation-marker.js';
import { detect } from '../src/detection/detect.js';
import type { Span } from '../src/detection/normalise.js';
import { loadNameModel, MODEL_ROOT, NAME_MODEL } from '../src/gateway/name-model.js';
import type { WorkerNameModel } from '../src/gateway/name-worker.js';
import { startNameDetection } from '../src/gateway/names.js';
import { generateCases } from './generate.js';
import { checkHeldOut, loadHeldOut } from './held-out.js';
import {
  readRecord,
  sampleIndices,
  withoutIgnored,
  type Ai4PrivacyCase,
  type Exclusion,
} from './presidio/ai4privacy.js';
import { comparisonTable, overRedactions, type SystemResult } from './presidio/compare.js';
import { presidioDetector, toDetections, type PresidioDetection } from './presidio/presidio.js';
import { score, type Detector } from './score.js';
import { SHAPE_TAG, type LabelledCase } from './types.js';

/** Pre-registered in ADR-062. */
const AI4PRIVACY_SHA256 = '1a7aac12051b87390a18fe8ece2010cfa8c1631e0b69c46e6ed5a995b374a7f8';
const AI4PRIVACY_SEED = 20_261_219;
const AI4PRIVACY_SAMPLE = 2000;
const THRESHOLDS = [0, 0.5] as const;
const QUICK_TEXTS = 20;
const CONCURRENCY = 4;
const REQUEST_TIMEOUT_MS = 120_000;

const REPO = join(import.meta.dirname, '..');
const write = (line = ''): void => void process.stdout.write(`${line}\n`);
const fail = (message: string): never => {
  process.stderr.write(`${message}\n`);
  process.exit(1);
};

const refusal = leftoverMutation(REPO, process.env);
if (refusal) fail(`REFUSED. ${refusal}`);

const { values: args } = parseArgs({
  options: {
    ai4privacy: { type: 'string' },
    image: { type: 'string' },
    out: { type: 'string' },
    'default-url': { type: 'string', default: 'http://127.0.0.1:5002' },
    'india-url': { type: 'string', default: 'http://127.0.0.1:5003' },
    names: { type: 'boolean', default: false },
    quick: { type: 'boolean', default: false },
  },
});
const quick = args.quick;
if (args.ai4privacy === undefined) fail('--ai4privacy <path to english_pii_43k.jsonl> is required');
if (!quick && (args.image === undefined || !/@sha256:[0-9a-f]{64}$/.test(args.image))) {
  fail('--image <name@sha256:digest> is required for a measured run (ADR-062 pins the digest)');
}
if (!quick && args.out === undefined) fail('--out <file> is required for a measured run');

const CONFIGS = [
  { key: 'default', name: 'Presidio (default)', url: args['default-url'] },
  { key: 'india', name: 'Presidio (India on)', url: args['india-url'] },
] as const;

// --- Presidio over HTTP ------------------------------------------------------

async function analyse(url: string, text: string): Promise<PresidioDetection[]> {
  const response = await fetch(`${url}/analyze`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ text, language: 'en' }),
    signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
  });
  // The status only: Presidio's error body may quote the text.
  if (!response.ok) throw new Error(`Presidio at ${url} answered ${response.status}`);
  return toDetections(text, await response.json());
}

async function analyseAll(
  url: string,
  texts: readonly string[],
): Promise<Map<string, PresidioDetection[]>> {
  const answers = new Map<string, PresidioDetection[]>();
  let next = 0;
  const lane = async (): Promise<void> => {
    while (next < texts.length) {
      const text = texts[next++]!;
      answers.set(text, await analyse(url, text));
    }
  };
  await Promise.all(Array.from({ length: CONCURRENCY }, lane));
  return answers;
}

for (const config of CONFIGS) {
  const health = await fetch(`${config.url}/health`).catch(() => undefined);
  if (health?.status !== 200) fail(`${config.name} is not answering at ${config.url}/health`);
}

// The offset convention, checked on the running image: after a character
// outside the Basic Multilingual Plane, Presidio's span must still land on
// the email once converted (ADR-062). Synthetic, built here.
{
  const email = ['someone', 'example.com'].join('@');
  const text = `${String.fromCodePoint(0x1f600)} mail ${email} now`;
  for (const config of CONFIGS) {
    const found = (await analyse(config.url, text)).filter((d) => d.type === 'EMAIL');
    const landed = found.some((d) => text.slice(d.start, d.end) === email);
    if (!landed) fail(`${config.name}: the offset check failed (code points expected)`);
  }
  write('Offset check: code points, converted correctly, on both configurations.');
}

// --- Datasets ----------------------------------------------------------------

const firstTexts = <T>(items: readonly T[]): readonly T[] =>
  quick ? items.slice(0, QUICK_TEXTS) : items;

const generated = firstTexts(
  generateCases().filter((c) => !c.tags.some((tag) => tag.startsWith(SHAPE_TAG))),
);

const held = checkHeldOut();
if (held.problems.length > 0) fail('eval/held-out.txt has lint problems: npm run eval:lint');
const heldOut = firstTexts(loadHeldOut());

const fileBytes = readFileSync(args.ai4privacy!);
const fileSha256 = createHash('sha256').update(fileBytes).digest('hex');
if (fileSha256 !== AI4PRIVACY_SHA256) {
  fail(`the ai4privacy file is not the one ADR-062 pinned (sha256 ${fileSha256})`);
}
const lines = fileBytes
  .toString('utf8')
  .split('\n')
  .filter((line) => line.trim() !== '');
const exclusions: Record<Exclusion, number> = { unreadable: 0, 'span mismatch': 0, overlap: 0 };
const ai4privacy: Ai4PrivacyCase[] = [];
for (const index of sampleIndices(lines.length, AI4PRIVACY_SAMPLE, AI4PRIVACY_SEED)) {
  const result = readRecord(lines[index]!);
  if (typeof result === 'string') exclusions[result]++;
  else ai4privacy.push(result);
}
const ai4privacyCases = firstTexts(ai4privacy);
write(
  `ai4privacy: ${lines.length} records, sha256 ${fileSha256}; sample ${AI4PRIVACY_SAMPLE} ` +
    `(seed ${AI4PRIVACY_SEED}), left out: ${Object.entries(exclusions)
      .map(([why, n]) => `${why} ${n}`)
      .join(', ')}.`,
);

const textsOf = (cases: readonly LabelledCase[]): string[] => [
  ...new Set(cases.flatMap((c) => c.messages.map((m) => m.text))),
];

// --- Pseudonym with names on (optional) --------------------------------------

let namesOn: ((texts: readonly string[]) => Promise<Detector>) | undefined;
let nameModel: WorkerNameModel | undefined;
if (args.names) {
  const finder = await startNameDetection(
    async () => {
      nameModel = (await loadNameModel(join(REPO, MODEL_ROOT, NAME_MODEL.dir))) as WorkerNameModel;
      return nameModel;
    },
    // A queue of 1: the detector frees itself a microtask after it answers,
    // so the next sequential call may arrive while it still counts as busy.
    { timeoutMs: 30 * 60 * 1000, maxQueue: 1 },
  );
  namesOn = async (texts) => {
    const spans = new Map<string, readonly Span[]>();
    for (const text of texts) spans.set(text, (await finder.find([text]))[0]!.spans);
    return (text) => detect(text, spans.get(text) ?? fail('a text with no name spans'));
  };
}

// --- Scoring -----------------------------------------------------------------

interface DatasetResult {
  readonly name: string;
  readonly systems: SystemResult[];
}

async function compare(
  name: string,
  cases: readonly LabelledCase[],
  { withNames, wrap }: { withNames: boolean; wrap: (d: Detector) => Detector },
): Promise<DatasetResult> {
  const texts = textsOf(cases);
  const detectors: [string, Detector][] = [['Pseudonym', detect]];
  if (withNames && namesOn) detectors.push(['Pseudonym (names on)', await namesOn(texts)]);
  for (const config of CONFIGS) {
    const answers = await analyseAll(config.url, texts);
    for (const threshold of THRESHOLDS) {
      detectors.push([
        `${config.name}, score >= ${threshold}`,
        presidioDetector(answers, threshold),
      ]);
    }
  }
  const systems = detectors.map(([system, detector]): SystemResult => {
    const wrapped = wrap(detector);
    return {
      name: system,
      score: score(cases, wrapped),
      overRedactions: overRedactions(cases, wrapped),
    };
  });
  return { name, systems };
}

const same = (d: Detector): Detector => d;
const results: DatasetResult[] = [
  await compare('Generated (main cases)', generated, { withNames: true, wrap: same }),
  await compare('Held-out', heldOut, { withNames: false, wrap: same }),
  await compare(
    'ai4privacy (English, sampled)',
    ai4privacyCases.map((c) => c.labelled),
    {
      withNames: true,
      wrap: (d) => withoutIgnored(d, ai4privacyCases),
    },
  ),
];
await nameModel?.close();

if (quick) {
  // A plumbing check, not a measurement: nothing it scored is printed.
  for (const result of results) {
    write(`${result.name}: ${result.systems.length} systems scored, no error.`);
  }
  write('Quick check passed. No result is shown: the measured run comes after ADR-062.');
} else {
  write(
    `Machine: ${platform()} ${release()} ${arch()}, ${cpus()[0]?.model.trim() ?? 'unknown CPU'}, ` +
      `Node ${process.version}. Presidio image: ${args.image}.`,
  );
  for (const result of results) {
    write();
    write(`## ${result.name}`);
    write();
    write(comparisonTable(result.systems));
  }
  writeFileSync(
    args.out!,
    `${JSON.stringify(
      {
        date: new Date().toISOString().slice(0, 10),
        image: args.image,
        ai4privacy: { sha256: fileSha256, records: lines.length, exclusions },
        seed: AI4PRIVACY_SEED,
        sample: AI4PRIVACY_SAMPLE,
        thresholds: THRESHOLDS,
        results: results.map((r) => ({
          name: r.name,
          systems: r.systems.map((s) => ({
            name: s.name,
            messages: s.score.messages,
            types: s.score.types,
            overRedactions: s.overRedactions,
          })),
        })),
      },
      null,
      2,
    )}\n`,
  );
  write();
  write(`Written: ${args.out}`);
}
