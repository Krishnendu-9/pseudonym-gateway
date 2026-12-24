// The HTTP server: one endpoint, POST /v1/chat/completions, in OpenAI's
// format, streamed (server-sent events) or not.
//
// A request's life, in the route handler below:
//  1. With a rate limit set, the client's address is counted, then with a
//     gateway token set, the token is checked: both before the body is
//     even read.
//  2. Fastify parses the JSON body (application/json only, size-capped);
//     parseChatRequest() refuses any field not on the allowlist.
//  3. The model must be the configured one, and a field the provider was
//     measured refusing is refused here (refusals.ts).
//  4. With names on, person names are found in every client text, or the
//     request is refused.
//  5. One PlaceholderMapping is created, and every client text is redacted
//     into it (each analysed in a worker thread first). A type the policy
//     blocks refuses the request.
//  6. The provider answers in placeholders; restoration puts the values
//     back, and the response is built field by field.
// Every refusal happens before the provider is called. The mapping is only
// reachable from this handler (and a stream's restorer), so it is garbage
// once the response is sent or the stream ends.
//
// Redaction and restoration run in the handler, not in Fastify's hooks:
// onSend only sees the serialised payload, the wrong place to restore.
//
// Streaming: everything up to the provider's first chunk happens before a
// byte is sent, so a failure there (an error status, no answer in time, a
// first chunk we cannot use) is an ordinary HTTP error. After that the
// status, 200, is sent, and a failure becomes an `error` event at the end
// of the stream (stream.ts).
//
// Decisions: ADR-001 (Fastify, and its amendment), ADR-012 (the mapping's
// lifetime), ADR-019 (streaming), ADR-037 (names), ADR-052 (token),
// ADR-057 (policy), ADR-061 (the detection pool), ADR-066 (rate limit).

import { Readable } from 'node:stream';
import Fastify, {
  type FastifyBaseLogger,
  type FastifyInstance,
  type FastifyRequest,
} from 'fastify';
import type { ModelRefusals } from '../providers/openai-compatible.js';
import type { ChatProvider, DroppedExtras, UsageCount } from '../providers/provider.js';
import { PlaceholderMapping } from '../redaction/mapping.js';
import { DEFAULT_POLICY, type RedactionPolicy } from '../redaction/policy.js';
import { restore, StreamRestorer } from '../redaction/restore.js';
import { bearerCheck, invalidToken } from './client-token.js';
import {
  DetectionPool,
  startAnalysisWorker,
  type DetectionPoolOptions,
  type PoolWorker,
} from './detection-pool.js';
import { GatewayError, isProviderRejection, safeErrorDetails, toGatewayError } from './errors.js';
import { loggerOptions, type LogStream } from './logging.js';
import { measureRedaction, Metrics, METRICS_CONTENT_TYPE, streamOutcome } from './metrics.js';
import { RateLimiter, rateLimited } from './rate-limit.js';
import type { NameSpans } from '../redaction/redact.js';
import { redactRequest, requestTexts } from './redact-request.js';
import { refusedParameter } from './refusals.js';
import { parseChatRequest } from './schema.js';
import { sseEvents } from './stream.js';

/** Finds person names in a request's texts (ADR-037; NameDetector in names.ts). */
export interface NameFinder {
  /**
   * The names in each of `texts`, one entry per text, in order. Rejects
   * with NameDetectionUnavailable (503) when they cannot be found.
   */
  find(texts: readonly string[], signal?: AbortSignal): Promise<NameSpans[]>;
  /** False once the name model has crashed, until the process restarts. */
  readonly healthy: boolean;
}

export interface ServerConfig {
  /** The one model requests must name (ADR-014). */
  readonly model: string;
  /** The provider's profile name, for log lines about the provider. */
  readonly providerName: string;
  /**
   * What the provider was measured refusing for this model (ADR-041 section
   * 16, option 3). Absent: nothing is refused before sending.
   */
  readonly refusals?: ModelRefusals;
  /**
   * Set: every chat request must carry `Authorization: Bearer <this>`, or it
   * gets a 401 before its body is read. Absent: no check.
   */
  readonly gatewayToken?: string;
  /**
   * Set: at most this many chat requests per client address per minute,
   * then a 429 with Retry-After, before the token check. Absent:
   * no limit, the default for a gateway behind one application.
   */
  readonly rateLimitPerMinute?: number;
  readonly bodyLimit: number;
  readonly restoreInUnsafeRegions: boolean;
  readonly placeholderInstruction: boolean;
  /**
   * Names on: every request's names are found first, and a request whose
   * names cannot be found is refused (ADR-036). Absent: no name step at all.
   */
  readonly names?: NameFinder;
  /**
   * What each detected type gets: redacted, blocked (422, nothing sent) or
   * allowed. Absent: everything is redacted.
   */
  readonly policy?: RedactionPolicy;
  /** True: GET /metrics, counts and timings only (ADR-058). Absent: no route, no hook. */
  readonly metrics?: boolean;
  /**
   * Detection in a pool of worker threads, so that it never holds
   * the event loop. serverConfig() always sets it. Absent: each text is
   * analysed on the event loop, as before the pool (most tests).
   */
  readonly detection?: DetectionPoolOptions;
  readonly logLevel: string;
  /** Where log lines go; stdout when omitted. Tests capture them here. */
  readonly logStream?: LogStream;
}

