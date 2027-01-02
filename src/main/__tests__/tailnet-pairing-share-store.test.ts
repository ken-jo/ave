import { refuseNamespaceFileCreation } from "../../__tests__/support/feature-namespace.js";
import { afterEach, describe, expect, it } from "vitest";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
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
      return existsSync(join(directory, name)) ? JSON.parse(readFileSync(join(directory, name), "utf8")) as T : fallback;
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

async function makeStore(nowRef: { value: number }, directory = mkdtempSync(join(tmpdir(), "ave-tailnet-sharing-"))) {
  directories.push(directory);
  const store = createTailnetPairingShareStore({
    getOwnerActorId: () => ACTOR,
    namespace: namespace(directory),
    now: () => nowRef.value,
  });
  await store.open();
  return { store, directory };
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

  it("keeps a share without an end until the owner ends it, also after a restart", async () => {
    const now = { value: 10_000 };
    const { store, directory } = await makeStore(now);
    const pairingId = await activePairing(store);
    await expect(store.createShare({ ...shareInput(pairingId, "observe"), ttlMs: null })).resolves.toMatchObject({ expiresAt: null });
    now.value += 400 * 24 * 60 * 60 * 1_000;
    const { store: reopened } = await makeStore(now, directory);
    const [share] = reopened.ownerSnapshot(CONVERSATION).shares;
    expect(share?.expiresAt).toBeNull();
    expect(reopened.resolveActiveShare(ACTOR, CONVERSATION, "observe")).not.toBeNull();
    await expect(reopened.revokeShare(share?.id ?? "")).resolves.toBe(true);
    expect(reopened.resolveActiveShare(ACTOR, CONVERSATION, "observe")).toBeNull();
  });

  it("continues after a rejected claim and admits only the first concurrent owner claim", async () => {
    const { store } = await makeStore({ value: 50_000 });
    const { code } = await store.createInvitation(100);
    const refused = store.claimInvitation(code, OTHER_ACTOR);
    const first = store.claimInvitation(code, ACTOR);
    const second = store.claimInvitation(code, ACTOR);

    await expect(refused).rejects.toThrow("tailnet-owner-identity-mismatch");
    await expect(first).resolves.not.toBeNull();
    await expect(second).resolves.toBeNull();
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

  it.each(["share", "pairing"] as const)("ends a %s at once when that cannot be saved, and saves it with the next change", async (what) => {
    const now = { value: 130_000 };
    const { store, directory } = await makeStore(now);
    const pairingId = await activePairing(store);
    const share = await store.createShare(shareInput(pairingId, "control"));
    if (!share) throw new Error("setup failed");
    const file = join(directory, "pairing-share.json");
    const saved = readFileSync(file, "utf8");
    rmSync(file);
    mkdirSync(file);
    let changes = 0;
    store.subscribe(() => { changes += 1; });

    await expect(what === "share" ? store.revokeShare(share.pairing.shareId) : store.revokePairing(pairingId))
      .rejects.toThrow("tailnet-pairing-share-store-invalid");
    expect(changes).toBe(1);
    expect(store.isAuthorityCurrent(share, CONVERSATION, "control")).toBe(false);
    expect(store.currentPairing(ACTOR) === null).toBe(what === "pairing");

    rmSync(file, { recursive: true });
    writeFileSync(file, saved);
    await store.saveEndings();
    const { store: reopened } = await makeStore(now, directory);
    expect(reopened.isAuthorityCurrent(share, CONVERSATION, "control")).toBe(false);
    expect(reopened.currentPairing(ACTOR) === null).toBe(what === "pairing");
  });

  it("does not take over a grant that could not be saved", async () => {
    const { store, directory } = await makeStore({ value: 130_000 });
    const pairingId = await activePairing(store);
    rmSync(join(directory, "pairing-share.json"));
    mkdirSync(join(directory, "pairing-share.json"));
    await expect(store.createShare(shareInput(pairingId, "control"))).rejects.toThrow();
    expect(store.resolveActiveShare(ACTOR, CONVERSATION, "observe")).toBeNull();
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
