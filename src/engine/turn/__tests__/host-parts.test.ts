import { expect, it } from "vitest";
import type { GenericMessage } from "../../llm/types.js";
import { projectHostParts, withPendingHostParts } from "../host-parts.js";

it("leaves unrelated metadata unread and flushes host text after the last sibling result", () => {
  let reads = 0;
  const untouched = { get displayText() { reads++; return "visible"; } };
  const rows: GenericMessage[] = [
    { role: "assistant", content: "working", meta: untouched },
    { role: "tool_result", toolUseId: "a", content: "A", meta: { hostParts: ["first"] } },
    { role: "tool_result", toolUseId: "b", content: "B", meta: { hostParts: ["second", "third"] } },
    { role: "tool_result", toolUseId: "c", content: "C", meta: { hostParts: [], get displayText() { return untouched.displayText; } } },
  ];
  const result = projectHostParts(rows);
  expect(reads).toBe(0);
  expect(result[0]).toBe(rows[0]);
  expect(result[3]).toBe(rows[3]);
  expect(result.slice(1, 3)).toEqual([
    { role: "tool_result", toolUseId: "a", content: "A", meta: {} },
    { role: "tool_result", toolUseId: "b", content: "B", meta: {} },
  ]);
  expect(result.slice(4)).toEqual([{ role: "user", content: "first\n\nsecond\n\nthird" }]);
});

it("preserves serialized request prefixes across projection, estimation and history reload", () => {
  const rows: GenericMessage[] = [
    { role: "user", content: [{ type: "text", text: "question" }], meta: {
      displayText: "visible", hostParts: ["context"], hostContextState: { key: "value" },
      browserHandbackNoticeIds: ["notice"], systemPromptSha256: "stamp",
    } },
    { role: "assistant", content: "answer", meta: { hostParts: ["progress"] } },
  ];
  const stored = JSON.stringify(rows);
  for (const row of rows) {
    if (Array.isArray(row.content)) Object.freeze(row.content);
    Object.freeze(row.meta?.hostParts);
    Object.freeze(row.meta);
    Object.freeze(row);
  }
  Object.freeze(rows);
  const projected = projectHostParts(rows);
  const expected = [
    { role: "user", content: [{ type: "text", text: "question" }, { type: "text", text: "context" }],
      meta: { displayText: "visible", systemPromptSha256: "stamp" } },
    { role: "assistant", content: "answer", meta: {} },
    { role: "user", content: "progress" },
  ];
  expect(JSON.stringify(projected)).toBe(JSON.stringify(expected));
  expect(projectHostParts(projected)).toEqual(projected);
  expect(projectHostParts(JSON.parse(stored))).toEqual(expected);
  const next: GenericMessage[] = [...rows, { role: "user", content: "next" }];
  const pending = withPendingHostParts(next, ["notice"]);
  expect(JSON.stringify(pending.slice(0, projected.length))).toBe(JSON.stringify(projected));
  expect(pending.at(-1)).toEqual({ role: "user", content: [{ type: "text", text: "next" }, { type: "text", text: "notice" }], meta: {} });
  expect(JSON.stringify(rows)).toBe(stored);
});
