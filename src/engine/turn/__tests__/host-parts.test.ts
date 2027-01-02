import { expect, it } from "vitest";
import type { GenericMessage } from "../../llm/types.js";
import { hostContextBaseline, hostPartsPatch, projectHostParts } from "../host-parts.js";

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
  expect(result.slice(4)).toEqual([{ role: "user", content: "first\n\nsecond\n\nthird", meta: { hostText: true } }]);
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
    { role: "user", content: "progress", meta: { hostText: true } },
  ];
  expect(JSON.stringify(projected)).toBe(JSON.stringify(expected));
  expect(projectHostParts(projected)).toEqual(projected);
  expect(projectHostParts(JSON.parse(stored))).toEqual(expected);
  const next: GenericMessage[] = [...rows, { role: "user", content: "next" }];
  const pending = projectHostParts(next, "notice");
  expect(JSON.stringify(pending.slice(0, projected.length))).toBe(JSON.stringify(projected));
  expect(pending.at(-1)).toEqual({ role: "user", content: [{ type: "text", text: "next" }, { type: "text", text: "notice" }], meta: {} });
  expect(JSON.stringify(rows)).toBe(stored);
});

it("previews an additional context exactly as if it had been stored on the trailing user row", () => {
  const row: GenericMessage = {
    role: "user", content: "continue", meta: { hostParts: ["first"], hostContextState: { scope: "prior" } },
  };
  const rows: GenericMessage[] = [{ role: "assistant", content: "answer" }, row];
  const stored = { ...row, meta: { ...row.meta, ...hostPartsPatch(row, ["next"], { scope: "now" }) } };
  expect(JSON.stringify(projectHostParts(rows, "next"))).toBe(JSON.stringify(projectHostParts([rows[0], stored])));
  expect(projectHostParts(rows, "")).toEqual(projectHostParts(rows));
  expect(projectHostParts([row, rows[0]], "next")).toEqual(projectHostParts([row, rows[0]]));
  expect(projectHostParts([], "next")).toEqual([]);
  expect(row.meta?.hostParts).toEqual(["first"]);
});

it("reads the newest own context values still present after a rollback", () => {
  const prior = { scope: "prior", message: "kept" };
  const latest = Object.assign(Object.create({ inherited: "ignore" }), { scope: "new" });
  const rows: GenericMessage[] = [prior, latest].map(hostContextState => ({
    role: "user", content: "question", meta: { hostContextState },
  }));
  expect(hostContextBaseline(rows)).toEqual({ scope: "new", message: "kept" });
  rows.pop();
  expect(hostContextBaseline(rows)).toEqual(prior);
});
