/**
 * YAML parse/stringify on the YAML 1.2 core schema plus merge keys, pinned so
 * js-yaml 4 and 5 agree: timestamps stay strings. An empty document parses to
 * null, a stream with more than one document makes parse throw (use parseAll),
 * and duplicate keys throw.
 */

import * as jsYaml from "js-yaml";
import { CORE_SCHEMA, dump, loadAll, Schema, YAMLException } from "js-yaml";

function coreSchemaWithMergeKeys(): Schema {
  const mergeTag: unknown = Reflect.get(jsYaml, "mergeTag");
  const extended: unknown =
    mergeTag === undefined
      ? Reflect.apply(Reflect.get(CORE_SCHEMA, "extend"), CORE_SCHEMA, [
          { implicit: [Reflect.get(Reflect.get(jsYaml, "types"), "merge")] },
        ])
      : Reflect.apply(Reflect.get(CORE_SCHEMA, "withTags"), CORE_SCHEMA, [
          mergeTag,
        ]);
  if (!(extended instanceof Schema)) {
    throw new Error(
      "js-yaml exports neither mergeTag (v5) nor types.merge (v4); cannot enable merge keys",
    );
  }
  return extended;
}

const SCHEMA = coreSchemaWithMergeKeys();

/** Parse a single-document YAML string. An empty document is null. */
export function parse(content: string): unknown {
  const documents = loadAll(content, null, { schema: SCHEMA });
  if (documents.length > 1) {
    throw new YAMLException(
      "expected a single document in the stream, but found more",
    );
  }
  return documents[0] ?? null;
}

/** Parse every document of a YAML stream. Empty documents are null. */
export function parseAll(content: string): unknown[] {
  return loadAll(content, null, { schema: SCHEMA }).map((doc) => doc ?? null);
}

/** Serialize a value as block-style YAML (lineWidth -1 disables folding). */
export function stringify(
  data: unknown,
  options: { lineWidth?: number; indent?: number; sortKeys?: boolean } = {},
): string {
  return dump(data, options);
}
