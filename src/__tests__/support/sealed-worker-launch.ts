import AdmZip from "adm-zip";
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { readFileSync, statSync } from "node:fs";
import { join } from "node:path";
import { expect, vi } from "vitest";
import { spawnMxcConfinedChild } from "../../permissions/confined-child.js";
import { registerMxcPluginChildHolder } from "../../permissions/mxc-holder-lifetime.js";
import { spawnWorker, withWorkerCommand } from "../../permissions/worker-spawn.js";
import { currentDependencyPlatform, selectDependencyArtifact } from "../../plugins/dependencies/declaration.js";
import { pluginDependencyStore } from "../../plugins/dependencies/host.js";
import { prepareMxcHolderStart } from "../../sandbox/wrap-bundled-command.js";
import { aveHome } from "../../shared/ave-home.js";
import * as files from "../../shared/ave-home-authority.js";
import { bindAveHomeFilesSync } from "../../shared/ave-home-authority.js";
import { initializeAveHomeFixture } from "./ave-home-privacy.js";

/** Exercise the same logical worker command under each platform's native holder fixture. */
export async function checkSealedWorkerLaunch(directory: string): Promise<void> {
  await initializeAveHomeFixture(aveHome());
  const pluginId = "native-tools";
  const platform = currentDependencyPlatform();
  if (!platform) throw new Error("Missing native platform");
  const archive = new AdmZip();
  const probe = join(directory, "sealed-probe");
  execFileSync("/usr/bin/cc", ["-Os", "-x", "c", "-", "-o", probe], {
    input: `#include <stdio.h>
#include <stdlib.h>
#include <string.h>
int main(int argc, char **argv) {
  if (argc != 5 || strcmp(argv[0], argv[1]) || getenv("LD_PRELOAD") || getenv("DYLD_INSERT_LIBRARIES")) return 2;
  FILE *message = fopen(argv[2], "r");
  if (!message || fopen(argv[3], "r") || fopen(argv[4], "wx")) return 3;
  int ch;
  while ((ch = fgetc(message)) != EOF) putchar(ch);
  return fclose(message);
}`,
  });
  const bytes = readFileSync(probe);
  archive.addFile("bin/read", bytes);
  archive.addFile("share/message", Buffer.from("sealed content\n"));
  const zip = archive.toBuffer();
  const artifact = {
    archive: "zip" as const, url: "https://example.org/tools.zip", size: zip.length,
    sha256: createHash("sha256").update(zip).digest("hex"), executables: { read: "bin/read" },
  };
  const declaration = { id: "tools", license: "MIT", sourceUrl: artifact.url, artifacts: { [platform]: artifact } };
  const manifest = { runtimeDependencies: [declaration], requires: { minAppVersion: "0.17.0" } };
  const selection = selectDependencyArtifact(declaration, platform);
  if (selection.kind !== "artifact") throw new Error("Missing native artifact");
  const store = pluginDependencyStore();
  const record = await store.seal(pluginId, selection.selected, async () => zip);
  await store.commit(pluginId, [record]);
  const root = store.rootOf(pluginId, "tools", record.sealKey);
  const image = join(root, "bin/read");
  const message = join(root, "share/message");
  const receipt = join(store.dependencyRoot, pluginId, "receipt.json");
  expect(statSync(receipt).isFile()).toBe(true);
  const label = `plugin-child:${pluginId}`;
  const baseEnv = { PATH: "/usr/bin:/bin" };
  const staging = prepareMxcHolderStart({ label, executable: "/bin/cat", baseEnv, allowWrite: [] });
  try {
    const parent = await spawnMxcConfinedChild({
      label, command: "/bin/cat", args: [], baseEnv, cwd: staging.home, home: staging.home, temp: staging.temp,
      stagingRoot: staging.root, holder: {}, allowRead: [], allowWrite: [staging.root],
      filesystemOwnership: { readRoots: [], writeRoots: [staging.root], hostStorageRoots: [] },
      egressOwner: { kind: "worker", role: "plugin-child", pluginId },
    });
    const unregister = registerMxcPluginChildHolder(pluginId, parent, () => true);
    try {
      const launch = (beforeSpawn?: () => void) => withWorkerCommand(pluginId, manifest, {
        command: { dependency: "tools", executable: "read" }, control: "output-only-v1", workerId: "probe",
        args: [image, message, receipt, join(root, "new")],
      }, async resolved => {
        beforeSpawn?.();
        const worker = await spawnWorker({ ...resolved, pluginId, control: "output-only-v1" });
        let stdout = "";
        worker.onStdout(chunk => { stdout += chunk; });
        const code = await new Promise<number | null>(done => worker.onExit(exit => done(exit.code)));
        return { code, stdout };
      });
      await expect(spawnWorker({
        pluginId, workerId: "direct", command: image, control: "output-only-v1",
      })).rejects.toThrow(/sealed dependency/);
      const writer = bindAveHomeFilesSync(image);
      for (const replace of [false, true]) {
        await expect(launch(() => {
          writer.unlink(image);
          if (replace) writer.mkdir(image, { mode: 0o755 });
        })).rejects.toMatchObject({ code: "dependency-seal-mismatch" });
        if (replace) writer.remove(image, { recursive: true });
        writer.write(image, bytes, { mode: 0o555 });
      }
      const streams = vi.spyOn(files, "streamReadOnlyFile");
      try {
        expect(await launch()).toEqual({ code: 0, stdout: "sealed content\n" });
        expect(streams.mock.calls.map(([path]) => path).sort()).toEqual([image, message]);
      } finally {
        streams.mockRestore();
      }
      await expect(launch(() => {
        writer.chmod(image, 0o700);
        writer.write(image, Buffer.concat([bytes, Buffer.from("changed")]));
        writer.chmod(image, 0o555);
      })).rejects.toMatchObject({ code: "dependency-seal-mismatch" });
      expect(store.isMismatched(pluginId, "tools", record.sealKey)).toBe(true);
    } finally {
      unregister();
      await parent.release();
    }
  } finally {
    await staging.release();
  }
}
