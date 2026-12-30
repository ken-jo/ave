import { afterEach, describe, expect, it, vi } from "vitest";
import { authorizeTrustedWindowsStart, EXTENSION_START_GRANT_TTL_MS, setExtensionStartAsker, type ExtensionStartAsker } from "../extension-start-consent.js";
import { sealWindowsExtensionDefinition, WindowsExtensionTrust, type ExactLaunchDefinition } from "../windows-extension-trust.js";

const key = Buffer.alloc(32, 1);
const directory = { path: "D:\\project", volumeSerial: "1", fileId: "2" };
const image = { ...directory, path: "D:\\binary.exe", digest: "test-image" };
const definition: ExactLaunchDefinition = {
  owner: "account", project: { kind: "project", id: "project", root: directory }, kind: "mcp-stdio",
  componentId: "server", source: "user configuration", generation: "generation", image,
  scripts: [{ ...image, path: "D:\\entry.js" }], argv: ["entry.js", "sensitive-argument"],
  environmentFingerprint: "fingerprint", cwd: directory, route: "ordinary-windows",
  cause: { kind: "unsupported-isolation-backend", code: "mxc-base-container-unavailable" },
};

function approvalFixture(ask: ExtensionStartAsker["ask"]) {
  setExtensionStartAsker({ ask, notify: vi.fn() });
  let store: unknown;
  const write = vi.fn((value: unknown, current: () => boolean, committed: () => void) => {
    if (!current()) throw new Error("stale");
    store = value;
    committed();
  });
  const controller = new AbortController();
  const identity = sealWindowsExtensionDefinition(definition, key);
  const trust = new WindowsExtensionTrust({ read: () => store, write });
  const start = {
    key: "mcp-stdio:fixture", identity, kind: "mcp-stdio", label: "fixture", cause: "no-backend",
    trustedWindows: { source: "configuration", command: "test.exe", argv: ["[redacted]"], cwd: "D:\\project", reason: "mxc-base-container-unavailable" },
  } as const;
  return { input: { start, session: { sessionId: "fixture", attended: true, abortSignal: controller.signal }, trust }, controller, write };
}

afterEach(() => {
  setExtensionStartAsker(undefined);
  vi.useRealTimers();
});

describe("exact Windows launch trust", () => {
  it.each([
    { owner: "other account" }, { generation: "next generation" }, { argv: ["entry.js", "different"] },
    { environmentFingerprint: "another fingerprint" }, { cwd: { ...directory, fileId: "5" } },
    { cause: { kind: "verified-mxc-limitation", code: "writable-deny-ancestor", scope: [] } },
    { scripts: [{ ...image, digest: "changed script" }] },
  ] as const)("requires a fresh decision when %j changes", override => {
    const original = sealWindowsExtensionDefinition(definition, key);
    const changed = sealWindowsExtensionDefinition({ ...definition, ...override }, key);
    expect(changed).not.toBe(original);
  });

  it("revokes an exact receipt and invalidates its revision after trust is restored", async () => {
    let saved: unknown;
    const trust = new WindowsExtensionTrust({ read: () => saved, write: value => { saved = value; } });
    const id = sealWindowsExtensionDefinition(definition, key);
    const first = await trust.remember(id, () => true);
    expect(trust.revision(id)).toBe(first);
    expect(JSON.stringify(saved)).not.toContain("sensitive-argument");
    const revoked = trust.revoke(id);
    expect(trust.revision(id)).toBeUndefined();
    expect(await revoked).toBe(true);
    expect(trust.revision(id)).toBeUndefined();
    expect(await trust.remember(id, () => true)).not.toBe(first);
  });

  it("invalidates a waiting publication immediately on revocation without dropping unrelated concurrent writes", async () => {
    const one = "a".repeat(64), two = "b".repeat(64);
    let saved: unknown;
    let resume!: () => void;
    const wait = new Promise<void>(resolve => { resume = resolve; });
    const trust = new WindowsExtensionTrust({
      read: () => saved,
      write: async (value, current, committed) => {
        await wait;
        if (!current()) throw new Error("stale");
        saved = value;
        committed();
      },
    });
    const create = vi.fn();
    const pending = trust.remember(one, () => true, create);
    await Promise.resolve();
    const revoke = trust.revokeAll();
    const next = [trust.remember(one, () => true), trust.remember(two, () => true)];
    resume();
    await expect(pending).rejects.toThrow("stale");
    await revoke;
    const [first, second] = await Promise.all(next);
    expect(create).not.toHaveBeenCalled();
    expect(trust.revision(one)).toBe(first);
    expect(trust.revision(two)).toBe(second);
  });

  it("refuses a stale answer, malformed authority file or failed write", async () => {
    const id = sealWindowsExtensionDefinition(definition, key);
    const write = vi.fn(() => { throw new Error("write failed"); });
    const trust = new WindowsExtensionTrust({ read: () => undefined, write });
    await expect(trust.remember(id, () => false)).rejects.toThrow();
    expect(write).not.toHaveBeenCalled();
    await expect(trust.remember(id, () => true)).rejects.toThrow("write failed");
    expect(trust.revision(id)).toBeUndefined();
    const broken = new WindowsExtensionTrust({ read: () => ({ version: 2, receipts: {} }), write });
    expect(() => broken.revision(id)).toThrow();
  });
});