/**
 * One `info` line per answer that carried `extra_content` (ADR-041 section
 * 15, decision 3): how many, and each thought signature's length, nothing
 * else. The metrics do not count these, so the count is the
 * number of these lines; the content itself was dropped by the adapter.
 */
function logDropped(log: FastifyBaseLogger, dropped: DroppedExtras | undefined): void {
  if (dropped === undefined || dropped.extraContent === 0) return;
  log.info(
    {
      extraContent: dropped.extraContent,
      thoughtSignatureLengths: dropped.thoughtSignatureLengths,
    },
    'provider extra content dropped',
  );
}

/**
 * One `warn` line for a stream whose usage counts went down from one chunk
 * to the next (bug-log 75; ADR-041 section 16): the last usage was passed on
 * anyway, never a failure. The provider's name and which counts went down,
 * by name (`prompt`, `completion`, `total`): never their values, which
 * would weakly track the length of the input, and never a body.
 */
function logUsageDecreased(
  log: FastifyBaseLogger,
  provider: string,
  decreased: readonly UsageCount[] | undefined,
): void {
  if (decreased !== undefined && decreased.length > 0) {
    log.warn({ provider, decreased }, 'provider usage counts decreased');
  }
}

const CHAT_PATH = '/v1/chat/completions';

/**
 * Yields `events`, then runs `done` however the stream ends, with whether
 * every event was taken (false when the consumer stopped early).
 */
async function* thenRun(
  events: AsyncGenerator<string>,
  done: (finished: boolean) => void,
): AsyncGenerator<string> {
  let finished = false;
  try {
    yield* events;
    finished = true;
  } finally {
    done(finished);
  }
}

/**
 * `startDetectionWorker` starts one detection thread; tests replace it.
 * With `config.detection` set, the server is ready only once every thread
 * is (a thread that does not start refuses start-up), and closing it stops
 * them.
 */
