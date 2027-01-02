import { describe, expect, it, vi } from "vitest";
import { RecentlyDeniedStore } from "../reviewer/recently-denied.js";
import { maskSensitiveData } from "../../shared/dlp.js";
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { useTempDirs as createTempDirs } from "../../__tests__/test-helpers.js";
import { openFeatureNamespace, type FeatureNamespaceHandle } from "../../main/storage/feature-namespace.js";

function storage() {
  let saved: unknown = [];
  return {
    namespace: {
      readJson: vi.fn(async () => structuredClone(saved)),
      writeJson: vi.fn(async (_name: string, value: unknown) => { saved = structuredClone(value); }),
    } as unknown as FeatureNamespaceHandle,
    saved: () => saved,
  };
}
const SAMPLE = { toolName: "write_file", source: "builtin" as const, category: "write" as const, inputSummary: '{"password":"private-value"}', reason: "Denied" };

const tempDir = createTempDirs("denial-store-");

describe("recent denial history", () => {
  it("retries a locked first read without losing earlier denials or replaying a failed write", async () => {
    const fixture = storage();
    const first = await new RecentlyDeniedStore(fixture.namespace).append(SAMPLE);
    const store = new RecentlyDeniedStore(fixture.namespace);
    vi.mocked(fixture.namespace.readJson).mockRejectedValueOnce(new Error("locked")).mockRejectedValueOnce(new Error("locked"));
    await expect(store.list()).rejects.toThrow("locked");
    await expect(store.append(SAMPLE)).rejects.toThrow("locked");
    expect(fixture.namespace.writeJson).toHaveBeenCalledTimes(1);
    const second = await store.append(SAMPLE);
    expect((await store.list()).map(item => item.id)).toEqual([second, first]);
  });

  it.each(["{}", "[{}]"])("preserves the original before rewriting malformed history %s", async raw => {
    const files = openFeatureNamespace("permissions", tempDir(), { role: "ordinary" });
    const store = new RecentlyDeniedStore(files);
    await files.writeJson("recently-denied.json", []);
    const path = join(files.dir, "recently-denied.json");
    writeFileSync(path, raw);
    expect(await store.list()).toEqual([]);
    await store.append(SAMPLE);
    expect(readFileSync(`${path}.damaged.bak`, "utf8")).toBe(raw);
    expect(await new RecentlyDeniedStore(files).list()).toHaveLength(1);
  });

  it("persists redacted display fields without replay authority", async () => {
    const fixture = storage();
    const store = new RecentlyDeniedStore(fixture.namespace);
    const execute = vi.fn(async () => undefined);
    await store.append({ ...SAMPLE, rerun: execute });
    expect(JSON.stringify(fixture.saved())).not.toContain("private-value");
    expect(fixture.saved()).toEqual([expect.objectContaining({ reason: "Denied" })]);
    expect(Object.keys((fixture.saved() as object[])[0])).not.toContain("rerun");
    expect((await store.list())[0].rerunAvailable).toBe(true);
    const restarted = new RecentlyDeniedStore(fixture.namespace);
    expect((await restarted.list())[0].rerunAvailable).toBe(false);
    expect(await restarted.rerun((await store.list())[0].id)).toEqual({ ok: false, error: "rerun-unavailable" });
    expect(execute).not.toHaveBeenCalled();
  });
  it("consumes the live executor closure once and never stores its result", async () => {
    const fixture = storage();
    const store = new RecentlyDeniedStore(fixture.namespace);
    const execute = vi.fn(async () => ({ decision: "allow" }));
    const id = await store.append({ ...SAMPLE, rerun: execute });
    expect(await store.rerun(id)).toEqual({ ok: true });
    expect(await store.rerun(id)).toEqual({ ok: false, error: "rerun-unavailable" });
    expect(execute).toHaveBeenCalledOnce();
    expect(JSON.stringify(fixture.saved())).not.toContain("allow");
  });
  it("caps records, summaries and live closures together", async () => {
    const fixture = storage();
    const store = new RecentlyDeniedStore(fixture.namespace);
    const execute = vi.fn(async () => undefined);
    const first = await store.append({ ...SAMPLE, rerun: execute });
    await Promise.all(Array.from({ length: 105 }, () => store.append({ ...SAMPLE, inputSummary: "x".repeat(5000), rerun: execute })));
    const records = await store.list();
    expect(records).toHaveLength(100);
    expect(records.every((row) => row.inputSummary.length <= 2048)).toBe(true);
    expect(await store.rerun(first)).toEqual({ ok: false, error: "rerun-unavailable" });
    expect(fixture.saved()).toHaveLength(100);
  });
  it("rejects concurrent reruns and reports failed execution without restoring authority", async () => {
    const fixture = storage();
    const store = new RecentlyDeniedStore(fixture.namespace);
    let release!: () => void;
    const execute = () => new Promise<void>((_resolve, reject) => { release = () => reject(new Error("failed")); });
    const id = await store.append({ ...SAMPLE, rerun: execute });
    const first = store.rerun(id);
    expect(await store.rerun(id)).toEqual({ ok: false, error: "rerun-in-progress" });
    release();
    expect(await first).toEqual({ ok: false, error: "rerun-failed" });
    expect((await store.list())[0].rerunAvailable).toBe(false);
  });
  it("shares hydration when a list overlaps the first append", async () => {
    const fixture = storage();
    let release!: (value: unknown) => void;
    const loaded = new Promise<unknown>((resolve) => { release = resolve; });
    const readJson = vi.fn(async () => loaded);
    const namespace = { ...fixture.namespace, readJson } as FeatureNamespaceHandle;
    const store = new RecentlyDeniedStore(namespace);
    const listing = store.list();
    const appending = store.append(SAMPLE);
    await Promise.resolve();
    release([]);
    await Promise.all([listing, appending]);
    expect(readJson).toHaveBeenCalledOnce();
    expect(await store.list()).toHaveLength(1);
    expect(fixture.saved()).toHaveLength(1);
  });
  // A random v4 UUID whose first three groups form a Luhn-valid 16-digit run, so content
  // DLP reads "99764086-5768-4136" as a card number. Seen once in CI as a minted session id.
  const CARD_SHAPED_SESSION_ID = "99764086-5768-4136-8cbf-821b5b38d2a1";
  it("keeps a structural session id verbatim even when content DLP would mask its digits", async () => {
    expect(maskSensitiveData(CARD_SHAPED_SESSION_ID, { pii: true }).masked).toBe("********-****-4136-8cbf-821b5b38d2a1");
    const fixture = storage();
    const store = new RecentlyDeniedStore(fixture.namespace);
    const invocationRef = { toolUseId: "write-1", inputDigest: "a".repeat(64), rootDigest: "b".repeat(64) };
    await store.append({ ...SAMPLE, sessionId: CARD_SHAPED_SESSION_ID, invocationRef });
    expect(fixture.saved()).toEqual([expect.objectContaining({ sessionId: CARD_SHAPED_SESSION_ID })]);
    const restarted = new RecentlyDeniedStore(fixture.namespace);
    const resolver = vi.fn(async () => ({ ok: true as const }));
    restarted.setReplayResolver(resolver);
    const [entry] = await restarted.list();
    expect(entry).toMatchObject({ sessionId: CARD_SHAPED_SESSION_ID, rerunAvailable: true });
    expect(await restarted.rerun(entry!.id)).toEqual({ ok: true });
    expect(resolver).toHaveBeenCalledWith(expect.objectContaining({ sessionId: CARD_SHAPED_SESSION_ID }));
  });
  it("still content-redacts a session field that is not a structural session id", async () => {
    const fixture = storage();
    const store = new RecentlyDeniedStore(fixture.namespace);
    await store.append({ ...SAMPLE, sessionId: "call 010-1234-5678" });
    expect(JSON.stringify(fixture.saved())).not.toContain("1234-5678");
    expect((await store.list())[0]!.rerunAvailable).toBe(false);
  });
  it("ignores legacy queue records and cannot hydrate callbacks or grants", async () => {
    const namespace = { readJson: vi.fn(async () => [{ id: "old", status: "approved", grant: { path: "/" } }]) } as unknown as FeatureNamespaceHandle;
    expect(await new RecentlyDeniedStore(namespace).list()).toEqual([]);
    expect(namespace.readJson).toHaveBeenCalledWith("recently-denied.json", []);
  });
});
