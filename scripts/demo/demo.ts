// The browser demo (ADR-063): one message through Pseudonym's real
// redaction and restoration, with the playground's stub in place of a
// model, all inside the page. Nothing is sent anywhere: there is no
// gateway and no provider, only the code they run on the text.
//
// What it shows is what the gateway does to one user message with the
// default policy and names off: the gateway's HTTP layer, its allowlist and
// its errors are not in it (the playground, `npm run playground`, runs the
// real gateway). Bundled by scripts/build-demo.ts.

import { PlaceholderMapping } from '../../src/redaction/mapping.js';
import { redactMessage } from '../../src/redaction/redact.js';
import { restore, StreamRestorer } from '../../src/redaction/restore.js';
import { exampleMessage, MODES, stubReply, type Mode } from '../playground/stub.js';

export { exampleMessage, MODES };

/** The same chunk size as the playground's stub stream. */
export const CHUNK_SIZE = 3;

export interface DemoResult {
  /** What a provider would have received. */
  readonly providerSaw: string;
  /** What the stub answered, in placeholders. */
  readonly providerAnswered: string;
  /** What the user gets back. */
  readonly got: string;
  /** Streamed only: the stub's chunks, and what the restorer gave back for each. */
  readonly providerChunks?: readonly string[];
  readonly clientChunks?: readonly string[];
}

const chunks = (text: string): string[] =>
  Array.from({ length: Math.ceil(text.length / CHUNK_SIZE) }, (_, i) =>
    text.slice(i * CHUNK_SIZE, (i + 1) * CHUNK_SIZE),
  );

/**
 * Redacts `text` into a fresh mapping, has the stub answer the redacted
 * text in `mode`, and restores the answer: whole, or streamed in
 * CHUNK_SIZE pieces through the gateway's streaming restorer. The mapping
 * lives only inside this call, as it lives only inside one request.
 */
export function runDemo(text: string, mode: Mode, stream: boolean): DemoResult {
  if (!(MODES as readonly string[]).includes(mode)) throw new Error('unknown stub mode');
  const mapping = new PlaceholderMapping();
  const providerSaw: string = redactMessage(text, mapping);
  const providerAnswered = stubReply(mode, providerSaw);
  if (!stream) return { providerSaw, providerAnswered, got: restore(providerAnswered, mapping) };

  const restorer = new StreamRestorer(mapping);
  const providerChunks = chunks(providerAnswered);
  const clientChunks = [...providerChunks.map((piece) => restorer.push(piece)), restorer.end()];
  return {
    providerSaw,
    providerAnswered,
    got: clientChunks.join(''),
    providerChunks,
    // An empty piece is a chunk the restorer held back: shown, not hidden.
    clientChunks,
  };
}
