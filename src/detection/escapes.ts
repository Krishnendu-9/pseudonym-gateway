// JSON escape sequences, read as the characters they stand for (ADR-068).
//
// People paste JSON: logs, API answers, database rows. In it a line break is
// written as a backslash and an "n", so a PAN on a new line looks glued to a
// letter, and any character may be written as a backslash, "u" and four hex
// digits, so an "@" may not be there to find. detect() reads such a text a
// second time in the form built here, and adds what it finds.
//
// Any number of backslashes is read as one: JSON inside a JSON string
// doubles them. That can read an escape into text that has none (a Windows
// path), which is safe because this reading only ever adds detections.

import type { Span } from './normalise.js';

// Always matches at a backslash, escape or not, so that a long run of
// backslashes is read once.
const BACKSLASHES = /\\+(?:u([0-9a-fA-F]{4})|(["/bfnrt]))?/g;

const SHORT: Readonly<Record<string, string>> = {
  '"': '"',
  '/': '/',
  b: '\b',
  f: '\f',
  n: '\n',
  r: '\r',
  t: '\t',
};

interface Escape extends Span {
  /** Its place in the decoded text. */
  readonly at: number;
  /** Written as one letter or mark, not as "u" and four digits. */
  readonly short: boolean;
}

export class DecodedText {
  readonly text: string;
  /** Every escape, in order; its span is in the original. */
  readonly #escapes: readonly Escape[];

  constructor(text: string, escapes: readonly Escape[]) {
    this.text = text;
    this.#escapes = escapes;
  }

  /** Maps a span of the decoded text to the original, taking whole escapes. */
  toOriginal({ start, end }: Span): Span {
    return { start: this.#original(start).start, end: this.#original(end - 1).end };
  }

  /**
   * Whether `span` of the original is only the letter of a short escape:
   * the "n" of a line break is not a value. Never true of a "u" escape: its
   * digits may belong to a value written after a broken one.
   */
  isEscapeLetter({ start, end }: Span): boolean {
    const escape = this.#escapes[this.#lastBefore((e) => e.start <= start)];
    return escape?.short === true && end <= escape.end;
  }

  // Where the decoded code unit `at` was written.
  #original(at: number): Span {
    const escape = this.#escapes[this.#lastBefore((e) => e.at <= at)];
    if (escape === undefined) return { start: at, end: at + 1 };
    if (escape.at === at) return escape;
    const start = escape.end + (at - escape.at - 1);
    return { start, end: start + 1 };
  }

  // The last escape that passes `test`, which passes and then fails along
  // the list; -1 if none does.
  #lastBefore(test: (escape: Escape) => boolean): number {
    let lo = 0;
    let hi = this.#escapes.length;
    while (lo < hi) {
      const mid = (lo + hi) >> 1;
      if (test(this.#escapes[mid]!)) lo = mid + 1;
      else hi = mid;
    }
    return lo - 1;
  }
}

/** `original` with its JSON escapes decoded, or undefined if it has none. */
export function decodeEscapes(original: string): DecodedText | undefined {
  let text = '';
  let cursor = 0;
  let found = false;
  const escapes: Escape[] = [];
  for (const match of original.matchAll(BACKSLASHES)) {
    const [written, hex, short] = match;
    let char = '\\';
    if (hex !== undefined) char = String.fromCharCode(parseInt(hex, 16));
    else if (short !== undefined) char = SHORT[short]!;
    if (hex !== undefined || short !== undefined) found = true;
    text += original.slice(cursor, match.index);
    cursor = match.index + written.length;
    escapes.push({ at: text.length, start: match.index, end: cursor, short: short !== undefined });
    text += char;
  }
  return found ? new DecodedText(text + original.slice(cursor), escapes) : undefined;
}
