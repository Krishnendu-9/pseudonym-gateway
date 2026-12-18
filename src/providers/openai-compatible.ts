// The adapter for a provider's OpenAI-compatible chat completions endpoint
// (`POST {base}/chat/completions`). Phase 7b (ADR-041, option A): the code
// every such provider needs lives here, moved from ollama.ts without a
// logic change; what differs between providers is a ProviderProfile, which
// holds data only and gains an entry only from a measured difference. The
// providers themselves (ollama.ts) say what their streams look like.
//
// The request body is built field by field from the ProviderChatRequest,
// never by spreading what the client sent, and no client header is
// forwarded. The response is read into our own shape; every field the
// provider adds beyond it (Ollama's `reasoning`, `timings`, `_debug_info`,
// for example) is dropped (ADR-014). The drop is the field-by-field
// construction of the result and of every event, not Zod's default of
// stripping unknown keys: a looser schema would still drop them, and
// test/integration/gemini-recordings.test.ts replays the 12 recorded Gemini
// answers to check that it does. One extra field is read on purpose:
// `extra_content` (Gemini's; in every recording
// `{google: {thought_signature}}`), only to count it and measure the
// signature's length, never to keep it (ADR-041 section 15, decision 3).
// Every failure becomes a ProviderError
// that names the kind of failure only. Each call reads at most its own size
// cap: `maxResponseBytes` for `complete`, `maxStreamBytes` for `stream`
// (ADR-020).
//
// Timeouts (ADR-019): `complete` has one deadline for the whole call.
// `stream` has one for every wait instead: for the response headers, then
// for each next piece of the body. A stream that keeps arriving may take
// as long as it needs; a stream that stops for longer than the timeout
// fails. Time spent waiting for our own client to read is not counted: the
// clock only runs while a read from the provider is pending.
//
// A refusal the provider names in `refusal` (ADR-041 section 15, decision
// 1) is kept as a text of its own beside `content`: `message.refusal` when
// not streamed, `delta.refusal` pieces when streamed. An empty `refusal`
// names nothing. An answer that finishes `stop` with no text and names no
// refusal (not streamed: `content` null or ""; streamed: no content or
// refusal piece before the finish) is the `empty_response` failure, the
// same on both paths: it may be a refusal or an empty answer (section 15,
// the empty `stop` ruling). With `length` or `content_filter` an answer
// with no text is kept, since the finish reason says why.
//
// What a stream must look like: `data: <chunk>` events; `delta.content` and
// `delta.refusal` strings, empty or left out; one chunk carries
// `finish_reason`; then `data: [DONE]`. `usage` may be on any chunk, any
// number of times: OpenAI's form is one `choices: []` chunk after the
// finish, Gemini's is running totals on every chunk (bug-log 75); the last
// one is passed on. A stream that ends before `[DONE]` is a failure, never a
// short answer (Ollama ends a stream that failed midway without it; see
// ollama.ts), and an OpenAI-style `data: {"error": …}` event is a failure
// too.

import { z } from 'zod';
import { CappedReader, rejectDeclaredTooLarge } from './body.js';
import type {
  ChatProvider,
  DroppedExtras,
  ProviderChatRequest,
  ProviderChatResult,
  ProviderFailure,
  ProviderStream,
  ProviderStreamEvent,
  ProviderUsage,
  StreamOptions,
  UsageCount,
} from './provider.js';
import { ProviderError } from './provider.js';
import { SseParser } from './sse.js';

export interface OpenAICompatibleConfig {
  /** Base of the OpenAI-compatible API, e.g. `http://localhost:11434/v1`. */
  readonly baseUrl: string;
  readonly model: string;
  /** Sent as `Authorization: Bearer <key>`, only when set (local Ollama needs none). */
  readonly apiKey?: string | undefined;
  readonly timeoutMs: number;
  /** The size cap in bytes for a non-streamed response (ADR-020). */
  readonly maxResponseBytes: number;
  /**
   * The size cap in bytes for a streamed response, counted on the wire
   * (ADR-020). Separate, and much larger: every streamed token is its own
   * chunk of about 200 bytes, and reasoning tokens are chunks too.
   */
  readonly maxStreamBytes: number;
}

/**
 * What differs between providers, as data only (ADR-041, option A). A
 * profile starts with its name and gains an entry only from a difference
 * measured on that provider, never from what its documentation leaves
 * unsaid.
 */
export interface ProviderProfile {
  /** Names the provider in logs. */
  readonly name: string;
  /**
   * Fields and values the provider was measured refusing, keyed by the
   * exact model name (ADR-041 section 16, decisions B and C). The gateway
   * refuses them itself before sending anything (option 3).
   */
  readonly refusals?: Readonly<Record<string, ModelRefusals>>;
}

