import { describe, expect, it } from "vitest";
import { parseJsonlLines, parseJsonlRecords } from "../../lib/jsonl-record-file.js";

describe("parseJsonlLines", () => {
  it("drops blank lines and a trailing CR, and keeps line bytes otherwise", () => {
    expect(parseJsonlLines('{"a":1}\r\n\n   \n {"b":2} \n{"c":3}')).toEqual([
      '{"a":1}',
      ' {"b":2} ',
      '{"c":3}',
    ]);
    expect(parseJsonlLines("")).toEqual([]);
  });
});

it("keeps accepted records, drops rejected ones, reports malformed lines", () => {
  const malformed: string[] = [];
  const rows = parseJsonlRecords('{"id":"a"}\n{"id":"b"}\nnot json\n{"id":7}\n', {
    accept: (parsed): parsed is { id: string } => typeof (parsed as { id?: unknown }).id === "string",
    onMalformedLine: (line) => malformed.push(line),
  });
  expect(rows).toEqual([{ id: "a" }, { id: "b" }]);
  expect(malformed).toEqual(["not json"]);
});
