// The browser demo's build (ADR-063): esbuild bundles the real code for a
// browser, into a folder of static files that needs nothing else. The built
// bundle is then imported and run, so the test checks what would be
// published, not only the source. Booleans only for generated text (rule 4).

import { mkdtempSync, readdirSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { bundledPackages, buildDemo, type DemoBuild } from '../../scripts/demo/build.js';

let out: string;
let built: DemoBuild;

beforeAll(async () => {
  out = mkdtempSync(join(tmpdir(), 'pseudonym-demo-'));
  built = await buildDemo(out);
}, 60_000);

afterAll(() => rmSync(out, { recursive: true, force: true }));

describe('buildDemo', () => {
  it('writes exactly the page, its wiring, the bundle and the notices', () => {
    expect(readdirSync(out).sort()).toEqual(['NOTICES.txt', 'demo.js', 'index.html', 'page.js']);
    expect(built.bytes).toBeGreaterThan(0);
  });

  it('the bundle needs no Node module and loads nothing from elsewhere', () => {
    const bundle = readFileSync(join(out, 'demo.js'), 'utf8');
    expect(bundle).not.toMatch(/\bnode:/);
    expect(bundle).not.toMatch(/\brequire\(/);
    expect(bundle).not.toMatch(/\bimport\s*\(/);
    expect(bundle).not.toMatch(/\bfetch\(/);
  });

  it('the built bundle runs: a message goes out redacted and comes back whole', async () => {
    const demo = (await import(
      pathToFileURL(join(out, 'demo.js')).href
    )) as typeof import('../../scripts/demo/demo.js');
    const text = demo.exampleMessage(3);
    const result = demo.runDemo(text, 'echo', true);
    expect(result.providerSaw.includes('[AADHAAR_1]')).toBe(true);
    expect(result.providerSaw.includes('4111')).toBe(false);
    expect(result.got === `You wrote: ${text}`).toBe(true);
  });

  it('the page allows no network access and loads only its own script', () => {
    const page = readFileSync(join(out, 'index.html'), 'utf8');
    expect(page).toContain(
      "content=\"default-src 'none'; script-src 'self'; style-src 'unsafe-inline'; base-uri 'none'; form-action 'none'; img-src data:\"",
    );
    // Case-insensitive, as browsers read tag names: `<SCRIPT …>` is a
    // script too (bug-log 88, found by CodeQL).
    expect([...page.matchAll(/<script\b[^>]*>/gi)].map((m) => m[0])).toEqual([
      '<script type="module" src="./page.js">',
    ]);
    expect(readFileSync(join(out, 'page.js'), 'utf8')).toContain("from './demo.js'");
  });

  it('the notices hold the project licence, its third-party notices and each bundled package', () => {
    expect(built.packages).toEqual(['libphonenumber-js']);
    const notices = readFileSync(join(out, 'NOTICES.txt'), 'utf8');
    expect(notices).toContain('MIT License');
    expect(notices).toContain('Razorpay');
    expect(notices).toContain('libphonenumber-js: LICENSE\n');
    expect(notices).toContain('libphonenumber-js: LICENSE.Apache\n');
  });
});

describe('bundledPackages', () => {
  it('names each package once, scoped ones with their scope, on either path style', () => {
    expect(
      bundledPackages([
        'node_modules/libphonenumber-js/max/index.js',
        'node_modules/libphonenumber-js/core/index.js',
        'node_modules\\@scope\\pkg\\lib\\a.js',
        'node_modules/a/node_modules/b/index.js',
        'src/redaction/redact.ts',
      ]),
    ).toEqual(['@scope/pkg', 'b', 'libphonenumber-js']);
  });

  it('ignores a path that ends at node_modules or at a bare scope', () => {
    expect(bundledPackages(['x/node_modules', 'node_modules/@scope'])).toEqual([]);
  });
});
