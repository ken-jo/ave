import { afterEach, describe, expect, it } from "vitest";
import { mkdirSync, mkdtempSync, readFileSync, symlinkSync } from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { asarFixture } from "../../src/__tests__/support/asar-fixture.js";
import { cleanupTmpDir } from "../../src/__tests__/support/tmp-dir-teardown.js";
import {
  deriveMxcReleasePayloadRoots,
  measureMxcReleasePayload,
  measureMxcReleasePayloadIdentity,
  mxcReleasePayloadRoots,
  sameMxcReleasePayload,
  sameMxcReleasePayloadIdentity,
} from "../../scripts/lib/mxc-release-payload.mjs";

// The test runtime's patched file system treats any `app.asar` as an archive; fixtures write it as the plain file it is.
const plainFs = createRequire(import.meta.url)(process.env.ELECTRON_RUN_AS_NODE === undefined ? "node:fs" : "original-fs") as typeof import("node:fs");

/** A resources folder holding one file at every payload root. */
function writePackage(resources: string, arch: string): void {
  const { files, trees } = mxcReleasePayloadRoots(arch);
  for (const relative of [...files, ...trees.map((tree) => `${tree}/index.js`)]) {
    const file = join(resources, ...relative.split("/"));
    mkdirSync(dirname(file), { recursive: true });
    plainFs.writeFileSync(file, relative === "app.asar" ? asarFixture("relay.js", "relay") : `bytes of ${relative}`);
  }
}

