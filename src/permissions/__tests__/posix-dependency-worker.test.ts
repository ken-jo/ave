import { createHash } from "node:crypto";
import { join } from "node:path";
import { beforeAll, describe, expect, it, vi } from "vitest";
import { initializeAveHomeFixture, protectAveHomeFixture } from "../../__tests__/support/ave-home-privacy.js";
import { nativeExecutableBytes } from "../../__tests__/support/native-executable.js";
import { treeDigest } from "../../marketplace/resolve/tree-digest.js";
import { currentDependencyPlatform, selectDependencyArtifact } from "../../plugins/dependencies/declaration.js";
import { pluginDependencyStore } from "../../plugins/dependencies/host.js";
import { aveHome } from "../../shared/ave-home.js";
import { bindAveHomeFilesSync } from "../../shared/ave-home-authority.js";
import { resolveDependencyCommand } from "../sealed-dependency-worker.js";
import { spawnWorker, withWorkerCommand } from "../worker-spawn.js";

describe.runIf(process.platform === "linux" || process.platform === "darwin")("sealed native workers", () => {
  beforeAll(async () => {
    protectAveHomeFixture(aveHome());
    await initializeAveHomeFixture(aveHome());
  });

  const command = { dependency: "tool", executable: "start" };
  const request = { command, workerId: "encode", control: "output-only-v1" as const };
  async function install(plugin: string, bytes: Buffer = nativeExecutableBytes()) {
    const platform = currentDependencyPlatform();
    if (!platform) throw new Error("Missing test platform");
    const artifact = {
      archive: "file" as const, url: "https://example.org/tool", size: bytes.length,
      sha256: createHash("sha256").update(bytes).digest("hex"), executables: { start: "bin/program" },
    };
    const declaration = { id: "tool", license: "MIT", sourceUrl: artifact.url, artifacts: { [platform]: artifact } };
    const manifest = { runtimeDependencies: [declaration], requires: { minAppVersion: "0.17.0" } };
    const selection = selectDependencyArtifact(declaration, platform);
    if (selection.kind !== "artifact") throw new Error("Missing test artifact");
    const store = pluginDependencyStore();
    const record = await store.seal(plugin, selection.selected, async () => bytes);
    await store.commit(plugin, [record]);
    const root = store.rootOf(plugin, "tool", record.sealKey);
    return { manifest, root, image: join(root, "bin/program"), bytes, record };
  }

  it("binds only the installed image and hashes all its bytes again after review", async () => {
    const { manifest, root, image, bytes } = await install("sample");
    const binding = await resolveDependencyCommand("sample", manifest, command);
    expect(binding.pin).toMatchObject({ image, root });
    if (!("verifyBeforeLaunch" in binding)) throw new Error("Missing native verification");
    await binding.verifyBeforeLaunch();
    expect(() => binding.assertBound("other", image)).toThrow();
    expect(() => binding.assertBound("sample", "program")).toThrow();
    expect(() => binding.assertBound("sample", "/usr/bin/true")).toThrow();
    const writer = bindAveHomeFilesSync(image);
    const changed = Buffer.from(bytes);
    changed[changed.length - 1] ^= 1;
    writer.chmod(image, 0o700);
    writer.write(image, changed);
    writer.chmod(image, 0o555);
    await expect(binding.verifyBeforeLaunch()).rejects.toMatchObject({ code: "dependency-seal-mismatch", message: expect.stringMatching(/reinstall|다시 설치/i) });
    await expect(resolveDependencyCommand("sample", manifest, command)).rejects.toMatchObject({ code: "dependency-seal-mismatch" });
  });

  it("checks a standalone image against the manifest even if both local digest records change", async () => {
    const { manifest, root, image, bytes, record } = await install("standalone");
    const changed = Buffer.concat([bytes, Buffer.from("changed")]);
    const revised = { ...record, treeDigest: treeDigest([{ path: "bin/program", executable: true, data: changed }]) };
    const mirror = join(root, ".ave-seal.json");
    const writer = bindAveHomeFilesSync(image);
    writer.chmod(image, 0o700);
    writer.write(image, changed);
    writer.chmod(image, 0o555);
    writer.chmod(mirror, 0o600);
    writer.write(mirror, Buffer.from(JSON.stringify(revised)));
    writer.chmod(mirror, 0o444);
    await pluginDependencyStore().commit("standalone", [revised]);
    await expect(resolveDependencyCommand("standalone", manifest, command)).rejects.toMatchObject({ code: "dependency-seal-mismatch" });
  });

  it("refuses a sealed interpreter script and never resolves a path or a lookup name", async () => {
    const { manifest } = await install("scripts", Buffer.from("#!/bin/sh\nexit 0\n"));
    const review = vi.fn();
    for (const executable of ["bin/program", "/usr/bin/true", "true", "../program"]) {
      await expect(withWorkerCommand("scripts", manifest, { ...request, command: { ...command, executable } }, review))
        .rejects.toMatchObject({ code: "argument-marshalling-rejected" });
    }
    await expect(withWorkerCommand("scripts", manifest, request, review)).rejects.toMatchObject({ code: "dependency-seal-mismatch" });
    expect(review).not.toHaveBeenCalled();
  });

  it("rejects a raw path or lookup name resolving into the store without a binding", async () => {
    const { image, root } = await install("direct");
    vi.stubEnv("PATH", `${join(root, "bin")}:/usr/bin:/bin`);
    try {
      for (const raw of [image, "program"]) {
        await expect(spawnWorker({ ...request, pluginId: "direct", command: raw })).rejects.toThrow(/sealed dependency/);
      }
    } finally {
      vi.unstubAllEnvs();
    }
  });

  it("rejects loader overrides and never starts an unconfined dependency", async () => {
    const { manifest } = await install("isolated");
    for (const key of ["DYLD_INSERT_LIBRARIES", "LD_LIBRARY_PATH", "LD_PRELOAD", "DYLD_OTHER", "PATH"]) {
      const start = vi.fn();
      await expect(withWorkerCommand("isolated", manifest, { ...request, env: { [key]: "/tmp" } }, start))
        .rejects.toMatchObject({ code: "launcher-environment-refused" });
      expect(start).not.toHaveBeenCalled();
    }
    await expect(withWorkerCommand("isolated", manifest, request, resolved =>
      spawnWorker({ ...resolved, pluginId: "isolated" }))).rejects.toThrow(/confined dependency worker/);
  });
});
