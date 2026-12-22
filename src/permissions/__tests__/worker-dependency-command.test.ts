import { createHash } from "node:crypto";
import { join } from "node:path";
import { expect, it, vi } from "vitest";
import { initializeAveHomeFixture, protectAveHomeFixture } from "../../__tests__/support/ave-home-privacy.js";
import { currentDependencyPlatform, selectDependencyArtifact } from "../../plugins/dependencies/declaration.js";
import { pluginDependencyStore } from "../../plugins/dependencies/host.js";
import { aveHome } from "../../shared/ave-home.js";
import { withWorkerCommand } from "../worker-spawn.js";

it.runIf(process.platform === "win32")("reviews the committed executable without reading payload bytes and refuses a missing or foreign seal", async () => {
  protectAveHomeFixture(aveHome());
  await initializeAveHomeFixture(aveHome());
  const platform = currentDependencyPlatform();
  if (!platform) throw new Error("Unsupported dependency platform");
  const bytes = Buffer.from("worker image");
  const artifact = {
    archive: "file" as const, url: "https://example.org/tool", size: bytes.length,
    sha256: createHash("sha256").update(bytes).digest("hex"), executables: { start: "bin/program.exe" },
  };
  const declaration = { id: "tool", license: "MIT", sourceUrl: artifact.url, artifacts: { [platform]: artifact } };
  const manifest = { runtimeDependencies: [declaration], requires: { minAppVersion: "0.17.0" } };
  const selection = selectDependencyArtifact(declaration, platform);
  if (selection.kind !== "artifact") throw new Error("Missing artifact");
  const review = vi.fn(async ({ command }: { command: string }) => command);
  const resolve = (plugin: string) => withWorkerCommand(plugin, manifest, {
    workerId: "encode", control: "output-only-v1", command: { dependency: "tool", executable: "start" },
  }, review);
  const store = pluginDependencyStore();
  await expect(resolve("sample")).rejects.toThrow(/not sealed/);
  const record = await store.seal("sample", selection.selected, async () => bytes);
  await store.commit("sample", [record]);
  await expect(resolve("peer")).rejects.toThrow(/not sealed/);
  const image = join(aveHome(), "runtime", "plugin-deps", "sample", "tool", record.sealKey, "bin", "program.exe");
  const verify = vi.spyOn(store, "resolveExecutable");
  try {
    await expect(resolve("sample")).resolves.toBe(image);
    expect(verify).not.toHaveBeenCalled();
    expect(review).toHaveBeenCalledOnce();
  } finally {
    verify.mockRestore();
  }
});
