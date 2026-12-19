// Builds the browser demo (ADR-063) into dist/demo/:
//
//   npx tsx scripts/build-demo.ts
//
// Then open dist/demo/index.html through any static file server (a page
// opened from disk cannot load ES modules). The Pages workflow
// (.github/workflows/pages.yml) runs this and publishes the folder.

import { join } from 'node:path';
import { buildDemo } from './demo/build.js';

const out = join(import.meta.dirname, '..', 'dist', 'demo');
const { packages, bytes } = await buildDemo(out);
process.stdout.write(
  `Built ${out}: demo.js ${Math.ceil(bytes / 1024)} KiB, packages bundled: ${packages.join(', ') || 'none'}.\n`,
);
