import { readFileSync } from "node:fs";
import { expect, it } from "vitest";
import { storedReadViolations } from "../../scripts/lib/stored-read-gate.mjs";
import { parseSourceTexts } from "../../scripts/lib/ts7-ast.mjs";

const check = (text: string, file = "src/a.ts"): string[] =>
  storedReadViolations(file, parseSourceTexts(new Map([[file, text]])).get(file));

it.each([
  "const m = metadataIfReadable(s.readSessionMetadataStrict(id)) ?? {};",
  "const t = metadataIfReadable(s.readSessionMetadataStrict(id))?.title;",
  "const m = (s.sessions.readSessionMetadataStrict(id) as Any) || {};",
  'const m = "metadata" in read ? read.metadata : undefined;',
  'const m = "failure" in read ? null : read.metadata;',
  'const m = ("metadata" in read) ? read.metadata : ({});',
])("reports a failed read that passes for none: %s", (text) => {
  expect(check(text)).toHaveLength(1);
});

it.each([
  "const m = knownMetadata(s.readSessionMetadataStrict(id)) ?? {};",
  "const m = metadataIfReadable(s.readSessionMetadataStrict(id)); if (!m) return refuse();",
  'const r = "metadata" in read ? resumable(read.metadata) : cannotBeRead(read);',
  'if ("failure" in read) return read;',
])("leaves a read that is answered for what it is: %s", (text) => {
  expect(check(text)).toEqual([]);
});

it("finds nothing in the one file that may answer a failed read with nothing", () => {
  const file = "src/memory/session-metadata-read.ts";
  const text = readFileSync(file, "utf8");
  expect(check(text, file)).toEqual([]);
  expect(check(text)).toHaveLength(1);
});