/** The request fields a refusal can be recorded for. */
export const REFUSABLE_FIELDS = [
  'seed',
  'frequency_penalty',
  'presence_penalty',
  'reasoning_effort',
] as const;
export type RefusableField = (typeof REFUSABLE_FIELDS)[number];

/**
 * One measured refusal, in one of three kinds (ADR-041 section 16, decision
 * C): refused at any value, refused unless the value is 0, or refused at the
 * listed values. Data only. `probes` names the recordings it rests on
 * (`attempt-N/id`, under test/fixtures/gemini-7b/).
 *
 * A `values` rule may also list the values measured accepted, but only when
 * `values` and `accepted` together are every value the gateway accepts for
 * that field, each measured (checked by the profile's test). The refusal's
 * message then names them (ADR-041, result of the s1/p09 pair).
 */
export type RefusalRule =
  | { readonly kind: 'any'; readonly probes: readonly string[] }
  | { readonly kind: 'nonzero'; readonly probes: readonly string[] }
  | {
      readonly kind: 'values';
      readonly values: readonly (string | number)[];
      readonly accepted?: readonly (string | number)[];
      readonly probes: readonly string[];
    };

/** Every measured refusal for one model. */
export type ModelRefusals = Readonly<Partial<Record<RefusableField, RefusalRule>>>;

/** No single streamed event may be larger than this (ADR-020). Ollama's
 * chunks are a few hundred bytes. This, not `maxStreamBytes`, is what bounds
 * the memory a stream can take. */
export const MAX_EVENT_BYTES = 65_536;

const finishReason = z.enum(['stop', 'length', 'content_filter']);

const usageSchema = z.object({
  prompt_tokens: z.number(),
  completion_tokens: z.number(),
  total_tokens: z.number(),
});

const responseSchema = z.object({
  id: z.string(),
  created: z.number(),
  choices: z
    .array(
      z.object({
        message: z.object({
          content: z.string().nullable(),
          refusal: z.string().nullish(),
          tool_calls: z.array(z.unknown()).max(0).nullish(),
          // Read only to be counted (tally), never kept.
          extra_content: z.unknown().optional(),
        }),
        finish_reason: finishReason,
      }),
    )
    .length(1),
  usage: usageSchema.optional(),
});

const chunkSchema = z.object({
  id: z.string(),
  created: z.number(),
  // Empty in the usage chunk.
  choices: z
    .array(
      z.object({
        delta: z.object({
          content: z.string().nullish(),
          refusal: z.string().nullish(),
          tool_calls: z.array(z.unknown()).max(0).nullish(),
          // Read only to be counted (tally), never kept.
          extra_content: z.unknown().optional(),
        }),
        finish_reason: finishReason.nullish(),
      }),
    )
    .max(1),
  usage: usageSchema.nullish(),
});

type Chunk = z.infer<typeof chunkSchema>;

function requestBody(
  model: string,
  request: ProviderChatRequest,
  stream: StreamOptions | undefined,
): string {
  return JSON.stringify({
    model,
    messages: request.messages.map(({ role, content }) => ({ role, content })),
    stream: stream !== undefined,
    ...(stream?.includeUsage ? { stream_options: { include_usage: true } } : {}),
    ...request.options,
    ...(request.stop === undefined ? {} : { stop: request.stop }),
  });
}

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value);

interface Tally {
  extraContent: number;
  readonly thoughtSignatureLengths: number[];
}

const emptyTally = (): Tally => ({ extraContent: 0, thoughtSignatureLengths: [] });

/**
 * Counts one `extra_content` value and, if it has one, measures its
 * `google.thought_signature`: the count and the length are all that is kept
 * (ADR-041 section 15, decision 3).
 */
function tally(into: Tally, extra: unknown): void {
  if (extra === undefined || extra === null) return;
  into.extraContent++;
  const google = isRecord(extra) ? extra.google : undefined;
  const signature = isRecord(google) ? google.thought_signature : undefined;
  if (typeof signature === 'string') into.thoughtSignatureLengths.push(signature.length);
}

const snapshot = (from: Tally): DroppedExtras => ({
  extraContent: from.extraContent,
  thoughtSignatureLengths: [...from.thoughtSignatureLengths],
});

function parseChunk(data: string): Chunk {
  let json: unknown;
  try {
    json = JSON.parse(data);
  } catch {
    throw new ProviderError('bad_response');
  }
  if (isRecord(json) && Object.hasOwn(json, 'error')) throw new ProviderError('stream_error');
  const parsed = chunkSchema.safeParse(json);
  if (!parsed.success) throw new ProviderError('bad_response');
  return parsed.data;
}

