// Stopping without cutting requests in flight (ADR-053). On the first
// SIGTERM or SIGINT the server stops taking connections and lets the
// requests already running end (Fastify's close()), then the process exits.
// A deadline inside Docker's 10 s stop timeout keeps the exit the gateway's
// own rather than a SIGKILL; a second signal exits at once. The name worker
// is never terminated here: it cannot be stopped mid-call (bug-log 68).
// Nothing written names a request; only the signal and the deadline.

/** Inside Docker's default 10 s between SIGTERM and SIGKILL, with 2 s to spare. */
export const SHUTDOWN_DEADLINE_MS = 8_000;

/**
 * How often idle connections are closed while draining (bug-log 78). A
 * keep-alive connection whose request was in flight when close() began
 * becomes idle only afterwards, and nothing else closes it until the
 * keep-alive timeout (72 s in Fastify), so close() would wait that long.
 */
export const IDLE_SWEEP_MS = 100;

export interface ShutdownOptions {
  /** Stops taking connections; resolves once those in flight have ended. */
  readonly close: () => Promise<void>;
  /** Closes every connection with no request on it (Node's closeIdleConnections). */
  readonly closeIdle: () => void;
  readonly exit: (code: number) => void;
  /** Writes one line (no newline needed), to standard error in main.ts. */
  readonly log: (line: string) => void;
  readonly deadlineMs: number;
}

/** The handler for SIGTERM and SIGINT: the first drains, a second exits. */
export function shutdownHandler(options: ShutdownOptions): (signal: NodeJS.Signals) => void {
  let stopping = false;
  return (signal) => {
    if (stopping) {
      options.log(`second ${signal} while shutting down: exiting now`);
      options.exit(1);
      return;
    }
    stopping = true;
    const seconds = options.deadlineMs / 1000;
    options.log(
      `shutting down on ${signal}: finishing requests in flight, for at most ${seconds} s`,
    );
    const deadline = setTimeout(() => {
      options.log(`shutdown deadline of ${seconds} s passed: exiting with requests still open`);
      options.exit(1);
    }, options.deadlineMs);
    const sweep = setInterval(options.closeIdle, IDLE_SWEEP_MS);
    // Neither timer may keep the process alive on its own.
    deadline.unref();
    sweep.unref();
    const finish = (): void => {
      clearTimeout(deadline);
      clearInterval(sweep);
    };
    options.close().then(
      () => {
        finish();
        options.exit(0);
      },
      () => {
        finish();
        options.log('shutdown failed while closing the server: exiting');
        options.exit(1);
      },
    );
  };
}
