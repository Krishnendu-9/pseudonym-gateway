// npm run playground (ADR-059): the real gateway, a stub provider and a page
// that shows each step of a message's round trip, on 127.0.0.1 only. The
// page's port is PLAYGROUND_PORT, 4000 by default. PSEUDONYM_POLICY and
// PSEUDONYM_ALLOW_VALUES, if set, apply to the gateway as they would in
// production. See scripts/playground/server.ts.

import { playgroundPort, startPlayground } from './playground/server.js';

const port = playgroundPort(process.env.PLAYGROUND_PORT);
if (port === undefined) {
  process.stderr.write('PLAYGROUND_PORT must be a port number from 0 to 65535\n');
  process.exit(1);
}
const playground = await startPlayground({ port });
process.stdout.write(
  `Pseudonym playground: ${playground.url}\n` +
    'Local only, synthetic data, a stub in place of a model. Ctrl+C to stop.\n',
);

const stop = (): void => {
  void playground.close().then(() => process.exit(0));
};
process.on('SIGINT', stop);
process.on('SIGTERM', stop);
