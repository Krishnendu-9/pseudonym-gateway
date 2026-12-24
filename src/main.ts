// Entry point: read configuration, check production hardening, listen.
// Kept to wiring only; everything with a decision in it lives in a module
// with tests, including which variable feeds which setting
// (config/wiring.ts). Excluded from coverage (vitest.config.ts).

import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { loadEnv } from './config/env.js';
import {
  allowValuesWarning,
  baseUrlWarning,
  chatProvider,
  clientTokenRefusal,
  clientTokenWarning,
  metricsWarning,
  modelNameWarning,
  nameFinder,
  nameOptions,
  policySummary,
  serverConfig,
} from './config/wiring.js';
import { safeErrorDetails } from './gateway/errors.js';
import { buildServer } from './gateway/server.js';
import { startupHardening } from './hardening.js';
import { SHUTDOWN_DEADLINE_MS, shutdownHandler } from './shutdown.js';

const readOptional = (path: string): string | undefined => {
  try {
    return readFileSync(path, 'utf8');
  } catch {
    return undefined;
  }
};

// Node's default for an uncaught error prints its message, which may hold
// input. Log only the safe details and exit.
const fail = (error: unknown): never => {
  process.stderr.write(`${JSON.stringify({ fatal: safeErrorDetails(error) })}\n`);
  process.exit(1);
};
process.on('uncaughtException', fail);
process.on('unhandledRejection', fail);

let env: ReturnType<typeof loadEnv>;
try {
  env = loadEnv();
} catch (error) {
  // loadEnv's message names the wrong variables, never their values.
  process.stderr.write(`${(error as Error).message}\n`);
  process.exit(1);
}

// On unless PSEUDONYM_DISABLE_HARDENING=true (ADR-047), whatever NODE_ENV says.
const hardening = startupHardening(env, {
  platform: process.platform,
  execArgv: process.execArgv,
  nodeOptions: process.env.NODE_OPTIONS,
  procSelfLimits: readOptional('/proc/self/limits'),
  corePattern: readOptional('/proc/sys/kernel/core_pattern'),
});
if (hardening === undefined) {
  process.stderr.write(
    'hardening off: PSEUDONYM_DISABLE_HARDENING=true; dumps and the debugger are not checked\n',
  );
} else {
  for (const warning of hardening.warnings) process.stderr.write(`hardening warning: ${warning}\n`);
  if (hardening.problems.length > 0) {
    for (const problem of hardening.problems) {
      process.stderr.write(`hardening problem: ${problem}\n`);
    }
    process.exit(1);
  }
}

// A model one `models/` away from one with measured refusals (ADR-041
// section 16, decision B): it starts, but its refusals are not checked.
const modelWarning = modelNameWarning(env);
if (modelWarning !== undefined) process.stderr.write(`provider warning: ${modelWarning}\n`);

// A key going over plain HTTP to a loopback address (ADR-041 section 16,
// amendment item 3): it starts, but says so. Any other plain-HTTP address
// with a key was refused by loadEnv.
const urlWarning = baseUrlWarning(env);
if (urlWarning !== undefined) process.stderr.write(`provider warning: ${urlWarning}\n`);

// No client token on an address others may reach: refused, unless
// PSEUDONYM_ALLOW_NO_TOKEN=true asks for it (ADR-052 amendment). After the
// guard, so a hardening problem is still reported as one.
const tokenRefusal = clientTokenRefusal(env);
if (tokenRefusal !== undefined) {
  process.stderr.write(`client problem: ${tokenRefusal}\n`);
  process.exit(1);
}

// Asked for with PSEUDONYM_ALLOW_NO_TOKEN=true: it starts, and says so.
const tokenWarning = clientTokenWarning(env);
if (tokenWarning !== undefined) process.stderr.write(`client warning: ${tokenWarning}\n`);

// A policy other than "redact everything" (ADR-057): which types it blocks
// or allows, and how many values it allows. Never the values.
const policyLine = policySummary(env);
if (policyLine !== undefined) process.stderr.write(`policy: ${policyLine}\n`);

// An allowed value the gateway would never read as its type (ADR-057
// amendment): it starts, and says which types and how many. Never the values.
const allowLine = allowValuesWarning(env);
if (allowLine !== undefined) process.stderr.write(`policy warning: ${allowLine}\n`);

// Metrics readable by anyone who reaches the port (ADR-058): it starts, and
// says so.
const metricsLine = metricsWarning(env);
if (metricsLine !== undefined) process.stderr.write(`metrics warning: ${metricsLine}\n`);

// Names on: the gateway starts only with a name list that matches its pinned
// hash, model files that match theirs, and a model that loads in its worker
// thread (ADR-036); any of them wrong refuses start-up. Names off never
// calls this, and the name modules, the worker and the runtime are imported
// only inside it.
const names = await nameFinder(env, async () => {
  // A known gap, shown when it applies: on Windows the runtime's telemetry
  // cannot be turned off (ADR-046 amendment D).
  const { runtimeTelemetryNotice } = await import('./gateway/name-worker.js');
  const notice = runtimeTelemetryNotice(process.platform);
  if (notice !== undefined) process.stderr.write(`${notice}\n`);
  const { startNameDetection } = await import('./gateway/names.js');
  const { loadNameModel, MODEL_ROOT, NAME_MODEL } = await import('./gateway/name-model.js');
  return startNameDetection(
    () => loadNameModel(join(MODEL_ROOT, NAME_MODEL.dir)),
    nameOptions(env),
  );
});

const app = buildServer(
  { ...serverConfig(env), ...(names === undefined ? {} : { names }) },
  chatProvider(env),
);

// A stop drains requests in flight, for at most SHUTDOWN_DEADLINE_MS
// (ADR-053). Installed before listening, so no request can arrive first.
const onStopSignal = shutdownHandler({
  close: () => app.close(),
  closeIdle: () => app.server.closeIdleConnections(),
  exit: (code) => process.exit(code),
  log: (line) => process.stderr.write(`${line}\n`),
  deadlineMs: SHUTDOWN_DEADLINE_MS,
});
process.on('SIGTERM', onStopSignal);
process.on('SIGINT', onStopSignal);

await app.listen({ host: env.HOST, port: env.PORT });
