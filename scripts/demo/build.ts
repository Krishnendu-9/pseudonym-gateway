// Builds the browser demo (ADR-063) into one folder of static files:
//
//   index.html   the page (from scripts/demo/)
//   page.js      its wiring (from scripts/demo/, unchanged)
//   demo.js      scripts/demo/demo.ts and the real src/ code it uses,
//                bundled for the browser by esbuild
//   NOTICES.txt  this project's licence and third-party notices, and the
//                licence files of every npm package the bundle contains
//
// esbuild's `platform: 'browser'` fails the build if anything bundled needs
// a Node module, so a build that succeeds is code that can run in a page.

import {
  copyFileSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import { join } from 'node:path';
import { build } from 'esbuild';

const DEMO = import.meta.dirname;
const REPO = join(DEMO, '..', '..');

/** The npm packages (by folder under node_modules) that bundled files come from. */
export function bundledPackages(inputs: readonly string[]): string[] {
  const packages = new Set<string>();
  for (const input of inputs) {
    const parts = input.split(/[\\/]/);
    const at = parts.lastIndexOf('node_modules');
    if (at === -1 || parts[at + 1] === undefined) continue;
    const scoped = parts[at + 1]!.startsWith('@');
    if (scoped && parts[at + 2] === undefined) continue;
    packages.add(parts.slice(at + 1, at + (scoped ? 3 : 2)).join('/'));
  }
  return [...packages].sort();
}

const LICENCE_FILE = /^(licen[cs]e|notice|copying)(\.|$)/i;

export interface DemoBuild {
  /** The packages whose code is in demo.js. */
  readonly packages: readonly string[];
  /** demo.js's size in bytes. */
  readonly bytes: number;
}

export async function buildDemo(outDir: string): Promise<DemoBuild> {
  mkdirSync(outDir, { recursive: true });
  const result = await build({
    entryPoints: [join(DEMO, 'demo.ts')],
    outfile: join(outDir, 'demo.js'),
    bundle: true,
    format: 'esm',
    platform: 'browser',
    target: ['es2022'],
    minify: true,
    legalComments: 'eof',
    metafile: true,
    logLevel: 'silent',
    absWorkingDir: REPO,
  });
  copyFileSync(join(DEMO, 'index.html'), join(outDir, 'index.html'));
  copyFileSync(join(DEMO, 'page.js'), join(outDir, 'page.js'));

  const packages = bundledPackages(Object.keys(result.metafile.inputs));
  const notices = [
    `Pseudonym\n\n${readFileSync(join(REPO, 'LICENSE'), 'utf8')}`,
    readFileSync(join(REPO, 'THIRD-PARTY-NOTICES.md'), 'utf8'),
    ...packages.flatMap((name) => {
      const dir = join(REPO, 'node_modules', ...name.split('/'));
      return readdirSync(dir)
        .filter((file) => LICENCE_FILE.test(file))
        .sort()
        .map((file) => `${name}: ${file}\n\n${readFileSync(join(dir, file), 'utf8')}`);
    }),
  ];
  writeFileSync(join(outDir, 'NOTICES.txt'), notices.join(`\n\n${'='.repeat(72)}\n\n`));

  return { packages, bytes: statSync(join(outDir, 'demo.js')).size };
}