/** What one chunk says, in the order the contract needs. */
function* chunkEvents(chunk: Chunk): Generator<ProviderStreamEvent> {
  const [choice] = chunk.choices;
  if (choice?.delta.content) yield { type: 'content', text: choice.delta.content };
  if (choice?.delta.refusal) yield { type: 'refusal', text: choice.delta.refusal };
  if (choice?.finish_reason) yield { type: 'finish', reason: choice.finish_reason };
  if (chunk.usage) yield { type: 'usage', usage: chunk.usage };
}

/**
 * The chunks of a stream, up to `[DONE]`. `read` waits for the next bytes
 * (under the per-wait timeout) and turns any failure into a ProviderError.
 * The body is released however the iteration ends.
 */
async function* readChunks(
  reader: CappedReader,
  read: () => Promise<Uint8Array | undefined>,
): AsyncGenerator<Chunk> {
  const parser = new SseParser(MAX_EVENT_BYTES);
  try {
    for (;;) {
      const bytes = await read();
      if (bytes === undefined) throw new ProviderError('bad_response');
      let events;
      try {
        events = parser.push(bytes);
      } catch {
        // The only thing push() throws: SseEventTooLargeError.
        throw new ProviderError('too_large');
      }
      for (const event of events) {
        if (event.data === '[DONE]') return;
        yield parseChunk(event.data);
      }
    }
  } finally {
    await reader.cancel();
  }
}

/** Each usage count's name and its field, in the order they are reported. */
const USAGE_COUNTS = [
  ['prompt', 'prompt_tokens'],
  ['completion', 'completion_tokens'],
  ['total', 'total_tokens'],
] as const satisfies readonly (readonly [UsageCount, keyof ProviderUsage])[];

/** Which counts went down across a stream's chunks, by name. */
interface UsageSeen {
  readonly decreased: Set<UsageCount>;
}

/** Adds to `into` the name of every count that is lower in `next` than in `previous`. */
function noteDecreases(into: Set<UsageCount>, previous: ProviderUsage, next: ProviderUsage): void {
  for (const [name, field] of USAGE_COUNTS) if (next[field] < previous[field]) into.add(name);
}

/** The names in `seen`, in USAGE_COUNTS order. */
const decreasedNames = (seen: UsageSeen): UsageCount[] =>
  USAGE_COUNTS.map(([name]) => name).filter((name) => seen.decreased.has(name));

/**
 * Turns chunks into events, enforcing the order ProviderStream promises,
 * and counts each chunk's `extra_content` into `dropped`.
 *
 * Usage may come on any chunk, any number of times (bug-log 75; ADR-041
 * section 16, the amendment on part 1's open items, item 1): Gemini sends
 * running totals on every chunk, the finish chunk included, and no
 * usage-only chunk. The last usage is kept and yielded once, after the
 * provider's `[DONE]`, so a stream that fails passes none on. Counts that go
 * down from one usage to the next are recorded in `usageSeen` by name, never
 * a failure.
 */
async function* streamEvents(
  first: Chunk,
  rest: AsyncGenerator<Chunk>,
  dropped: Tally,
  usageSeen: UsageSeen,
): AsyncGenerator<ProviderStreamEvent> {
  let finished = false;
  let usage: ProviderUsage | undefined;
  let text = false;
  try {
    for (let chunk: Chunk | undefined = first; chunk !== undefined;) {
      tally(dropped, chunk.choices[0]?.delta.extra_content);
      for (const event of chunkEvents(chunk)) {
        if (event.type === 'usage') {
          if (usage !== undefined) noteDecreases(usageSeen.decreased, usage, event.usage);
          usage = event.usage;
          continue;
        }
        if (finished) throw new ProviderError('bad_response');
        if (event.type === 'content' || event.type === 'refusal') text = true;
        if (event.type === 'finish' && event.reason === 'stop' && !text) {
          throw new ProviderError('empty_response');
        }
        if (event.type === 'finish') finished = true;
        yield event;
      }
      const next = await rest.next();
      chunk = next.done ? undefined : next.value;
    }
    if (!finished) throw new ProviderError('bad_response');
    if (usage !== undefined) yield { type: 'usage', usage };
  } finally {
    await rest.return(undefined);
  }
}

/**
 * The controller whose signal one call gives `fetch` and its body reader:
 * aborted when the caller's `signal` is, and by the call's own timeout.
 * One plain controller rather than `AbortSignal.any` over the caller's
 * signal and `AbortSignal.timeout`: it is held by the listener on the
 * caller's signal and by each pending timeout's callback, so whether an
 * abort arrives never depends on what a garbage collection keeps (bug-log
 * 83, where a collection did break the path from the abort to a body read
 * inside `fetch`; the reader now watches the signal itself).
 */
function abortedWith(signal: AbortSignal): AbortController {
  const upstream = new AbortController();
  if (signal.aborted) upstream.abort();
  else signal.addEventListener('abort', () => upstream.abort(), { once: true });
  return upstream;
}