describe("release payload", () => {
  const dirs: string[] = [];
  const fresh = () => { const dir = mkdtempSync(join(tmpdir(), "ave-release-payload-")); dirs.push(dir); return dir; };
  afterEach(async () => {
    for (const dir of dirs) plainFs.rmSync(dir, { recursive: true, force: true });
    await Promise.all(dirs.splice(0).map(cleanupTmpDir));
  });

  it.each(["x64", "arm64"])("names the %s containment files the package configuration ships", (arch) => {
    const { build } = JSON.parse(readFileSync(join(process.cwd(), "package.json"), "utf8")) as { build: unknown };
    const sorted = ({ files, trees }: { files: readonly string[]; trees: readonly string[] }) => ({ files: [...files].sort(), trees: [...trees].sort() });
    expect(sorted(deriveMxcReleasePayloadRoots(build, arch))).toEqual(sorted(mxcReleasePayloadRoots(arch)));
    expect(mxcReleasePayloadRoots(arch).files).toContain(`mxc/${arch}/wxc-exec.exe`);
    expect(() => mxcReleasePayloadRoots("ia32")).toThrow("architecture");
  });

  it("hashes every file under every root, keyed by its path under resources", async () => {
    const resources = fresh();
    writePackage(resources, "x64");
    plainFs.writeFileSync(join(resources, "unrelated.txt"), "outside the payload");
    const payload = await measureMxcReleasePayload(resources, "x64");
    expect(Object.keys(payload)).toEqual([...Object.keys(payload)].sort());
    expect(payload).toHaveProperty("app.asar");
    expect(payload).toHaveProperty("app.asar.unpacked/node_modules/@microsoft/mxc-sdk/index.js");
    expect(payload).not.toHaveProperty("unrelated.txt");
    expect(Object.values(payload).every((digest) => /^[a-f0-9]{64}$/u.test(digest))).toBe(true);
  });

  it("changes when a containment byte, an added file or a removed file changes", async () => {
    const resources = fresh();
    writePackage(resources, "x64");
    const a = await measureMxcReleasePayload(resources, "x64");
    expect(sameMxcReleasePayload(a, await measureMxcReleasePayload(resources, "x64"))).toBe(true);
    plainFs.writeFileSync(join(resources, "app.asar"), "another relay");
    expect(sameMxcReleasePayload(a, await measureMxcReleasePayload(resources, "x64"))).toBe(false);
    plainFs.writeFileSync(join(resources, "app.asar"), asarFixture("relay.js", "relay"));
    const sdk = join(resources, "app.asar.unpacked", "node_modules", "@microsoft", "mxc-sdk");
    plainFs.writeFileSync(join(sdk, "planted.dll"), "planted");
    expect(sameMxcReleasePayload(a, await measureMxcReleasePayload(resources, "x64"))).toBe(false);
    plainFs.rmSync(join(sdk, "planted.dll"));
    expect(sameMxcReleasePayload(a, await measureMxcReleasePayload(resources, "x64"))).toBe(true);
    plainFs.rmSync(join(resources, "mxc", "x64", "wxc-exec.exe"));
    await expect(measureMxcReleasePayload(resources, "x64")).rejects.toThrow();
  });

  it("identifies the payload at boot by each file size and the archive header digest alone", async () => {
    const resources = fresh();
    writePackage(resources, "x64");
    const payload = await measureMxcReleasePayload(resources, "x64");
    const identity = await measureMxcReleasePayloadIdentity(resources, "x64");
    expect(Object.keys(identity.sizes)).toEqual(Object.keys(payload));
    expect(identity.asarHeaderSha256).toMatch(/^[a-f0-9]{64}$/u);
    const same = async () => sameMxcReleasePayloadIdentity(identity, await measureMxcReleasePayloadIdentity(resources, "x64"));
    expect(await same()).toBe(true);
    plainFs.writeFileSync(join(resources, "app.asar"), asarFixture("other.js", "relay"));
    expect(await same()).toBe(false);
    plainFs.writeFileSync(join(resources, "app.asar"), asarFixture("relay.js", "relay"));
    const launcher = join(resources, "mxc", "x64", "wxc-exec.exe");
    plainFs.writeFileSync(launcher, "a longer launcher");
    expect(await same()).toBe(false);
    plainFs.writeFileSync(join(resources, "app.asar.unpacked", "node_modules", "koffi", "planted.node"), "planted");
    expect(await same()).toBe(false);
    plainFs.rmSync(join(resources, "app.asar.unpacked", "node_modules", "koffi", "planted.node"));
    // Bounded claim: a same-size byte change under an unchanged header passes the boot identity; the full manifest the
    // post-package and installer checks compare catches it.
    plainFs.writeFileSync(launcher, "bytes of mxc/x64/wxc-exec.exe".replace("bytes", "BYTES"));
    expect(await same()).toBe(true);
    expect(sameMxcReleasePayload(payload, await measureMxcReleasePayload(resources, "x64"))).toBe(false);
  });

  it.each([
    ["a plain file", Buffer.from("bytes of app.asar")],
    ["a truncated header", asarFixture("relay.js").subarray(0, 12)],
    ["an oversized header size", Buffer.from([4, 0, 0, 0, 0xff, 0xff, 0xff, 0x7f])],
  ])("refuses an archive that is %s", async (_label, bytes) => {
    const resources = fresh();
    writePackage(resources, "x64");
    plainFs.writeFileSync(join(resources, "app.asar"), bytes);
    await expect(measureMxcReleasePayloadIdentity(resources, "x64")).rejects.toThrow();
  });

  it("refuses a link inside the payload", async (context) => {
    const resources = fresh();
    writePackage(resources, "x64");
    const elsewhere = fresh();
    plainFs.writeFileSync(join(elsewhere, "index.js"), "elsewhere");
    const koffi = join(resources, "app.asar.unpacked", "node_modules", "koffi");
    plainFs.rmSync(koffi, { recursive: true });
    try { symlinkSync(elsewhere, koffi, "junction"); } catch { context.skip(); }
    await expect(measureMxcReleasePayload(resources, "x64")).rejects.toThrow("link");
  });

  it("compares payloads by exact path set and digest", () => {
    const a = { "app.asar": "1".repeat(64) };
    expect(sameMxcReleasePayload(a, { "app.asar": "1".repeat(64) })).toBe(true);
    expect(sameMxcReleasePayload(a, { "app.asar": "2".repeat(64) })).toBe(false);
    expect(sameMxcReleasePayload(a, { ...a, "other": "1".repeat(64) })).toBe(false);
    expect(sameMxcReleasePayload({ ...a, "other": "1".repeat(64) }, a)).toBe(false);
  });
});
