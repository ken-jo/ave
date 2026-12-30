import { mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  TailnetControllerReceiptStore,
  type TailnetControllerReceiptReservation,
} from "../tailnet-controller-receipt-store.js";
import * as authority from "../../shared/ave-home-authority.js";
import { deferred } from "../../__tests__/support/deferred.js";
import { cleanupTmpDir } from "../../__tests__/support/tmp-dir-teardown.js";
import { contentHash as digest } from "../../__tests__/support/content-hash.js";

const OWNER_ONE = "00000000-0000-4000-8000-000000000001";
const OWNER_TWO = "00000000-0000-4000-8000-000000000002";
const scratchDirs: string[] = [];

function createFixture(options: Readonly<{ now?: () => number; ttlMs?: number; maxReceipts?: number }> = {}) {
  const directory = mkdtempSync(join(tmpdir(), "ave-tailnet-controller-receipts-"));
  scratchDirs.push(directory);
  const filePath = join(directory, "command-receipts.json");
  return {
    filePath,
    store: new TailnetControllerReceiptStore({ filePath, ...options }),
  };
}

function reservation(overrides: Partial<TailnetControllerReceiptReservation> = {}): TailnetControllerReceiptReservation {
  return {
    keyDigest: digest("actor-digest\u0000command-id"),
    intentDigest: digest("canonical command intent"),
    conversationDigest: digest("private conversation id"),
    ownerId: OWNER_ONE,
    ...overrides,
  };
}

afterEach(async () => {
  for (const directory of scratchDirs.splice(0)) await cleanupTmpDir(directory);
});

