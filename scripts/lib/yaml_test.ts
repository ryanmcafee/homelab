import { test } from "bun:test";
import { assertEquals, assertThrows } from "./assert.ts";
import { parse, parseAll, stringify } from "./yaml.ts";

test("parse resolves implicit and explicit merge keys", () => {
  const doc =
    "base: &b {k: 1}\nimplicit:\n  <<: *b\n  j: 2\nexplicit:\n  !!merge <<: *b\n";
  assertEquals(parse(doc), {
    base: { k: 1 },
    implicit: { k: 1, j: 2 },
    explicit: { k: 1 },
  });
});

test("parse keeps unquoted timestamps as strings", () => {
  assertEquals(parse("due: 2026-10-13\nat: 2026-10-13T08:00:00Z"), {
    due: "2026-10-13",
    at: "2026-10-13T08:00:00Z",
  });
});

test("parse reads YAML 1.2 core scalars", () => {
  assertEquals(parse("a: yes\nb: true\nc: 0o17\nd: ~"), {
    a: "yes",
    b: true,
    c: 15,
    d: null,
  });
});

test("parse returns null for an empty document and throws on duplicate keys", () => {
  assertEquals(parse(""), null);
  assertThrows(() => parse("a: 1\na: 2"));
});

test("parseAll returns every document with empty ones as null", () => {
  assertEquals(parseAll("a: 1\n---\n---\nb: 2\n"), [{ a: 1 }, null, { b: 2 }]);
});

test("stringify quotes strings that would parse as another type", () => {
  assertEquals(
    stringify({ due: "2026-10-13", flag: "yes" }),
    "due: '2026-10-13'\nflag: 'yes'\n",
  );
});

test("parse treats a comment-only document as null and rejects a multi-document stream", () => {
  assertEquals(parse("# nothing here\n"), null);
  assertThrows(() => parse("a: 1\n---\nb: 2\n"));
});
