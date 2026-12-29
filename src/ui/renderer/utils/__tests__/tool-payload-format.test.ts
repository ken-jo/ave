import { afterEach, describe, expect, it, vi } from "vitest";
import {
  countToolPayloadLines,
  formatToolPayloadString,
  formatToolPayloadValue,
  shouldConstrainToolPayload,
} from "../tool-payload-format.js";

afterEach(() => {
  vi.restoreAllMocks();
});

describe("formatToolPayloadString", () => {
  it("pretty-prints JSON strings and expands nested JSON strings up to the depth limit", () => {
    const nested = JSON.stringify({
      status: "ok",
      payload: JSON.stringify({ items: [{ count: 2 }] }),
    });
    expect(formatToolPayloadString(nested)).toBe(
      JSON.stringify({ status: "ok", payload: { items: [{ count: 2 }] } }, null, 2),
    );
    expect(formatToolPayloadString("  [1, 2, 3]\n")).toBe("[\n  1,\n  2,\n  3\n]");
    expect(formatToolPayloadString('  "{\\"wrapped\\":true}"  ')).toBe('{\n  "wrapped": true\n}');
    expect(formatToolPayloadString("\uFEFF{\"bom\":true}\u00A0")).toBe('{\n  "bom": true\n}');
    expect(formatToolPayloadString("  true\n")).toBe("true");
    expect(formatToolPayloadString("\tfalse ")).toBe("false");
    expect(formatToolPayloadString(" null\n")).toBe("null");
    expect(formatToolPayloadString("  -3.5e2\n")).toBe("-350");

    const unexpanded = JSON.stringify({ d: JSON.stringify({ e: '{"stop":1}' }) });
    const deep = JSON.stringify({ a: JSON.stringify({ b: JSON.stringify({ c: unexpanded }) }) });
    expect(formatToolPayloadString(deep)).toBe(JSON.stringify({ a: { b: { c: unexpanded } } }, null, 2));
  });

  it("skips JSON.parse for non-JSON strings", () => {
    const parseSpy = vi.spyOn(JSON, "parse");

    const samples = [
      "",
      "   \n\t ",
      'import { readFile } from "node:fs";\n',
      "[INFO] task completed\n",
      "{ not valid json\n",
      "2026-12-30 01:00:00 ok 42\n",
      "true story\n",
      "false alarm\n",
      "null pointer\n",
    ];
    for (const sample of samples) {
      expect(formatToolPayloadString(sample)).toBe(sample);
    }

    expect(parseSpy).not.toHaveBeenCalled();
  });

  it("keeps malformed strings verbatim and preserves scalar JSON behavior", () => {
    for (const value of ["{broken}", "[,]", "-1e+", "123...", "  nulls  "]) expect(formatToolPayloadString(value)).toBe(value);
    for (const value of ["  true ", "false", " null ", " 1.0 ", "-3e+4", '"[1,2]"']) {
      const expected = value === '"[1,2]"' ? "[\n  1,\n  2\n]" : JSON.stringify(JSON.parse(value));
      expect(formatToolPayloadString(value)).toBe(expected);
    }
  });
});

describe("formatToolPayloadValue", () => {
  it("expands nested JSON strings without mutating the caller object and handles edge values", () => {
    const input = {
      plain: "keep\n",
      nested: '{"count":3}',
      items: ["plain", "[1,2]"],
    };
    expect(formatToolPayloadValue(input)).toBe(
      JSON.stringify({ plain: "keep\n", nested: { count: 3 }, items: ["plain", [1, 2]] }, null, 2),
    );
    expect(input.nested).toBe('{"count":3}');
    expect(input.items[1]).toBe("[1,2]");

    const circular: Record<string, unknown> = {};
    circular.self = circular;
    expect(formatToolPayloadValue(circular)).toBe("[object Object]");
    expect(formatToolPayloadValue(new Date("2026-01-01T00:00:00.000Z"))).toBe("{}");

    const withProto = JSON.parse('{"__proto__":{"a":1},"raw":"{\\"b\\":2}"}') as unknown;
    expect(formatToolPayloadValue(withProto)).toBe(
      '{\n  "__proto__": {\n    "a": 1\n  },\n  "raw": {\n    "b": 2\n  }\n}',
    );
  });
});

describe("countToolPayloadLines", () => {
  it("matches split line count without calling String.prototype.split", () => {
    const splitSpy = vi.spyOn(String.prototype, "split");

    expect(countToolPayloadLines("")).toBe(1);
    expect(countToolPayloadLines("single")).toBe(1);
    expect(countToolPayloadLines("\n")).toBe(2);
    expect(countToolPayloadLines("a\nb\nc")).toBe(3);
    expect(countToolPayloadLines("a\nb\n")).toBe(3);
    expect(countToolPayloadLines("line\n".repeat(10_000))).toBe(10_001);

    expect(splitSpy).not.toHaveBeenCalled();
  });
});

describe("shouldConstrainToolPayload", () => {
  it("matches the 5-visual-line wrap boundary without splitting the payload", () => {
    const splitSpy = vi.spyOn(String.prototype, "split");

    expect(shouldConstrainToolPayload("")).toBe(false);
    expect(shouldConstrainToolPayload("\n\n\n\n")).toBe(false);
    expect(shouldConstrainToolPayload("\n\n\n\n\n")).toBe(true);
    expect(shouldConstrainToolPayload("a".repeat(480))).toBe(false);
    expect(shouldConstrainToolPayload("a".repeat(481))).toBe(true);
    expect(shouldConstrainToolPayload(`${"a".repeat(480)}\n`)).toBe(true);
    expect(shouldConstrainToolPayload(`${"a".repeat(384)}\n${"b".repeat(96)}`)).toBe(false);
    expect(shouldConstrainToolPayload(`${"a".repeat(384)}\n${"b".repeat(97)}`)).toBe(true);
    expect(shouldConstrainToolPayload(`${"a".repeat(96)}\n${"b".repeat(96)}\n${"c".repeat(96)}\n${"d".repeat(96)}\n${"e".repeat(96)}`)).toBe(false);
    expect(shouldConstrainToolPayload(`${"a".repeat(96)}\n${"b".repeat(96)}\n${"c".repeat(96)}\n${"d".repeat(96)}\n${"e".repeat(97)}`)).toBe(true);
    expect(shouldConstrainToolPayload("a".repeat(200_000))).toBe(true);
    expect(shouldConstrainToolPayload("line\n".repeat(50_000))).toBe(true);

    expect(splitSpy).not.toHaveBeenCalled();
  });
});