describe("one-use Windows launch authority", () => {
  it("requires a fresh once-only answer for a PATH-resolved external image", async () => {
    const ask = vi.fn<ExtensionStartAsker["ask"]>(async rows => new Map(rows.map(row => [row.key, "yes"])));
    ask.mockImplementationOnce(async rows => new Map(rows.map(row => [row.key, "trust-definition"])));
    const { input, write } = approvalFixture(ask);
    const external = { ...input, start: { ...input.start,
      trustedWindows: { ...input.start.trustedWindows, reason: "image-path-unverified" as const },
    } };

    expect(await authorizeTrustedWindowsStart(external)).toBeUndefined();
    expect(write).not.toHaveBeenCalled();
    expect((await authorizeTrustedWindowsStart(external))?.spend()).toBe(true);
    expect((await authorizeTrustedWindowsStart(external))?.spend()).toBe(true);
    expect(ask).toHaveBeenCalledTimes(3);
    expect(write).not.toHaveBeenCalled();
  });

  it("spends a run-once answer once without saving trust", async () => {
    const { input, write } = approvalFixture(async rows => new Map(rows.map(row => [row.key, "yes"])));
    const authorization = await authorizeTrustedWindowsStart(input);
    expect(authorization?.spend()).toBe(true);
    expect(authorization?.spend()).toBe(false);
    expect(write).not.toHaveBeenCalled();
  });

  it("reuses explicit trust but refuses an outstanding permit after revocation", async () => {
    const ask = vi.fn<ExtensionStartAsker["ask"]>(async rows => new Map(rows.map(row => [row.key, "trust-definition"])));
    const { input, write } = approvalFixture(ask);
    const first = await authorizeTrustedWindowsStart(input);
    const create = vi.fn(() => expect(first?.spend()).toBe(true));
    await first?.remember?.(() => {}, create);
    expect(create).toHaveBeenCalledOnce();
    const outstanding = await authorizeTrustedWindowsStart(input);
    expect(outstanding).toBeDefined();
    expect(ask).toHaveBeenCalledOnce();
    expect(write).toHaveBeenCalledOnce();
    expect(await input.trust.revoke(input.start.identity)).toBe(true);
    expect(outstanding?.spend()).toBe(false);
    (await authorizeTrustedWindowsStart(input))?.discard();
    expect(ask).toHaveBeenCalledTimes(2);
  });

  it.each(["no", "revoked", "cancelled", "expired"] as const)("issues no authority after %s", async disposition => {
    let answer: (value: Awaited<ReturnType<ExtensionStartAsker["ask"]>>) => void = () => { throw new Error("missing card"); };
    let rowKey = "";
    const { input, controller, write } = approvalFixture(rows => {
      rowKey = rows[0]?.key ?? "";
      return new Promise(resolve => { answer = resolve; });
    });
    vi.useFakeTimers();
    const pending = authorizeTrustedWindowsStart(input);
    expect(await authorizeTrustedWindowsStart(input)).toBeUndefined();
    if (disposition === "revoked") await input.trust.revokeAll();
    if (disposition === "cancelled") controller.abort();
    if (disposition === "expired") vi.advanceTimersByTime(EXTENSION_START_GRANT_TTL_MS);
    answer(new Map([[rowKey, disposition === "no" ? "no" : "trust-definition"]]));
    expect(await pending).toBeUndefined();
    expect(write).not.toHaveBeenCalled();
  });
});
