// Turns a validated request into what the provider receives (ADR-014).
//
// Every piece of client text goes through redactMessage() against the one
// per-request mapping, in a fixed order: messages in conversation order
// (each message's text parts in order), then `stop`. That order is what
// makes numbering deterministic and means appending a message never
// renumbers an earlier one. `stop` comes last because it only matters to
// this one request; a stop sequence containing a value is redacted to the
// same placeholder the model will actually write, so it still matches.
//
// Text parts are joined into one string before detection, and that one
// string is what is sent. Detection therefore runs on exactly the text the
// provider receives: a value split across two parts cannot slip through
// because each half looked harmless on its own. The separator is a space,
// not a newline: spaces are number separators to the detectors, so a card
// split at a group boundary (`4111 1111` + `1111 1111`) is one card again.
// A newline would also work since ADR-030 (numbers wrapped onto the next
// line), but only under that ADR's narrower rules, so a space it stays.

import type {
  ProviderChatRequest,
  ProviderMessage,
  SamplingOptions,
} from '../providers/provider.js';
import type { DetectionType } from '../detection/types.js';
import type { PlaceholderMapping } from '../redaction/mapping.js';
import { PolicyBlockedError, type RedactionPolicy } from '../redaction/policy.js';
import {
  applyAnalysis,
  NameTextMismatchError,
  redactMessage,
  type MessageAnalysis,
  type NameSpans,
  type RedactedText,
} from '../redaction/redact.js';
import { RequestBlocked } from './errors.js';
import { PLACEHOLDER_INSTRUCTION } from './instruction.js';
import type { ChatMessage, ChatRequest } from './schema.js';

/** The separator between a message's text parts (see above). */
export const PART_SEPARATOR = ' ';

const messageText = (content: ChatMessage['content']): string =>
  typeof content === 'string' ? content : content.map((part) => part.text).join(PART_SEPARATOR);

function samplingOptions(request: ChatRequest): SamplingOptions {
  const options: Record<string, unknown> = {};
  const copy = (key: keyof SamplingOptions, value: unknown): void => {
    if (value !== null && value !== undefined) options[key] = value;
  };
  copy('temperature', request.temperature);
  copy('top_p', request.top_p);
  copy('max_tokens', request.max_completion_tokens ?? request.max_tokens);
  copy('seed', request.seed);
  copy('frequency_penalty', request.frequency_penalty);
  copy('presence_penalty', request.presence_penalty);
  copy('reasoning_effort', request.reasoning_effort);
  copy('response_format', request.response_format);
  return options as SamplingOptions;
}

/**
 * Every piece of client text, in the order redactRequest() redacts it: each
 * message's text (its parts joined), then each stop sequence. The name
 * finder runs on exactly these strings (ADR-037), so the names it finds
 * belong to the text that is redacted and sent.
 */
export function requestTexts(request: ChatRequest): string[] {
  const stop = typeof request.stop === 'string' ? [request.stop] : (request.stop ?? []);
  return [...request.messages.map((message) => messageText(message.content)), ...stop];
}

export interface RedactRequestOptions {
  /** Add PLACEHOLDER_INSTRUCTION when the request contains any placeholder (ADR-017). */
  readonly placeholderInstruction: boolean;
  /**
   * With names on: the names found in requestTexts(request), one entry per
   * text, in the same order (ADR-037). Each must carry its own text.
   */
  readonly names?: readonly NameSpans[];
  /** What each type gets (ADR-057). Absent: everything is redacted. */
  readonly policy?: RedactionPolicy;
  /**
   * The detection pool's analysis of each of requestTexts(request), in the
   * same order (ADR-061), names already included. Absent: each text is
   * analysed here, on the event loop.
   */
  readonly analyses?: readonly MessageAnalysis[];
}

/** Analyses that do not belong to this request's texts: a bug, refused with a 500. */
export class AnalysisMismatchError extends Error {
  constructor() {
    super('the analyses do not belong to the texts being redacted');
    this.name = 'AnalysisMismatchError';
  }
}

/**
 * Throws RequestBlocked (422) when any text holds a type the policy blocks.
 * Every text is still checked first, so the error names every blocked type
 * in the request, not only the first message's. Nothing has been sent.
 */
export function redactRequest(
  request: ChatRequest,
  mapping: PlaceholderMapping,
  options: RedactRequestOptions,
): ProviderChatRequest {
  const texts = requestTexts(request);
  const { names, policy, analyses } = options;
  if (names !== undefined && names.length !== texts.length) throw new NameTextMismatchError();
  if (analyses !== undefined && analyses.length !== texts.length) throw new AnalysisMismatchError();
  const blocked: DetectionType[] = [];
  const redacted: RedactedText[] = [];
  for (const [i, text] of texts.entries()) {
    try {
      redacted.push(
        analyses === undefined
          ? redactMessage(text, mapping, names?.[i], policy)
          : applyAnalysis(text, analyses[i]!, mapping, policy),
      );
    } catch (error) {
      if (!(error instanceof PolicyBlockedError)) throw error;
      blocked.push(...error.types);
    }
  }
  // Deduplicated and in DETECTION_TYPES order by PolicyBlockedError.
  if (blocked.length > 0) throw new RequestBlocked(new PolicyBlockedError(blocked).types);

  const messages: ProviderMessage[] = request.messages.map((message, i) => ({
    role: message.role,
    content: redacted[i]!,
  }));

  const stop: RedactedText[] | undefined =
    request.stop === undefined || request.stop === null
      ? undefined
      : redacted.slice(request.messages.length);

  // Added after redaction, so its own text is never treated as a literal.
  if (options.placeholderInstruction && mapping.size > 0) {
    messages.unshift({ role: 'system', content: PLACEHOLDER_INSTRUCTION });
  }

  return {
    messages,
    options: samplingOptions(request),
    ...(stop === undefined ? {} : { stop }),
  };
}
