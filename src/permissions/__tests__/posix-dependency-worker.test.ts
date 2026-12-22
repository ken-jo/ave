import { createHash } from "node:crypto";
import { mkdtempSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { beforeAll, describe, expect, it, vi } from "vitest";
import { initializeAveHomeFixture, protectAveHomeFixture } from "../../__tests__/support/ave-home-privacy.js";
import { nativeExecutableBytes } from "../../__tests__/support/native-executable.js";
import { treeDigest } from "../../marketplace/resolve/tree-digest.js";
import { currentDependencyPlatform, selectDependencyArtifact } from "../../plugins/dependencies/declaration.js";
import { pluginDependencyStore } from "../../plugins/dependencies/host.js";
import { classifyHostApiError } from "../../plugins/isolation/host-api-dispatcher.js";
import * as holders from "../../sandbox/wrap-bundled-command.js";
import { aveHome } from "../../shared/ave-home.js";
import * as files from "../../shared/ave-home-authority.js";
import { bindAveHomeFilesSync } from "../../shared/ave-home-authority.js";
import type { MxcConfinedChildSpawn } from "../confined-child.js";
import { startLinuxContainerHolder } from "../holder-admission-linux.js";
import { MxcProcessCleanupError } from "../mxc-extension-errors.js";
import { registerMxcPluginChildHolder } from "../mxc-holder-lifetime.js";
import * as launch from "../mxc-linux-holder-launch.js";
import * as placeholders from "../mxc-linux-placeholders.js";
import { posixPolicyLookups } from "../mxc-posix.js";
import { buildPolicyModel } from "../policy-model.js";
import { resolveDependencyCommand } from "../sealed-dependency-worker.js";
import { __resetActiveWrappedWorkersForTest, spawnWorker, withWorkerCommand } from "../worker-spawn.js";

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

  it("streams the entire image exactly once per successful launch and only at the gate", async () => {
    const { manifest, image, bytes } = await install("counted");
    const streams = vi.spyOn(files, "streamReadOnlyFile");
    const opens = vi.spyOn(files, "openReadOnlyFile");
    try {
      for (let attempt = 0; attempt < 2; attempt++) {
        const binding = await resolveDependencyCommand("counted", manifest, command);
        if (!("verifyBeforeLaunch" in binding)) throw new Error("Missing native verification");
        const reviewed = streams.mock.calls.length;
        const opened = opens.mock.calls.length;
        await binding.verifyBeforeLaunch();
        expect(streams.mock.calls).toEqual([[image]]);
        expect(streams.mock.results[0]?.value.bytesRead).toBe(bytes.length);
        expect([reviewed, opened]).toEqual([0, 0]);
        streams.mockClear();
        opens.mockClear();
      }
    } finally {
      streams.mockRestore();
      opens.mockRestore();
    }
  });

  it.each(["translation", "recheck", "ordinary"])("classifies a missing Linux holder image (%s)", async phase => {
    const pluginId = `digest-${phase}`;
    const { manifest, image, root } = await install(pluginId);
    const binding = await resolveDependencyCommand(pluginId, manifest, command);
    if (!("measureIdentity" in binding)) throw new Error("Missing native identity");
    const identity = binding.measureIdentity();
    const folder = realpathSync.native(mkdtempSync(join(tmpdir(), "holder-digest-")));
    const release = vi.fn(async () => {});
    const hold = vi.spyOn(placeholders, "holdMxcLinuxPlaceholders").mockResolvedValue({
      grants: { readwrite: [], readonly: [folder, root], denied: [], chainFolders: [], ungrantedDenies: [] },
      validate() {}, recordHolder() {}, async recordLauncher() {}, async releaseForeignClaims() {}, release,
    });
    const translate = vi.spyOn(launch, "translateLinuxHolderRequest").mockImplementation(async () => {
      if (phase !== "recheck") bindAveHomeFilesSync(image).unlink(image);
      return { options: [], command: [image], seccomp: Buffer.alloc(0) };
    });
    const start = vi.spyOn(launch, "startLinuxHolder").mockImplementation(async (_call, options) => {
      await options.verifyBeforeLaunch?.();
      bindAveHomeFilesSync(image).unlink(image);
      options.currentDigest();
      throw new Error("Missing image admitted");
    });
    try {
      const admission = startLinuxContainerHolder({
        label: pluginId, staging: { folder }, argv: [image], cwd: folder, env: {}, proxySocket: "offline",
        route: { programs: { launcher: "/launcher", helper: process.execPath, env: {}, validate() {} },
          helperSha256: "0", captureFolder: folder, bwrap: { path: "/usr/bin/bwrap", identity: "1" } },
        rows: { model: buildPolicyModel({ floors: [], userGrants: [], extensionManifests: [], launchGrants: [] }),
          lookups: posixPolicyLookups(aveHome(), false), gitControlSnapshot: undefined, writeRoots: [] },
        ...(phase === "ordinary" ? {} : { sealed: { worker: binding, identity } }),
        commandId: pluginId, assertGrants() {}, recheck() {}, signal: new AbortController().signal,
      });
      await expect(admission.catch(classifyHostApiError)).resolves.toMatchObject(phase === "ordinary"
        ? { code: "host-internal", name: "MxcProcessContractError" } : { code: "dependency-seal-mismatch" });
      expect(translate).toHaveBeenCalledOnce();
      expect(start).toHaveBeenCalledTimes(phase === "recheck" ? 1 : 0);
      if (phase === "recheck") expect(start.mock.calls[0]?.[1].verifyBeforeLaunch).toBe(binding.verifyBeforeLaunch);
      expect(release).toHaveBeenCalledOnce();
    } finally {
      start.mockRestore();
      translate.mockRestore();
      hold.mockRestore();
      rmSync(folder, { recursive: true, force: true });
    }
  });

  it.each(["admission", "gate"])("keeps the %s seal refusal and worker reservation when cleanup fails", async phase => {
    const pluginId = `quarantined-${phase}`;
    const { manifest, image } = await install(pluginId);
    const parent = { confinement: process.platform === "linux" ? "linux-container" : "macos-seatbelt" } as MxcConfinedChildSpawn;
    const unregister = registerMxcPluginChildHolder(pluginId, parent, () => true);
    const selected = vi.spyOn(holders, "isMxcExtensionBackendSelected").mockReturnValue(true);
    const start = vi.spyOn(holders, "spawnMxcBundledHolder").mockImplementation(async input => {
      if (!input.posixDependency) throw new Error("Missing dependency");
      bindAveHomeFilesSync(image).unlink(image);
      try {
        if (phase === "admission") input.posixDependency.measureIdentity();
        else await input.posixDependency.verifyBeforeLaunch();
      } catch (error) {
        const refusal = phase === "admission" ? error
          : new MxcProcessCleanupError("Gate cleanup failed", { cause: new AggregateError([error, new Error("stop")]) });
        throw new MxcProcessCleanupError("Lifetime cleanup failed", { cause: new AggregateError([refusal, new Error("release")]) });
      }
      throw new Error("Missing image admitted");
    });
    try {
      await withWorkerCommand(pluginId, manifest, request, async resolved => {
        const launch = () => spawnWorker({ ...resolved, pluginId });
        await expect(launch()).rejects.toMatchObject({ code: "dependency-seal-mismatch" });
        await expect(launch()).rejects.toMatchObject({ code: "worker-already-running" });
        expect(start).toHaveBeenCalledOnce();
      });
    } finally {
      start.mockRestore();
      selected.mockRestore();
      unregister();
      __resetActiveWrappedWorkersForTest();
    }
  });

  it("refuses a seal mirror that disagrees with the receipt before review", async () => {
    const { manifest, root, record } = await install("mirror");
    const mirror = join(root, ".ave-seal.json");
    const writer = bindAveHomeFilesSync(mirror);
    writer.chmod(mirror, 0o600);
    writer.write(mirror, JSON.stringify({ ...record, executables: { start: "other" } }));
    writer.chmod(mirror, 0o444);
    const review = vi.fn();
    await expect(withWorkerCommand("mirror", manifest, request, review)).rejects.toMatchObject({ code: "dependency-seal-mismatch" });
    expect(review).not.toHaveBeenCalled();
  });

  it("binds only the installed image and hashes all its bytes after review", async () => {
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
    await expect(binding.verifyBeforeLaunch()).rejects.toMatchObject({ code: "dependency-seal-mismatch", message: "The installed worker dependency does not match its seal." });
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
    expect(review).not.toHaveBeenCalled();
    const binding = await resolveDependencyCommand("scripts", manifest, command);
    if (!("verifyBeforeLaunch" in binding)) throw new Error("Missing native verification");
    await expect(binding.verifyBeforeLaunch()).rejects.toMatchObject({ code: "dependency-seal-mismatch" });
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
