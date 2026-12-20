import { describe, expect, it } from "vitest";
import type { NoteEntry } from "../memory-manager.js";
import { buildMemoryWriteDecisionPrompt, parseMemoryWriteDecision } from "../memory-write-decision.js";

const NOW = new Date("2026-12-21T00:00:00.000Z");
const A = "11111111-1111-4111-8111-111111111111";
const B = "22222222-2222-4222-8222-222222222222";
const PINNED = "33333333-3333-4333-8333-333333333333";
const ELSEWHERE = "44444444-4444-4444-8444-444444444444";

const related: NoteEntry[] = [
  { id: A, filename: "a.md", title: "Coffee", content: "# Coffee\n\nThe user likes light roast." },
  { id: B, filename: "b.md", title: "Coffee again", content: "# Coffee again\n\nLight roast is preferred." },
  { id: PINNED, filename: "p.md", title: "Language", content: "# Language\n\nAnswer in Korean.", pinned: true },
];

function answer(overrides: Record<string, unknown>): string {
  return JSON.stringify({ v: 1, action: "ADD", ids: [], title: "", content: "", expiresAt: "", reason: "new fact", ...overrides });
}

function code(raw: string): string | undefined {
  const parsed = parseMemoryWriteDecision(raw, related, NOW);
  return parsed.ok ? undefined : parsed.code;
}

describe("memory write decision validation", () => {
  it("accepts each well-formed action", () => {
    expect(parseMemoryWriteDecision(answer({}), related, NOW)).toEqual({ ok: true, decision: { action: "ADD", reason: "new fact" } });
    expect(parseMemoryWriteDecision(answer({ action: "UPDATE", ids: [A], title: "Coffee", content: "Dark roast now." }), related, NOW))
      .toEqual({ ok: true, decision: { action: "UPDATE", id: A, title: "Coffee", content: "Dark roast now.", reason: "new fact" } });
    expect(parseMemoryWriteDecision(answer({ action: "MERGE", ids: [A, B], title: "Coffee", content: "Light roast." }), related, NOW))
      .toMatchObject({ ok: true, decision: { action: "MERGE", ids: [A, B] } });
    expect(parseMemoryWriteDecision(answer({ action: "DELETE", ids: [A] }), related, NOW))
      .toMatchObject({ ok: true, decision: { action: "DELETE", ids: [A] } });
    // A pinned memory may be named as the one that already holds the candidate; it is not edited.
    expect(parseMemoryWriteDecision(answer({ action: "NOOP", ids: [PINNED] }), related, NOW))
      .toMatchObject({ ok: true, decision: { action: "NOOP", id: PINNED } });
    expect(parseMemoryWriteDecision(answer({ expiresAt: "2027-01-31T00:00:00Z" }), related, NOW))
      .toMatchObject({ ok: true, decision: { action: "ADD", expiresAt: "2027-01-31T00:00:00.000Z" } });
  });

  it.each([
    ["not json", "ADD please", "not-json"],
    ["an array", "[]", "shape"],
    ["a missing key", JSON.stringify({ v: 1, action: "ADD", ids: [], title: "", content: "", reason: "x" }), "shape"],
    ["an extra key", answer({ confidence: 1 }), "shape"],
    ["a wrong version", answer({ v: 2 }), "shape"],
    ["an unknown action", answer({ action: "REPLACE" }), "action"],
    ["an empty reason", answer({ reason: " " }), "reason"],
    ["ids that are not uuids", answer({ action: "DELETE", ids: ["a.md"] }), "ids"],
    ["ADD naming ids", answer({ ids: [A] }), "ids"],
    ["UPDATE with two ids", answer({ action: "UPDATE", ids: [A, B], title: "t", content: "c" }), "ids"],
    ["MERGE with one id", answer({ action: "MERGE", ids: [A], title: "t", content: "c" }), "ids"],
    ["NOOP without an id", answer({ action: "NOOP" }), "ids"],
    ["DELETE without an id", answer({ action: "DELETE" }), "ids"],
    ["a repeated id", answer({ action: "MERGE", ids: [A, A.toUpperCase()], title: "t", content: "c" }), "duplicate-id"],
    ["an id outside the related set (another scope or unknown)", answer({ action: "DELETE", ids: [ELSEWHERE] }), "unknown-id"],
    ["UPDATE of a pinned memory", answer({ action: "UPDATE", ids: [PINNED], title: "t", content: "c" }), "pinned-target"],
    ["MERGE into a pinned memory", answer({ action: "MERGE", ids: [A, PINNED], title: "t", content: "c" }), "pinned-target"],
    ["DELETE of a pinned memory", answer({ action: "DELETE", ids: [PINNED] }), "pinned-target"],
    ["UPDATE without text", answer({ action: "UPDATE", ids: [A] }), "text"],
    ["DELETE with text", answer({ action: "DELETE", ids: [A], content: "x" }), "text"],
    ["a title that is too long", answer({ action: "UPDATE", ids: [A], title: "t".repeat(121), content: "c" }), "text"],
    ["a reserved marker", answer({ action: "UPDATE", ids: [A], title: "t", content: "<!-- ave:kind=memory -->" }), "unsafe-text"],
    ["a credential", answer({ action: "UPDATE", ids: [A], title: "t", content: "api_key=sk-live-0123456789abcdefghijklmnop" }), "unsafe-text"],
    ["a past expiry", answer({ expiresAt: "2026-01-01T00:00:00Z" }), "expires-at"],
    ["a date without a time", answer({ expiresAt: "2027-01-01" }), "expires-at"],
    ["an expiry on DELETE", answer({ action: "DELETE", ids: [A], expiresAt: "2027-01-01T00:00:00Z" }), "expires-at"],
  ])("refuses %s", (_label, raw, expected) => {
    expect(code(raw)).toBe(expected);
  });

  it("sends the candidate and related notes as scrubbed JSON data", () => {
    const prompt = buildMemoryWriteDecisionPrompt(
      { title: "Coffee", content: "Dark roast with token sk-live-0123456789abcdefghijklmnop" }, related, NOW);
    const data = JSON.parse(prompt.slice(prompt.lastIndexOf("\n") + 1)) as { candidate: { content: string }; existing: Array<{ id: string; pinned?: true }> };
    expect(data.existing.map((note) => note.id)).toEqual([A, B, PINNED]);
    expect(data.existing[2]?.pinned).toBe(true);
    expect(data.candidate.content).not.toContain("sk-live-0123456789abcdefghijklmnop");
  });
});
