import { readFileSync } from "node:fs";
import { describe, expect, it, vi } from "vitest";
import { maskSensitiveData } from "../dlp.js";
import {
  createDlpSafeUuid,
  createNamespacedSessionId,
  dlpSafeCandidate,
  isSafeStructuralId,
} from "../dlp-safe-id.js";
import { SESSION_ID_NAMESPACE_KINDS } from "../session-id.js";
import { UUID_PATTERN } from "../uuid.js";

const SAFE_UUID = "abcdefab-cdef-4abc-8def-abcdefabcdef";
// This valid UUID contains a Luhn-valid digit window that the scanner must detect.
const UNSAFE_UUID = "00000023-0161-4299-a234-abcdefabcdef";
// A safe candidate can form a Luhn-valid window across the concatenation boundary.
const PREFIX_BOUNDARY_UUID = "20000004-ab12-4abc-8def-abcdefabcdef";
const BOUNDARY_PREFIX = "sub-10000000";

describe("createDlpSafeUuid", () => {
  it("creates unique UUID values admitted as complete bare and host prefixed identifiers", () => {
    const bare = Array.from({ length: 64 }, () => createDlpSafeUuid());
    const prefixed = Array.from({ length: 64 }, () => createDlpSafeUuid("sub-abcd1234"));

    expect(new Set([...bare, ...prefixed]).size).toBe(128);
    for (const id of bare) {
      expect(id).toMatch(UUID_PATTERN);
      expect(isSafeStructuralId(id)).toBe(true);
    }
    for (const id of prefixed) {
      expect(id).toMatch(/^sub-abcd1234-/);
      expect(id.slice("sub-abcd1234-".length)).toMatch(UUID_PATTERN);
      expect(isSafeStructuralId(id)).toBe(true);
    }
  });

  it.each([UNSAFE_UUID, "aaaaaaaa-aaaa-4aaa-8aaa-010123456789"])("admits a content-pattern UUID without redrawing a structural identifier: %s", (uuid) => {
    const makeUuid = vi.fn()
      .mockReturnValueOnce(uuid)
      .mockReturnValueOnce(SAFE_UUID);

    expect(maskSensitiveData(uuid).detections.length).toBeGreaterThan(0);
    expect(createDlpSafeUuid("", makeUuid)).toBe(uuid);
    expect(makeUuid).toHaveBeenCalledTimes(1);
  });

  it("admits a complete host UUID even when its prefix boundary resembles content", () => {
    expect(maskSensitiveData(PREFIX_BOUNDARY_UUID).detections).toEqual([]);
    expect(maskSensitiveData(BOUNDARY_PREFIX).detections).toEqual([]);
    expect(maskSensitiveData(`${BOUNDARY_PREFIX}-${PREFIX_BOUNDARY_UUID}`).detections)
      .not.toEqual([]);
    const makeUuid = vi.fn()
      .mockReturnValueOnce(PREFIX_BOUNDARY_UUID)
      .mockReturnValueOnce(SAFE_UUID);

    expect(createDlpSafeUuid(BOUNDARY_PREFIX, makeUuid))
      .toBe(`${BOUNDARY_PREFIX}-${PREFIX_BOUNDARY_UUID}`);
    expect(makeUuid).toHaveBeenCalledTimes(1);
  });

  it("still scans the full boundary of an arbitrary prefix", () => {
    const prefix = "custom-10000000";
    expect(maskSensitiveData(`${prefix}-${PREFIX_BOUNDARY_UUID}`).detections.length)
      .toBeGreaterThan(0);
    const makeUuid = vi.fn()
      .mockReturnValueOnce(PREFIX_BOUNDARY_UUID)
      .mockReturnValueOnce(SAFE_UUID);
    expect(createDlpSafeUuid(prefix, makeUuid)).toBe(`${prefix}-${SAFE_UUID}`);
    expect(makeUuid).toHaveBeenCalledTimes(2);
  });

  it("fails closed after the bounded retry ceiling", () => {
    const makeUuid = vi.fn(() => "not-a-uuid");
    expect(() => createDlpSafeUuid("", makeUuid))
      .toThrow("[dlp-safe-uuid-exhausted]");
    expect(makeUuid).toHaveBeenCalledTimes(8);
  });

  it("rejects a sensitive prefix before generating an identifier", () => {
    const makeUuid = vi.fn(() => SAFE_UUID);
    expect(() => createDlpSafeUuid("010-1234-5678", makeUuid))
      .toThrow("[dlp-safe-uuid-prefix-rejected]");
    expect(makeUuid).not.toHaveBeenCalled();
  });

  it("locks every cross-agent UUID generation site to the shared safe generator", () => {
    const productionSources = [
      "../../api/a2a-subagent-handler.ts",
      "../../engine/conversation-input-queue.ts",
      "../../engine/conversation-loop.ts",
      "../../engine/subagent-runner.ts",
      "../../engine/turn/session.ts",
      "../../ipc/domains/chat.ts",
      "../../tools/agent-send.ts",
      "../../tools/agent-spawn.ts",
    ];
    for (const relativePath of productionSources) {
      const source = readFileSync(new URL(relativePath, import.meta.url), "utf8");
      expect(source, relativePath).toContain("createDlpSafeUuid");
      expect(source, relativePath).not.toMatch(/\b(?:crypto\.)?randomUUID\s*\(/);
    }
  });
});

describe("dlpSafeCandidate", () => {
  it("still rejects email and numeric matches between plain identifiers", () => {
    const plain = `row-${"ab".repeat(16)}`;
    expect(maskSensitiveData(plain).detections).toEqual([]);
    const draws = [`${plain}@example.test`, UNSAFE_UUID, plain];
    expect(dlpSafeCandidate(i => draws[i] ?? null, 3)).toBe(plain);
  });

  it("returns the first draw the scanner accepts", () => {
    const draws = vi.fn()
      .mockReturnValueOnce(UNSAFE_UUID)
      .mockReturnValueOnce(SAFE_UUID);

    expect(dlpSafeCandidate(draws, 8)).toBe(SAFE_UUID);
    expect(draws).toHaveBeenCalledTimes(2);
  });

  it("hands the draw its attempt number so a deterministic generator can vary", () => {
    const seen: number[] = [];
    dlpSafeCandidate((attempt) => {
      seen.push(attempt);
      return attempt === 2 ? SAFE_UUID : UNSAFE_UUID;
    }, 8);

    expect(seen).toEqual([0, 1, 2]);
  });

  it("skips a rejected draw without spending a scan on it", () => {
    // Null rejects candidates for non-scanner reasons such as malformed or already-used ids.
    const draws = vi.fn()
      .mockReturnValueOnce(null)
      .mockReturnValueOnce(SAFE_UUID);

    expect(dlpSafeCandidate(draws, 8)).toBe(SAFE_UUID);
  });

  it("returns null on exhaustion, leaving the error to the caller", () => {
    expect(dlpSafeCandidate(() => UNSAFE_UUID, 3)).toBeNull();
    expect(dlpSafeCandidate(() => null, 3)).toBeNull();
  });
});

describe("isSafeStructuralId", () => {
  it("accepts an opaque token up to the length bound", () => {
    expect(isSafeStructuralId(SAFE_UUID)).toBe(true);
    expect(isSafeStructuralId("a".repeat(256))).toBe(true);
    expect(isSafeStructuralId("ctx:child/1.2-3_4")).toBe(true);
  });

  it("rejects non-strings, the empty string and anything past the bound", () => {
    expect(isSafeStructuralId(undefined)).toBe(false);
    expect(isSafeStructuralId(null)).toBe(false);
    expect(isSafeStructuralId(42)).toBe(false);
    expect(isSafeStructuralId({})).toBe(false);
    expect(isSafeStructuralId("")).toBe(false);
    expect(isSafeStructuralId("a".repeat(257))).toBe(false);
  });

  // The shared predicate preserves rejection of C0, C1, DEL, and Unicode line separators.
  it("rejects C0 control characters and DEL", () => {
    expect(isSafeStructuralId("abc\u0000def")).toBe(false);
    expect(isSafeStructuralId("abc\u001fdef")).toBe(false);
    expect(isSafeStructuralId("abc\ndef")).toBe(false);
    expect(isSafeStructuralId("abc\u007fdef")).toBe(false);
  });

  it("rejects C1 control characters and the Unicode line separators", () => {
    expect(isSafeStructuralId("abc\u0080def")).toBe(false);
    expect(isSafeStructuralId("abc\u0085def")).toBe(false);
    expect(isSafeStructuralId("abc\u009fdef")).toBe(false);
    expect(isSafeStructuralId("abc\u2028def")).toBe(false);
    expect(isSafeStructuralId("abc\u2029def")).toBe(false);
  });

  it("admits complete UUIDs while retaining content DLP for arbitrary identifiers", () => {
    expect(maskSensitiveData(UNSAFE_UUID).detections.length).toBeGreaterThan(0);
    expect(isSafeStructuralId(UNSAFE_UUID)).toBe(true);
    expect(isSafeStructuralId(`sub-abcdefab-${UNSAFE_UUID}`)).toBe(true);
    expect(isSafeStructuralId("010-1234-5678")).toBe(false);
    expect(isSafeStructuralId(`custom-${UNSAFE_UUID}`)).toBe(false);
    expect(isSafeStructuralId(`${UNSAFE_UUID}-suffix`)).toBe(false);
  });
});

describe("createNamespacedSessionId", () => {
  it("mints <kind>-<tag>-<uuid> for exactly the kinds the validator is built from", () => {
    expect([...SESSION_ID_NAMESPACE_KINDS]).toEqual(["sub", "a2a-wire"]);
    const id = createNamespacedSessionId("sub", "e3b0c442");
    expect(id).toMatch(/^sub-e3b0c442-[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/);
    expect(createNamespacedSessionId("a2a-wire", "1a2b3c4d")).toMatch(/^a2a-wire-1a2b3c4d-/);
  });

  it("refuses a tag outside [a-z0-9] — the id could not be read back", () => {
    expect(() => createNamespacedSessionId("sub", "A-b")).toThrow(/session-id-tag-rejected/);
    expect(() => createNamespacedSessionId("sub", "")).toThrow(/session-id-tag-rejected/);
  });
});
