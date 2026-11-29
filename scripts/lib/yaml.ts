/**
 * YAML parse/stringify on the YAML 1.2 core schema, pinned so js-yaml 4 and 5
 * agree: timestamps stay strings and merge keys are not resolved. An empty
 * document parses to null, a stream with more than one document makes parse
 * throw (use parseAll), and duplicate keys throw.
 */

import { CORE_SCHEMA, dump, load, loadAll } from "js-yaml";

/** Parse a single-document YAML string. An empty document is null. */
export function parse(content: string): unknown {
  return load(content, { schema: CORE_SCHEMA }) ?? null;
}

/** Parse every document of a YAML stream. Empty documents are null. */
export function parseAll(content: string): unknown[] {
  return loadAll(content, null, { schema: CORE_SCHEMA }).map(
    (doc) => doc ?? null,
  );
}

/** Serialize a value as block-style YAML (lineWidth -1 disables folding). */
export function stringify(
  data: unknown,
  options: { lineWidth?: number; indent?: number; sortKeys?: boolean } = {},
): string {
  return dump(data, options);
}