export function buildServer(
  config: ServerConfig,
  provider: ChatProvider,
  startDetectionWorker: () => PoolWorker = startAnalysisWorker,
): FastifyInstance {
  const app = Fastify({
    bodyLimit: config.bodyLimit,
    logger: loggerOptions(config.logLevel, config.logStream),
  });

  const pool =
    config.detection === undefined
      ? undefined
      : new DetectionPool(config.detection, startDetectionWorker);
  if (pool !== undefined) {
    app.addHook('onReady', async () => pool.ready());
    app.addHook('onClose', async () => pool.close());
  }

  // Fastify parses text/plain by default; only JSON is accepted (415 otherwise).
  app.removeContentTypeParser('text/plain');

  app.setErrorHandler((error, request, reply) => {
    const safe = toGatewayError(error, config.bodyLimit);
    const details = { error: safeErrorDetails(error), statusCode: safe.statusCode };
    if (safe.statusCode >= 500) request.log.error(details, 'request failed');
    else if (isProviderRejection(error)) {
      request.log.warn(
        { ...details, provider: config.providerName },
        'provider rejected the request',
      );
    } else request.log.info(details, 'request rejected');
    return reply.code(safe.statusCode).headers(safe.headers).send(safe.body());
  });

  // The URL is never echoed: it could carry a query string.
  app.setNotFoundHandler((_request, reply) =>
    reply.code(404).send(new GatewayError(404, 'not_found', 'unknown endpoint').body()),
  );

  // Unhealthy once the name model has crashed: it is not restarted, so the
  // process has to be. Or once no detection thread is left
  // (ADR-061): one that crashes is replaced, one that cannot start is not.
  app.get('/health', (_request, reply) =>
    (config.names === undefined || config.names.healthy) && (pool === undefined || pool.healthy)
      ? reply.send({ status: 'ok' })
      : reply.code(503).send({ status: 'unhealthy' }),
  );

  // onRequest runs before the body is read: a request without the token is
  // refused whatever it carries, and nothing of it is parsed.
  const authorized =
    config.gatewayToken === undefined ? undefined : bearerCheck(config.gatewayToken);
  const onRequest = async (request: FastifyRequest): Promise<void> => {
    if (authorized !== undefined && !authorized(request.headers.authorization)) {
      throw invalidToken();
    }
  };

  // The optional limit per address, on chat only and ahead of the
  // token check, so that a flood of wrong tokens is limited too. The address
  // is the socket's: behind a proxy every client shares one.
  const limiter =
    config.rateLimitPerMinute === undefined
      ? undefined
      : new RateLimiter(config.rateLimitPerMinute);
  const limit = async (request: FastifyRequest): Promise<void> => {
    const retryAfter = limiter?.take(request.ip) ?? 0;
    if (retryAfter > 0) throw rateLimited(retryAfter);
  };

  // Metrics: only when asked for. The route takes the same token
  // check as chat; the hook counts chat requests only, once each has been
  // answered in full (a client that leaves mid-answer is not counted).
  const metrics = config.metrics === true ? new Metrics() : undefined;
  const streamed = new WeakMap<FastifyRequest, boolean>();
  if (metrics !== undefined) {
    app.addHook('onClose', async () => metrics.close());
    app.addHook('onResponse', async (request, reply) => {
      if (request.routeOptions.url !== CHAT_PATH) return;
      const stream = streamed.get(request);
      const label = stream === undefined ? 'unknown' : stream ? 'true' : 'false';
      metrics.request(reply.statusCode, label, reply.elapsedTime / 1000);
    });
    app.get('/metrics', { onRequest }, (_request, reply) =>
      reply.header('content-type', METRICS_CONTENT_TYPE).send(metrics.render()),
    );
  }

  app.post(CHAT_PATH, { onRequest: [limit, onRequest] }, async (request, reply) => {
    const chat = parseChatRequest(request.body);
    streamed.set(request, chat.stream === true);
    if (chat.model !== config.model) {
      throw new GatewayError(
        400,
        'model_not_found',
        'model does not match the model this gateway is configured to use',
      );
    }
    // Option 3: a measured refusal is refused here, before names, redaction
    // or the provider, so such a request sends nothing (ADR-041 section 16).
    const refused = refusedParameter(chat, config.refusals);
    if (refused !== undefined) throw refused;

    // A client that disconnects should not keep a provider call running, nor
    // a place in the name queue.
    const controller = new AbortController();
    reply.raw.on('close', () => {
      if (!reply.raw.writableFinished) controller.abort();
    });

    // Names first, on exactly the texts that will be redacted. A failure
    // here is a 503 before the provider is ever called.
    const names = config.names && (await config.names.find(requestTexts(chat), controller.signal));

    const mapping = new PlaceholderMapping();
    // A blocked type refuses the request here (422), before the provider.
    // With metrics on, its time and any block are recorded. With
    // the pool, each text is analysed in a thread first; a pool
    // that cannot answer is a 503, and nothing is sent.
    const outbound = await measureRedaction(metrics, async () => {
      const texts = requestTexts(chat);
      const analyses =
        pool &&
        (await pool.analyse(
          texts,
          texts.map((_text, i) => names?.[i]?.spans),
          (config.policy ?? DEFAULT_POLICY).allow,
          controller.signal,
        ));
      return redactRequest(chat, mapping, {
        placeholderInstruction: config.placeholderInstruction,
        ...(names === undefined ? {} : { names }),
        ...(config.policy === undefined ? {} : { policy: config.policy }),
        ...(analyses === undefined ? {} : { analyses }),
      });
    });
    metrics?.redacted(mapping.countsByNamespace());
    const restoreOptions = { restoreInUnsafeRegions: config.restoreInUnsafeRegions };

    if (chat.stream === true) {
      const includeUsage = chat.stream_options?.include_usage === true;
      const stream = await provider.stream(outbound, controller.signal, { includeUsage });
      // Whether an `error` event ended the stream, for its outcome (ADR-058
      // amendment): the status, 200, went out before it could fail.
      let failed = false;
      const events = sseEvents(stream, {
        model: config.model,
        includeUsage,
        restorer: new StreamRestorer(mapping, restoreOptions),
        refusalRestorer: new StreamRestorer(mapping, restoreOptions),
        onError: (error) => {
          failed = true;
          const safe = toGatewayError(error, config.bodyLimit);
          const details = { error: safeErrorDetails(error), code: safe.code };
          if (controller.signal.aborted) request.log.info(details, 'stream ended: client left');
          else request.log.error(details, 'stream failed');
          return safe;
        },
      });
      return reply
        .header('content-type', 'text/event-stream; charset=utf-8')
        .header('cache-control', 'no-cache')
        .send(
          Readable.from(
            thenRun(events, (finished) => {
              logDropped(request.log, stream.dropped?.());
              logUsageDecreased(request.log, config.providerName, stream.usageDecreased?.());
              metrics?.streamEnded(streamOutcome(finished, controller.signal.aborted, failed));
            }),
          ),
        );
    }

    const result = await provider.complete(outbound, controller.signal);
    logDropped(request.log, result.dropped);
    // A refusal is model text like content: restored, with restoration
    // safety, as a text of its own (ADR-041 section 15, decision 1). As in
    // OpenAI's response, `refusal` is on every message, null when there is
    // none (the specification lists it as required).
    const content =
      result.content === null ? null : restore(result.content, mapping, restoreOptions);
    const refusal =
      result.refusal === undefined ? null : restore(result.refusal, mapping, restoreOptions);

    return {
      id: result.id,
      object: 'chat.completion',
      created: result.created,
      model: config.model,
      choices: [
        {
          index: 0,
          message: { role: 'assistant', content, refusal },
          finish_reason: result.finishReason,
        },
      ],
      ...(result.usage === undefined ? {} : { usage: result.usage }),
    };
  });

  return app;
}
