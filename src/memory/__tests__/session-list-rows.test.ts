import { appendFileSync, mkdtempSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { cleanupTmpDir } from "../../__tests__/support/tmp-dir-teardown.js";
import * as jsonl from "../../lib/jsonl-record-file.js";
import * as listRows from "../session-list-rows.js";
import { SessionRepository } from "../session-repository.js";

const KB = 1024;
type Row = Record<string, unknown>;
const user = (content: string, meta?: Row): Row => ({ role: "user", content, ...(meta && { meta }) });
const answer = (content: string, calls: string[] = []): Row => ({
  role: "assistant", content, ...(calls.length && { toolCalls: calls.map((id) => ({ id, name: "read_file", input: {} })) }),
});
const result = (id: string, content: string): Row => ({ role: "tool_result", toolUseId: id, toolName: "read_file", content });
const filler = (bytes: number) => Array.from({ length: Math.ceil(bytes / 1000) }, (_, i) => answer(`filler ${i} ${"한 x".repeat(180)}`));
const text = (rows: Row[]) => rows.map((row) => `${JSON.stringify(row)}\n`).join("");

let home: string;
let count = 0;
const stores: SessionRepository[] = [];
const id = (n: number) => `aaaaaaaa-1111-4222-8333-${String(n).padStart(12, "0")}`;
const file = (n: number, suffix = ".jsonl") => join(home, "sessions", `${id(n)}${suffix}`);
const store = () => {
  const created = new SessionRepository({ aveDir: home });
  stores.push(created);
  return created;
};
function add(body: string, metadata?: Row): number {
  const n = count++;
  writeFileSync(file(n), body);
  if (metadata) writeFileSync(file(n, ".meta.json"), JSON.stringify(metadata));
  const time = new Date(Date.UTC(2026, 0, 1) + n * 1000);
  utimesSync(file(n), time, time);
  return n;
}
/** The list as whole transcripts give it. */
function fullList() {
  const ends = vi.spyOn(listRows, "readListRows").mockReturnValue(null);
  try { return store().listSessions({ kind: "all" }); } finally { ends.mockRestore(); }
}

beforeEach(() => {
  home = mkdtempSync(join(tmpdir(), "session-list-rows-"));
  count = 0;
  store();
});
afterEach(async () => {
  vi.restoreAllMocks();
  for (const created of stores.splice(0)) created.closeSearchIndex();
  await cleanupTmpDir(home);
});

it("lists the same rows in the same order as whole transcripts", () => {
  const long = filler(400 * KB);
  const huge = filler(1200 * KB);
  const closing = [user("Last question"), answer("Last answer")];
  const plain = text([user("First question"), ...long, ...closing]);
  add(plain);
  add(plain, { title: "Renamed", sessionKind: "main" });
  add(plain, { archivedAt: "2026-01-02T00:00:00Z", parentSessionId: id(0), branchedAt: "2026-01-02T00:00:00Z" });
  add(plain, { sessionKind: "routine", routineId: "r", routineTitle: "Routine" });
  add(plain.replaceAll("\n", "\r\n"));
  add(plain.trimEnd());
  add(`\uFEFF${plain}`);
  add(`not json\n\n${plain}{"role":"user","content":"cut of`);
  add(`${plain}null\n[1]\n"text"\n`);
  // Parallel results stored out of order, whole and cut by the read window.
  const calls = answer("", ["a", "b", "c"]);
  add(text([user("Q"), ...long, calls, result("c", "third"), result("a", "first"), result("b", "second")]));
  add(text([user("Q"), ...huge, calls, result("c", "third"), result("b", "b ".repeat(20 * KB)), result("a", "first")]));
  add(text([user("Q"), ...huge, calls, result("c", "third"), result("b", "b ".repeat(300 * KB)), result("a", "first")]));
  // Rows that never show, or have no words left.
  add(text([user("Host", { hostInjectionId: "h" }), user("Mine"), ...long, answer("Shown"), user("Resume", { resumesInterruptedTurn: true })]));
  add(text([user("Boundary", { compactBoundary: true }), ...long, answer("   ")]));
  add(text([user("Boundary", { compactBoundary: true }), user("Kept"), ...long]), {
    checkpoints: [{ id: "c", triggeredAt: "2026-01-01T00:00:00Z", trigger: "auto-compact", ctxUsageAtTrigger: 0.9, summary: null, messageCountAtTrigger: 1, compactNum: 1 }],
  });
  add(text([user("   "), ...long, user("Late question"), answer("End")]));
  add(text([...long, answer("No question at all")]));
  // Ends too long for the first window, and for every window.
  add(text([user("p ".repeat(60 * KB)), ...huge, answer("a ".repeat(60 * KB))]));
  add(text([user("p ".repeat(400 * KB)), ...huge, answer("a ".repeat(400 * KB))]));
  add(text([user("Short"), answer("chat")]));
  add("");
  // Every offset of a multi-byte row against the window edge.
  for (let shift = 0; shift < 4; shift++) add(text([user("가".repeat(5) + "x".repeat(shift)), ...huge, answer("끝".repeat(11_000) + "y".repeat(shift))]));

  const ends = vi.spyOn(listRows, "readListRows");
  const listed = store().listSessions({ kind: "all" });
  const used = ends.mock.results.filter((call) => Array.isArray(call.value)).length;
  ends.mockRestore();
  expect(used).toBeGreaterThanOrEqual(17);
  expect(listed).toEqual(fullList());
  expect(listed).toHaveLength(count);
  expect(store().listSessionIds({ kind: "all" })).toEqual(listed.map((row) => row.id));
});

it("matches whole transcripts for mixed rows of any order", () => {
  let seed = 31;
  const next = (below: number) => {
    seed = (Math.imul(seed, 1_103_515_245) + 12_345) >>> 0;
    return (seed >>> 8) % below;
  };
  const mixed = (n: number): Row[] => {
    const ids = [`${n}a`, `${n}b`, `${n}c`].slice(0, 1 + next(3));
    const pad = "z ".repeat(next(4) === 0 ? next(9000) : next(200));
    switch (next(6)) {
      case 0: return [user(`question ${n} ${pad}`)];
      case 1: return [user(`note ${n}`, { hostInjectionId: "h" })];
      case 2: return [answer(next(2) ? "" : `answer ${n}`, ids), ...ids.toReversed().map((call) => result(call, `result ${call} ${pad}`))];
      case 3: return [result(`stray${n}`, pad)];
      case 4: return [answer(" ")];
      default: return [answer(`answer ${n} ${pad}`)];
    }
  };
  for (let chat = 0; chat < 60; chat++) {
    const start = Array.from({ length: next(4) }, (_, n) => mixed(n)).flat();
    const end = Array.from({ length: 1 + next(12) }, (_, n) => mixed(100 + n)).flat();
    add(text([...start, ...filler(150 * KB), ...end]));
  }
  expect(store().listSessions({ kind: "all" })).toEqual(fullList());
});

it("shows changes made outside the app at once and reads no whole chat for them", () => {
  const body = text([user("First"), ...filler(300 * KB), answer("Before")]);
  const changed = add(body);
  const removed = add(body);
  const sessions = store();
  const parse = vi.spyOn(jsonl, "parseJsonlLines");
  expect(sessions.listSessions().map((row) => row.preview)).toEqual(["Before", "Before"]);
  appendFileSync(file(changed), text([answer("After")]));
  rmSync(file(removed));
  expect(sessions.listSessions().map(({ id: listed, preview }) => [listed, preview])).toEqual([[id(changed), "After"]]);
  expect(sessions.listSessionIds()).toEqual([id(changed)]);
  writeFileSync(file(changed), text([user("Replaced"), ...filler(300 * KB), answer("New end")]));
  expect(sessions.listSessions()[0]).toMatchObject({ title: "Replaced", preview: "New end" });
  expect(parse).not.toHaveBeenCalled();
});
