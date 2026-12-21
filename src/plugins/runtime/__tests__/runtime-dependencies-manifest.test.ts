/** Runtime dependencies: the host schema and the load-time reader both hold the declaration to the install contract. */
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { buildManifestValidator, parsePluginJson } from "../manifest-validation.js";
import { pluginManifestWriter } from "../../__tests__/test-helpers.js";

const ffmpeg = {
  id: "ffmpeg",
  license: "LGPL-2.1-or-later",
  sourceUrl: "https://github.com/owner/ffmpeg-builds",
  artifacts: {
    "linux-x64": {
      url: "https://github.com/owner/ffmpeg-builds/releases/download/v1/ffmpeg-linux64.tar.xz",
      sha256: "3".repeat(64),
      size: 64310788,
      archive: "tar.xz",
      stripComponents: 1,
      executables: { ffmpeg: "bin/ffmpeg", ffprobe: "bin/ffprobe" },
    },
  },
};

describe("manifest runtimeDependencies", () => {
  let workDir: string;
  const writeManifest = pluginManifestWriter({ id: "runtime-deps-test", name: "Runtime Deps Test" }, () => workDir);

  beforeEach(async () => {
    workDir = await mkdtemp(join(tmpdir(), "runtime-deps-"));
  });

  afterEach(async () => {
    await rm(workDir, { recursive: true, force: true });
  });

  it("loads a valid declaration with the first supporting minAppVersion", async () => {
    const parsed = await parsePluginJson(await writeManifest({ runtimeDependencies: [ffmpeg], requires: { minAppVersion: "0.17.0" } }), await buildManifestValidator());
    expect(parsed.runtimeDependencies?.[0]?.artifacts["linux-x64"]?.executables).toEqual({ ffmpeg: "bin/ffmpeg", ffprobe: "bin/ffprobe" });
  });

  it("refuses a declaration without the supporting minAppVersion", async () => {
    await expect(parsePluginJson(await writeManifest({ runtimeDependencies: [ffmpeg], requires: { minAppVersion: "0.16.0" } }), await buildManifestValidator()))
      .rejects.toThrow(/runtimeDependencies needs requires.minAppVersion "0.17.0"/);
  });

  it.each([
    ["an http url", { ...ffmpeg, artifacts: { "linux-x64": { ...ffmpeg.artifacts["linux-x64"], url: "http://example.com/ffmpeg.tar.xz" } } }],
    ["a missing sha256", { ...ffmpeg, artifacts: { "linux-x64": { ...ffmpeg.artifacts["linux-x64"], sha256: undefined } } }],
    ["an unknown platform key", { ...ffmpeg, artifacts: { "linux-mips": ffmpeg.artifacts["linux-x64"] } }],
    ["a terminal newline in the digest", { ...ffmpeg, artifacts: { "linux-x64": { ...ffmpeg.artifacts["linux-x64"], sha256: `${"3".repeat(64)}\n` } } }],
  ])("refuses %s at the schema", async (_label, declaration) => {
    await expect(parsePluginJson(await writeManifest({ runtimeDependencies: [declaration], requires: { minAppVersion: "0.17.0" } }), await buildManifestValidator()))
      .rejects.toThrow();
  });

  it("refuses a traversing executable path the schema alone admits", async () => {
    const declaration = { ...ffmpeg, artifacts: { "linux-x64": { ...ffmpeg.artifacts["linux-x64"], executables: { ffmpeg: "../../bin/sh" } } } };
    await expect(parsePluginJson(await writeManifest({ runtimeDependencies: [declaration], requires: { minAppVersion: "0.17.0" } }), await buildManifestValidator()))
      .rejects.toThrow(/not a portable relative file path/);
  });
});