describe("Tailnet controller receipt store", () => {
  it("queues competing owners across store instances until the first reservation is durable", async () => {
    const { store, filePath } = createFixture();
    const restarted = new TailnetControllerReceiptStore({ filePath });
    const paused = deferred<void>();
    const resume = deferred<void>();
    const replace = authority.replaceAveHomeAuthorityFileIfAsync;
    const writer = vi.spyOn(authority, "replaceAveHomeAuthorityFileIfAsync").mockImplementationOnce(async (...args) => {
      paused.resolve();
      await resume.promise;
      return replace(...args);
    });
    try {
      const first = store.reserve(reservation());
      await paused.promise;
      const second = restarted.reserve(reservation({ ownerId: OWNER_TWO }));
      await Promise.resolve();
      expect(writer).toHaveBeenCalledOnce();
      resume.resolve();
      await expect(first).resolves.toEqual({ kind: "reserved" });
      await expect(second).resolves.toEqual({ kind: "outcome-unknown" });
    } finally {
      resume.resolve();
      writer.mockRestore();
    }
  });

  it("does not replace a newer replay fence or reserve after authority is withdrawn during a retry", async () => {
    const { store, filePath } = createFixture();
    const first = reservation();
    await store.reserve(first);
    const original = readFileSync(filePath, "utf8");
    const second = reservation({ keyDigest: digest("second") });
    const replace = authority.replaceAveHomeAuthorityFileIfAsync;
    const writer = vi.spyOn(authority, "replaceAveHomeAuthorityFileIfAsync");
    let current = true;
    try {
      writer.mockImplementationOnce(async (...args) => {
        expect(args[2]()).toBe(true);
        await Promise.resolve();
        current = false;
        return replace(...args);
      });
      await expect(store.reserve(second, () => current)).rejects.toThrow("reservation-invalid");
      expect(readFileSync(filePath, "utf8")).toBe(original);
      const newer = original.replace(OWNER_ONE, OWNER_TWO);
      writer.mockImplementationOnce(async (...args) => {
        await Promise.resolve();
        writeFileSync(filePath, newer);
        return replace(...args);
      });
      await expect(store.settle(first)).rejects.toThrow("reservation-invalid");
      expect(readFileSync(filePath, "utf8")).toBe(newer);
      await expect(store.reserve(first)).resolves.toEqual({ kind: "outcome-unknown" });
    } finally {
      writer.mockRestore();
    }
  });

  it("preserves terminal receipts across restart and rejects changed intent or conversation", async () => {
    const fixture = createFixture();
    const first = reservation();
    expect(await fixture.store.reserve(first)).toEqual({ kind: "reserved" });
    await fixture.store.settle(first);

    const restarted = new TailnetControllerReceiptStore({ filePath: fixture.filePath });
    expect(await restarted.reserve({ ...first, ownerId: OWNER_TWO })).toEqual({ kind: "duplicate" });
    expect(await restarted.reserve({ ...first, ownerId: OWNER_TWO, intentDigest: digest("changed command intent") })).toEqual({ kind: "conflict" });
    expect(await restarted.reserve({ ...first, ownerId: OWNER_TWO, conversationDigest: digest("other private conversation") })).toEqual({ kind: "conflict" });
  });

  it("turns a crash-left reservation into outcome-unknown for a new owner without replaying", async () => {
    const fixture = createFixture();
    const first = reservation();
    expect(await fixture.store.reserve(first)).toEqual({ kind: "reserved" });
    expect(await fixture.store.reserve(first)).toEqual({ kind: "duplicate" });

    const restarted = new TailnetControllerReceiptStore({ filePath: fixture.filePath });
    expect(await restarted.reserve({ ...first, ownerId: OWNER_TWO })).toEqual({ kind: "outcome-unknown" });
  });

  it("does not expire a long-running reservation, including after restart", async () => {
    let now = 1_700_000_000_000;
    const fixture = createFixture({ now: () => now, ttlMs: 1_000 });
    const first = reservation();
    expect(await fixture.store.reserve(first)).toEqual({ kind: "reserved" });

    now += 1_001;
    const restarted = new TailnetControllerReceiptStore({
      filePath: fixture.filePath,
      now: () => now,
      ttlMs: 1_000,
    });
    expect(await restarted.reserve({ ...first, ownerId: OWNER_TWO })).toEqual({ kind: "outcome-unknown" });
  });

  it("starts the terminal replay window at settlement after a long-running reservation", async () => {
    let now = 1_700_000_000_000;
    const fixture = createFixture({ now: () => now, ttlMs: 1_000 });
    const first = reservation();
    expect(await fixture.store.reserve(first)).toEqual({ kind: "reserved" });

    now += 1_001;
    await fixture.store.settle(first);
    expect(await fixture.store.reserve({ ...first, ownerId: OWNER_TWO })).toEqual({ kind: "duplicate" });

    now += 1_001;
    expect(await fixture.store.reserve({ ...first, ownerId: OWNER_TWO })).toEqual({ kind: "reserved" });
  });

  it("fails closed at capacity instead of evicting a live receipt", async () => {
    const fixture = createFixture({ maxReceipts: 1 });
    const first = reservation();
    const second = reservation({ keyDigest: digest("actor-digest\u0000other-command") });
    expect(await fixture.store.reserve(first)).toEqual({ kind: "reserved" });
    expect(await fixture.store.reserve(second)).toEqual({ kind: "capacity-exhausted" });
    await fixture.store.releaseReserved(first);
    expect(await fixture.store.reserve(second)).toEqual({ kind: "reserved" });
  });

  it("fails closed when the durable file is malformed or violates the strict schema", async () => {
    const fixture = createFixture();
    writeFileSync(fixture.filePath, "not json", "utf8");
    await expect(fixture.store.reserve(reservation())).rejects.toThrow("tailnet-controller-receipt-store-invalid");

    writeFileSync(fixture.filePath, JSON.stringify({ version: 1, receipts: [], ignored: true }), "utf8");
    await expect(fixture.store.reserve(reservation())).rejects.toThrow("tailnet-controller-receipt-store-invalid");
  });

  it("persists only supplied digests and generated owner state, never controller plaintext", async () => {
    const fixture = createFixture();
    const rawLogin = "alice@example.test";
    const rawCommandId = "controller-command-secret";
    const rawInput = "send the private deployment plan";
    const rawConversation = "conversation-plaintext-secret";
    const input = reservation({
      keyDigest: digest(`${rawLogin}\u0000${rawCommandId}`),
      intentDigest: digest(rawInput),
      conversationDigest: digest(rawConversation),
    });

    expect(await fixture.store.reserve(input)).toEqual({ kind: "reserved" });
    const disk = readFileSync(fixture.filePath, "utf8");
    for (const value of [rawLogin, rawCommandId, rawInput, rawConversation]) expect(disk).not.toContain(value);
    expect(JSON.parse(disk)).toMatchObject({ version: 1, receipts: [{ keyDigest: input.keyDigest, intentDigest: input.intentDigest, conversationDigest: input.conversationDigest }] });
  });
});
