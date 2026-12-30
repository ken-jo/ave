import { describe, expect, it } from "vitest";
import { dirname, join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { resolveRuntimePathsFromModuleUrl } from "../main-paths.js";

describe("resolveRuntimePathsFromModuleUrl", () => {
  it.each(["main.js", "headless.js"])("anchors a server build with %s and no desktop preload", entry => {
    const distSrcDir = resolve("native-runtime-fixture", "dist", "src");
    const markers = new Set([join(distSrcDir, "main", entry), join(distSrcDir, "main/headless-manifest.json")]);
    const paths = resolveRuntimePathsFromModuleUrl(pathToFileURL(join(distSrcDir, "main/chunks/core.js")).href, (candidate) => markers.has(candidate));
    expect(paths.projectRoot).toBe(resolve("native-runtime-fixture"));
    expect(paths.mainDir).toBe(join(distSrcDir, "main"));
  });

  it.each(["headless.js", "headless-manifest.json"])("does not anchor on %s alone", entry => {
    const main = resolve("native-runtime-fixture", "dist", "src", "main");
    const chunk = join(main, "chunks", "core.js");
    const paths = resolveRuntimePathsFromModuleUrl(pathToFileURL(chunk).href, candidate => candidate === join(main, entry));
    expect(paths.mainDir).toBe(dirname(chunk));
  });
  it("anchors a code-split main chunk at the emitted dist/src asset directory", () => {
    const distSrcDir = resolve("runtime-paths-fixture", "dist", "src");
    const emittedMarkers = new Set([
      join(distSrcDir, "main", "main.js"),
      join(distSrcDir, "preload.cjs"),
    ]);
    const chunkUrl = pathToFileURL(join(distSrcDir, "main", "chunks", "boot-test.js")).href;

    const paths = resolveRuntimePathsFromModuleUrl(chunkUrl, (candidate) => emittedMarkers.has(candidate));

    expect(paths).toMatchObject({
      distSrcDir,
      mainDir: join(distSrcDir, "main"),
      distRoot: dirname(distSrcDir),
      projectRoot: dirname(dirname(distSrcDir)),
    });
    expect(join(paths.distSrcDir, "preload.cjs")).toBe(join(distSrcDir, "preload.cjs"));
    expect(join(paths.distSrcDir, "mcp-app-preload.cjs")).toBe(join(distSrcDir, "mcp-app-preload.cjs"));
  });

  it("retains source-module roots when no emitted asset directory is present", () => {
    const sourceModule = resolve("runtime-paths-fixture", "src", "main", "policy.ts");
    const paths = resolveRuntimePathsFromModuleUrl(pathToFileURL(sourceModule).href, () => false);

    expect(paths.mainDir).toBe(dirname(sourceModule));
    expect(paths.distSrcDir).toBe(dirname(dirname(sourceModule)));
    expect(paths.projectRoot).toBe(resolve(sourceModule, "..", "..", ".."));
  });
});