/** A ChatProvider for one OpenAI-compatible endpoint, carrying its profile. */
export function createOpenAICompatibleProvider(
  config: OpenAICompatibleConfig,
  profile: ProviderProfile,
): ChatProvider & { readonly profile: ProviderProfile } {
  const url = new URL(
    'chat/completions',
    config.baseUrl.endsWith('/') ? config.baseUrl : `${config.baseUrl}/`,
  );

  async function post(body: string, signal: AbortSignal, maxBytes: number): Promise<Response> {
    const response = await fetch(url, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        ...(config.apiKey === undefined ? {} : { authorization: `Bearer ${config.apiKey}` }),
      },
      body,
      signal,
      // Only the configured address ever gets the request (ADR-051): a
      // redirect rejects, and is named `unavailable` like any other failure
      // to reach the provider. Nothing of it (status, Location) is kept.
      redirect: 'error',
    });
    if (!response.ok) {
      // The body can echo the prompt: never read it into anything we keep.
      await response.body?.cancel();
      throw new ProviderError('http', response.status);
    }
    await rejectDeclaredTooLarge(response, maxBytes);
    return response;
  }

  return {
    profile,
    async complete(request: ProviderChatRequest, signal: AbortSignal): Promise<ProviderChatResult> {
      const upstream = abortedWith(signal);
      let timedOut = false;
      const timer = setTimeout(() => {
        timedOut = true;
        upstream.abort();
      }, config.timeoutMs);
      const failure = (): ProviderFailure =>
        timedOut ? 'timeout' : signal.aborted ? 'aborted' : 'unavailable';

      let text: string;
      let reader: CappedReader | undefined;
      try {
        const response = await post(
          requestBody(config.model, request, undefined),
          upstream.signal,
          config.maxResponseBytes,
        );
        reader = new CappedReader(response.body, config.maxResponseBytes, upstream.signal);
        text = await reader.text();
      } catch (error) {
        await reader?.cancel();
        if (error instanceof ProviderError) throw error;
        throw new ProviderError(failure());
      } finally {
        clearTimeout(timer);
      }

      let json: unknown;
      try {
        json = JSON.parse(text);
      } catch {
        throw new ProviderError('bad_response');
      }
      const parsed = responseSchema.safeParse(json);
      if (!parsed.success) throw new ProviderError('bad_response');

      const [choice] = parsed.data.choices;
      const { content, refusal } = choice!.message;
      // No text, no refusal named, and nothing in the finish reason to say
      // why: a refusal or an empty answer, which cannot be told apart.
      if (!content && !refusal && choice!.finish_reason === 'stop') {
        throw new ProviderError('empty_response');
      }
      const dropped = emptyTally();
      tally(dropped, choice!.message.extra_content);
      return {
        id: parsed.data.id,
        created: parsed.data.created,
        content: refusal && content === '' ? null : content,
        ...(refusal ? { refusal } : {}),
        finishReason: choice!.finish_reason,
        ...(parsed.data.usage === undefined ? {} : { usage: parsed.data.usage }),
        ...(dropped.extraContent > 0 ? { dropped: snapshot(dropped) } : {}),
      };
    },

    async stream(
      request: ProviderChatRequest,
      signal: AbortSignal,
      options: StreamOptions,
    ): Promise<ProviderStream> {
      const upstream = abortedWith(signal);
      let timedOut = false;
      const failure = (): ProviderFailure =>
        timedOut ? 'timeout' : signal.aborted ? 'aborted' : 'unavailable';
      // One wait under the timeout; any failure that is not already a
      // ProviderError is named by which signal fired.
      const wait = async <T>(pending: () => Promise<T>): Promise<T> => {
        const timer = setTimeout(() => {
          timedOut = true;
          upstream.abort();
        }, config.timeoutMs);
        try {
          return await pending();
        } catch (error) {
          if (error instanceof ProviderError) throw error;
          throw new ProviderError(failure());
        } finally {
          clearTimeout(timer);
        }
      };

      const response = await wait(() =>
        post(requestBody(config.model, request, options), upstream.signal, config.maxStreamBytes),
      );
      if (!/^text\/event-stream\b/i.test(response.headers.get('content-type') ?? '')) {
        await response.body?.cancel();
        throw new ProviderError('bad_response');
      }

      const reader = new CappedReader(response.body, config.maxStreamBytes, upstream.signal);
      const chunks = readChunks(reader, () => wait(() => reader.next()));
      const first = await chunks.next();
      if (first.done) throw new ProviderError('bad_response');
      const dropped = emptyTally();
      const usageSeen: UsageSeen = { decreased: new Set() };
      return {
        id: first.value.id,
        created: first.value.created,
        events: streamEvents(first.value, chunks, dropped, usageSeen),
        dropped: () => snapshot(dropped),
        usageDecreased: () => decreasedNames(usageSeen),
      };
    },
  };
}
