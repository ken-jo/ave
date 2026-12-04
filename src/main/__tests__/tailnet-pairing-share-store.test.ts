import { refuseNamespaceFileCreation } from "../../__tests__/support/feature-namespace.js";
import { afterEach, describe, expect, it, vi } from "vitest";
import { mkdirSync, existsSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { FeatureNamespaceHandle } from "../storage/feature-namespace.js";
import {
  createTailnetPairingShareStore,
  type TailnetShareActorId,
} from "../tailnet-pairing-share-store.js";
import { cleanupTmpDir } from "../../__tests__/support/tmp-dir-teardown.js";

const ACTOR = ("tailnet:" + "a".repeat(64)) as TailnetShareActorId;
const OTHER_ACTOR = ("tailnet:" + "b".repeat(64)) as TailnetShareActorId;
const CONVERSATION = "private-session-id-must-not-persist";
const OTHER_CONVERSATION = "different-private-session-id";

let directories: string[] = [];

afterEach(async () => {
  for (const directory of directories) await cleanupTmpDir(directory);
  directories = [];
});

function namespace(directory: string): FeatureNamespaceHandle {
  return {
    get dir(): string {
      return directory;
    },
    createFile: refuseNamespaceFileCreation,
    async readJson<T>(name: string, fallback: T): Promise<T> {
      const path = join(directory, name);
      return existsSync(path) ? JSON.parse(readFileSync(path, "utf8")) as T : fallback;
    },
    async writeJson<T>(name: string, value: T): Promise<void> {
      mkdirSync(directory, { recursive: true, mode: 0o700 });
      writeFileSync(join(directory, name), JSON.stringify(value, null, 2) + "\n", "utf8");
    },
    async childDir(name: string): Promise<string> {
      const child = join(directory, name);
      mkdirSync(child, { recursive: true, mode: 0o700 });
      return child;
    },
  };
}

async function makeStore(nowRef: { value: number }) {
  const directory = mkdtempSync(join(tmpdir(), "ave-tailnet-sharing-"));
  directories.push(directory);
  const storeNamespace = namespace(directory);
  const store = createTailnetPairingShareStore({
    getOwnerActorId: () => ACTOR,
    namespace: storeNamespace,
    now: () => nowRef.value,
  });
  await store.open();
  return { store, directory, storeNamespace };
}

async function activePairing(
  store: ReturnType<typeof createTailnetPairingShareStore>,
  actor = ACTOR,
): Promise<string> {
  const invitation = await store.createInvitation();
  const claim = await store.claimInvitation(invitation.code, actor);
  expect(claim).not.toBeNull();
  expect(await store.activatePairing(claim!.pairingId)).toBe(true);
  return claim!.pairingId;
}

function shareInput(pairingId: string, permission: "observe" | "control", conversationId = CONVERSATION) {
  return { pairingId, conversationId, permission };
}

describe("TailnetPairingShareStore", () => {
  it("keeps pairing distinct from conversation authority and never persists raw invite or conversation values", async () => {
    const now = { value: 10_000 };
    const { store, directory } = await makeStore(now);
    const invitation = await store.createInvitation();
    const claim = await store.claimInvitation(invitation.code, ACTOR);

    expect(claim).not.toBeNull();
    expect(store.resolveActiveShare(ACTOR, CONVERSATION, "observe")).toBeNull();
    expect(await store.activatePairing(claim!.pairingId)).toBe(true);
    expect(store.resolveActiveShare(ACTOR, CONVERSATION, "observe")).toBeNull();

    const share = await store.createShare({
      pairingId: claim!.pairingId,
      conversationId: CONVERSATION,
    });
    expect(share).toMatchObject({
      actorId: ACTOR,
      expiresAt: expect.any(Number),
      permission: "observe",
      pairing: {
        pairingId: claim!.pairingId,
        pairingEpoch: 1,
        shareEpoch: 1,
        scope: expect.stringMatching(/^[0-9a-f-]{36}$/i),
      },
    });
    expect(store.resolveActiveShare(ACTOR, CONVERSATION, "observe")).toMatchObject({
      pairing: share!.pairing,
      expiresAt: share!.expiresAt,
    });
    expect(store.resolveActiveShare(ACTOR, CONVERSATION, "control")).toBeNull();
    expect(store.resolveActiveShare(ACTOR, OTHER_CONVERSATION, "observe")).toBeNull();

    const persisted = readFileSync(join(directory, "pairing-share.json"), "utf8");
    expect(persisted).not.toContain(invitation.code);
    expect(persisted).not.toContain(CONVERSATION);
    expect(persisted).not.toContain(OTHER_CONVERSATION);
    expect(persisted).not.toContain("owner@example.com");
  });

  it("uses an invite once, does not let an account create duplicate pending pairings, and expires claims", async () => {
    const now = { value: 50_000 };
    const { store } = await makeStore(now);
    const invitation = await store.createInvitation(100);
    const first = await store.claimInvitation(invitation.code, ACTOR);

    expect(first).not.toBeNull();
    await expect(store.claimInvitation(invitation.code, OTHER_ACTOR)).rejects.toThrow("tailnet-owner-identity-mismatch");
    expect(await store.claimInvitation(invitation.code, ACTOR)).toBeNull();

    const secondInvitation = await store.createInvitation(100);
    expect(await store.claimInvitation(secondInvitation.code, ACTOR)).toBeNull();

    now.value += 101;
    const expiredInvitation = await store.createInvitation(100);
    now.value += 101;
    await expect(store.claimInvitation(expiredInvitation.code, OTHER_ACTOR)).rejects.toThrow("tailnet-owner-identity-mismatch");
  });

  it("reports the pairing an account already holds so a re-entry mints no second invitation", async () => {
    const now = { value: 70_000 };
    const { store } = await makeStore(now);
    expect(store.currentPairing(ACTOR)).toBeNull();

    const invitation = await store.createInvitation(100);
    const claim = await store.claimInvitation(invitation.code, ACTOR);
    expect(store.currentPairing(ACTOR)).toMatchObject({
      id: claim!.pairingId,
      state: "pending",
      expiresAt: claim!.expiresAt,
    });
    expect(store.currentPairing(OTHER_ACTOR)).toBeNull();

    // An approved pairing has no deadline and is still reported: with no share yet, the owner's browser comes back to the same page.
    expect(await store.activatePairing(claim!.pairingId)).toBe(true);
    expect(store.currentPairing(ACTOR)).toMatchObject({ state: "active", expiresAt: null });

    expect(await store.revokePairing(claim!.pairingId)).toBe(true);
    expect(store.currentPairing(ACTOR)).toBeNull();
  });

  it("replaces an old public scope, applies control as a separate share grant, and makes old bindings fail closed", async () => {
    const now = { value: 90_000 };
    const { store } = await makeStore(now);
    const pairingId = await activePairing(store);
    const observe = await store.createShare(shareInput(pairingId, "observe"));
    expect(observe).not.toBeNull();

    const control = await store.createShare(shareInput(pairingId, "control"));
    expect(control).not.toBeNull();
    expect(control!.pairing.scope).not.toBe(observe!.pairing.scope);
    expect(store.isAuthorityCurrent(observe!, CONVERSATION, "observe")).toBe(false);
    expect(store.isAuthorityCurrent(control!, CONVERSATION, "control")).toBe(true);
    expect(store.resolveActiveShare(ACTOR, CONVERSATION, "control")).toMatchObject({
      pairing: control!.pairing,
    });

    expect(await store.revokeShare(control!.pairing.shareId)).toBe(true);
    expect(store.isAuthorityCurrent(control!, CONVERSATION, "control")).toBe(false);
    expect(await store.revokeShare(control!.pairing.shareId)).toBe(false);
  });

  it("atomically revokes every share when a pairing is revoked and emits a recheck signal after durable mutation", async () => {
    const now = { value: 130_000 };
    const { store } = await makeStore(now);
    const pairingId = await activePairing(store);
    const first = await store.createShare(shareInput(pairingId, "control"));
    const second = await store.createShare(shareInput(pairingId, "observe", OTHER_CONVERSATION));
    let changes = 0;
    const unsubscribe = store.subscribe(() => {
      changes += 1;
    });

    expect(await store.revokePairing(pairingId)).toBe(true);
    unsubscribe();

    expect(changes).toBe(1);
    expect(store.isAuthorityCurrent(first!, CONVERSATION, "control")).toBe(false);
    expect(store.isAuthorityCurrent(second!, OTHER_CONVERSATION, "observe")).toBe(false);
    expect(store.resolveActiveShare(ACTOR, CONVERSATION, "observe")).toBeNull();
    expect(store.ownerSnapshot().shares).toEqual([]);
  });

  it("round-trips valid durable state and fails closed for a corrupt file", async () => {
    const now = { value: 200_000 };
    const directory = mkdtempSync(join(tmpdir(), "ave-tailnet-sharing-persist-"));
    directories.push(directory);
    const first = createTailnetPairingShareStore({
    getOwnerActorId: () => ACTOR,
      namespace: namespace(directory),
      now: () => now.value,
    });
    await first.open();
    const pairingId = await activePairing(first);
    const authority = await first.createShare(shareInput(pairingId, "control"));
    expect(authority).not.toBeNull();

    const restored = createTailnetPairingShareStore({
    getOwnerActorId: () => ACTOR,
      namespace: namespace(directory),
      now: () => now.value,
    });
    await restored.open();
    expect(restored.isAuthorityCurrent(authority!, CONVERSATION, "control")).toBe(true);

    writeFileSync(join(directory, "pairing-share.json"), "{not-json", "utf8");
    const corrupt = createTailnetPairingShareStore({
    getOwnerActorId: () => ACTOR,
      namespace: namespace(directory),
      now: () => now.value,
    });
    await expect(corrupt.open()).rejects.toThrow("tailnet-pairing-share-store-invalid");
  });
});

it("does not report an archived revoked pairing as a current owner mismatch", async () => {
  const now = { value: 300_000 };
  const { store, directory } = await makeStore(now);
  const pairingId = await activePairing(store);
  await store.revokePairing(pairingId);
  const restored = createTailnetPairingShareStore({ getOwnerActorId: () => OTHER_ACTOR, namespace: namespace(directory), now: () => now.value });
  await restored.open();
  expect(restored.ownerSnapshot()).toMatchObject({ pairings: [], shares: [] });
  expect(restored.ownerSnapshot().ownerIdentityError).toBeUndefined();
});

describe("pairing display metadata", () => {
  it("keeps an active pairing and its share when display times are outside the date range", async () => {
    const now = { value: 10_000 };
    const { store, directory } = await makeStore(now);
    const pairingId = await activePairing(store);
    await store.createShare(shareInput(pairingId, "observe"));
    const path = join(directory, "pairing-share.json");
    const saved = JSON.parse(readFileSync(path, "utf8"));
    saved.pairings[0].claimedAt = Number.MAX_SAFE_INTEGER;
    saved.pairings[0].lastSeenAt = Number.MAX_SAFE_INTEGER;
    writeFileSync(path, JSON.stringify(saved));

    const reopened = createTailnetPairingShareStore({ namespace: namespace(directory), getOwnerActorId: () => ACTOR, now: () => now.value });
    await reopened.open();
    expect(reopened.currentPairing(ACTOR)).toMatchObject({ id: pairingId, claimedAt: null, lastSeenAt: null });
    expect(reopened.resolveActiveShare(ACTOR, CONVERSATION, "observe")?.pairing.pairingId).toBe(pairingId);
  });

  it("migrates a saved v1 pairing with unknown metadata while preserving its authority", async () => {
    const now = { value: 10_000 };
    const { store, directory } = await makeStore(now);
    const pairingId = await activePairing(store);
    await store.createShare(shareInput(pairingId, "observe"));
    const path = join(directory, "pairing-share.json");
    const saved = JSON.parse(readFileSync(path, "utf8"));
    const { label: _label, claimedAt: _claimedAt, lastSeenAt: _lastSeenAt, ...legacyPairing } = saved.pairings[0];
    const legacy = JSON.stringify({ ...saved, version: 1, pairings: [legacyPairing] });
    writeFileSync(path, legacy);

    const reopened = createTailnetPairingShareStore({ namespace: namespace(directory), getOwnerActorId: () => ACTOR, now: () => now.value });
    await reopened.open();
    expect(reopened.ownerSnapshot().pairings).toEqual([
      expect.objectContaining({ id: pairingId, label: null, claimedAt: null, lastSeenAt: null }),
    ]);
    expect(reopened.resolveActiveShare(ACTOR, CONVERSATION, "observe")?.pairing.pairingId).toBe(pairingId);
    expect(readFileSync(path, "utf8")).toBe(legacy);
    await reopened.createInvitation();
    expect(JSON.parse(readFileSync(path, "utf8"))).toMatchObject({
      version: 2,
      pairings: [{ id: pairingId, label: null, claimedAt: null, lastSeenAt: null }],
      shares: saved.shares,
    });
  });

  it.each([
    ["e\u200d\u0301", "é"],
    ["\u0000\u200d", null],
  ])("accepts a claim with optional display label %j", async (label, expected) => {
    const { store } = await makeStore({ value: 10_000 });
    const { code } = await store.createInvitation();
    expect(await store.claimInvitation(code, ACTOR, label)).not.toBeNull();
    expect(store.currentPairing(ACTOR)?.label).toBe(expected);
  });

  it("sanitizes a claim label, records guarded activity and erases the metadata on revoke", async () => {
    const now = { value: 10_000 };
    const { store, directory } = await makeStore(now);
    const { code } = await store.createInvitation();
    const label = `  Cafe\u0301 \u202e\u0000   ${"📱".repeat(100)}`;
    const claim = await store.claimInvitation(code, ACTOR, label);
    if (claim === null) throw new Error("Expected a valid claim");
    const { pairingId } = claim;
    expect(store.currentPairing(ACTOR)).toMatchObject({
      label: `Café ${"📱".repeat(59)}`, claimedAt: now.value, lastSeenAt: now.value,
    });
    await store.activatePairing(pairingId);
    now.value += 60_000;
    store.enqueueAuthenticatedAccess(OTHER_ACTOR, pairingId, () => {});
    store.enqueueAuthenticatedAccess(ACTOR, pairingId, () => { throw new Error("stale request"); });
    expect(store.currentPairing(ACTOR)?.lastSeenAt).toBe(10_000);
    const authorityFile = join(directory, "pairing-share.json");
    const original = readFileSync(authorityFile, "utf8");
    const activityFile = join(directory, "pairing-share.json.activity.json");
    store.enqueueAuthenticatedAccess(ACTOR, pairingId, () => {});
    expect(store.currentPairing(ACTOR)?.lastSeenAt).toBe(now.value);
    await vi.waitFor(() => expect(JSON.parse(readFileSync(activityFile, "utf8"))).toEqual({ [pairingId]: now.value }));
    expect(readFileSync(authorityFile, "utf8")).toBe(original);

    const reopened = createTailnetPairingShareStore({ namespace: namespace(directory), getOwnerActorId: () => ACTOR, now: () => now.value });
    const displayChanged = vi.fn();
    const authorityChanged = vi.fn();
    reopened.subscribe(displayChanged, { includeDisplay: true });
    reopened.subscribe(authorityChanged);
    await reopened.open();
    await vi.waitFor(() => expect(displayChanged).toHaveBeenCalledOnce());
    expect(authorityChanged).not.toHaveBeenCalled();
    expect(reopened.currentPairing(ACTOR)?.lastSeenAt).toBe(now.value);

    await store.revokePairing(pairingId);
    now.value += 60_000;
    store.enqueueAuthenticatedAccess(ACTOR, pairingId, () => {});
    await vi.waitFor(() => expect(JSON.parse(readFileSync(activityFile, "utf8"))).toEqual({}));
    const persisted = JSON.parse(readFileSync(join(directory, "pairing-share.json"), "utf8"));
    expect(persisted.pairings).toEqual([expect.objectContaining({
      id: pairingId, state: "revoked", label: null, lastSeenAt: null, claimedAt: null,
    })]);
    expect(store.currentPairing(ACTOR)).toBeNull();
  });

  it.each(["next activity write", "startup"] as const)("retries failed revocation cleanup on %s", async retry => {
    const now = { value: 10_000 };
    const { store, directory, storeNamespace } = await makeStore(now);
    const pairingId = await activePairing(store);
    const fileName = "pairing-share.json.activity.json";
    const activityFile = join(directory, fileName);
    const readActivity = () => JSON.parse(readFileSync(activityFile, "utf8")) as unknown;
    now.value += 60_000;
    store.enqueueAuthenticatedAccess(ACTOR, pairingId, () => {});
    await vi.waitFor(() => expect(readActivity()).toEqual({ [pairingId]: now.value }));

    const write = storeNamespace.writeJson.bind(storeNamespace);
    const cleanup = vi.fn().mockRejectedValueOnce(new Error("Storage unavailable"));
    vi.spyOn(storeNamespace, "writeJson").mockImplementation(async (name, value) => {
      if (name === fileName) await cleanup();
      await write(name, value);
    });
    await expect(store.revokePairing(pairingId)).resolves.toBe(true);
    await vi.waitFor(() => expect(cleanup).toHaveBeenCalledOnce());
    expect(store.currentPairing(ACTOR)).toBeNull();
    expect(readActivity()).toEqual({ [pairingId]: now.value });

    const nextPairingId = await activePairing(store);
    now.value += 60_000;
    if (retry === "next activity write") {
      store.enqueueAuthenticatedAccess(ACTOR, nextPairingId, () => {});
    } else {
      // Startup must keep timestamps for live pairings while discarding stale ones.
      await write(fileName, { [pairingId]: now.value - 60_000, [nextPairingId]: now.value });
      const reopened = createTailnetPairingShareStore({ namespace: storeNamespace, getOwnerActorId: () => ACTOR, now: () => now.value });
      await reopened.open();
      await vi.waitFor(() => expect(reopened.currentPairing(ACTOR)?.lastSeenAt).toBe(now.value));
    }
    await vi.waitFor(() => expect(readActivity()).toEqual({ [nextPairingId]: now.value }));
  });

  it("keeps the visit timestamp available when its write rejects", async () => {
    const now = { value: 10_000 };
    const { store, storeNamespace } = await makeStore(now);
    const invitation = await store.createInvitation();
    const claim = await store.claimInvitation(invitation.code, ACTOR);
    if (!claim) throw new Error("Expected a pairing");
    const write = vi.spyOn(storeNamespace, "writeJson").mockRejectedValueOnce(new Error("Storage unavailable"));
    const snapshotChanged = vi.fn();
    const authorityChanged = vi.fn();
    store.subscribe(snapshotChanged, { includeDisplay: true });
    store.subscribe(authorityChanged);

    now.value += 60_000;
    store.enqueueAuthenticatedAccess(ACTOR, claim.pairingId, () => {});
    await vi.waitFor(() => expect(snapshotChanged).toHaveBeenCalledOnce());
    expect(write).toHaveBeenCalledExactlyOnceWith("pairing-share.json.activity.json", {
      [claim.pairingId]: now.value,
    });
    expect(authorityChanged).not.toHaveBeenCalled();
    expect(store.currentPairing(ACTOR)?.lastSeenAt).toBe(now.value);
    await expect(store.activatePairing(claim.pairingId)).resolves.toBe(true);
  });
});
