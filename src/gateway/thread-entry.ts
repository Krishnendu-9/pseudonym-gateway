// Where a worker thread's entry module is, for both kinds of worker: the
// name model's (name-worker.ts) and detection's (detection-pool.ts). Its
// own module so that the detection pool, which every gateway loads, never
// imports a names module (names off loads none; names-wiring.test.ts).

import { createRequire } from 'node:module';
import { pathToFileURL } from 'node:url';

/**
 * The entry `name` next to `moduleUrl` (the caller's own URL): the built
 * `.js` file with no Node options, or, when running from TypeScript source
 * (tests, `npm run dev`), the `.ts` file with tsx's loader, which a thread
 * does not inherit on its own.
 */
export function threadEntry(moduleUrl: string, name: string): { entry: URL; execArgv: string[] } {
  if (!moduleUrl.endsWith('.ts')) {
    return { entry: new URL(`./${name}.js`, moduleUrl), execArgv: [] };
  }
  const tsx = pathToFileURL(createRequire(moduleUrl).resolve('tsx')).href;
  return { entry: new URL(`./${name}.ts`, moduleUrl), execArgv: ['--import', tsx] };
}
