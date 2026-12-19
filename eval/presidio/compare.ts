// The comparison's two numbers per system (ADR-062), and its table.
//
// - REDACTED, per type: of the labelled values, how many had every
//   character inside some detection of any type. The scorer's own count
//   (score.ts), and the one the project's promise is about. Whether a
//   value was also recognised as its own type is not compared: the two
//   systems' type lists differ, so it would measure the mapping.
// - OVER-REDACTIONS: detections of any type that touch no labelled value's
//   characters. The scorer counts these only for this project's own types,
//   which would leave out every Presidio entity with no counterpart here
//   (a date, a place), so they are counted again here, for both systems
//   alike.
//
// Counts and percentages only; never a text.

import { percent, type DatasetScore, type Detector } from '../score.js';
import { PERSONAL_TYPES, type LabelledCase, type PersonalType } from '../types.js';

/** Detections of any type that cover no character of a labelled personal value. */
export function overRedactions(cases: readonly LabelledCase[], detector: Detector): number {
  let count = 0;
  for (const labelled of cases) {
    for (const message of labelled.messages) {
      const required = new Set(
        message.pieces.filter((p) => p.type !== 'NOT').flatMap((p) => p.required),
      );
      for (const d of detector(message.text)) {
        let personal = false;
        for (let at = d.start; at < d.end && !personal; at++) personal = required.has(at);
        if (!personal) count++;
      }
    }
  }
  return count;
}

export interface SystemResult {
  readonly name: string;
  readonly score: DatasetScore;
  readonly overRedactions: number;
}

/** The types with at least one labelled value, in PERSONAL_TYPES order. */
export function typesPresent(score: DatasetScore): PersonalType[] {
  return PERSONAL_TYPES.filter((type) => score.types[type].values > 0);
}

/**
 * One markdown table: a row per type present, a cell per system with
 * "redacted/values (percent cut to one decimal)", then the over-redactions.
 * Every system must have scored the same cases.
 */
export function comparisonTable(systems: readonly SystemResult[]): string {
  const [first] = systems;
  if (first === undefined) throw new Error('no system to compare');
  for (const system of systems) {
    if (system.score.messages !== first.score.messages) {
      throw new Error('the systems scored different datasets');
    }
  }
  const types = typesPresent(first.score);
  const header = `| Type | Values | ${systems.map((s) => s.name).join(' | ')} |`;
  const rule = `| ---- | -----: | ${systems.map(() => '-----:').join(' | ')} |`;
  const rows = types.map((type) => {
    const values = first.score.types[type].values;
    const cells = systems.map((s) => {
      const redacted = s.score.types[type].redacted;
      return `${redacted} (${percent(redacted, values)})`;
    });
    return `| ${type} | ${values} | ${cells.join(' | ')} |`;
  });
  const total = types.reduce((n, type) => n + first.score.types[type].values, 0);
  const totals = systems.map((s) => {
    const redacted = types.reduce((n, type) => n + s.score.types[type].redacted, 0);
    return `${redacted} (${percent(redacted, total)})`;
  });
  const over = systems.map((s) => String(s.overRedactions));
  return [
    header,
    rule,
    ...rows,
    `| All | ${total} | ${totals.join(' | ')} |`,
    `| Over-redactions (${first.score.messages} messages) | | ${over.join(' | ')} |`,
  ].join('\n');
}
