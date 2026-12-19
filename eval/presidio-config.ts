// Writes the "India on" recognizer registry for the Presidio comparison
// (ADR-062): Presidio's own default registry, copied out of the pinned
// image, with the four India recognizers switched on and nothing else
// changed (enableRecognizers refuses anything it cannot do exactly).
//
//   npx tsx eval/presidio-config.ts <default_recognizers.yaml> <india.yaml>
//
// Wiring only; the rule is in eval/presidio/presidio.ts.

import { readFileSync, writeFileSync } from 'node:fs';
import { enableRecognizers, INDIA_RECOGNIZERS } from './presidio/presidio.js';

const [from, to] = process.argv.slice(2);
if (from === undefined || to === undefined) {
  process.stderr.write('usage: npx tsx eval/presidio-config.ts <default.yaml> <india.yaml>\n');
  process.exit(1);
}
writeFileSync(to, enableRecognizers(readFileSync(from, 'utf8'), INDIA_RECOGNIZERS));
process.stdout.write(`Written: ${to} (${INDIA_RECOGNIZERS.join(', ')} switched on)\n`);
