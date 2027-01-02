import { createRequire } from "node:module";
import { basename, join, resolve, sep } from "node:path";
import type { FileMatcher } from "app-builder-lib/out/fileMatcher.js";
import { describe, expect, it } from "vitest";
import { windowsPathKindPath, windowsPathKindTarget } from "../../scripts/lib/windows-path-kind-build.mjs";

const require = createRequire(import.meta.url);
const { getConfig } = require("app-builder-lib/out/util/config/config.js");
const { getFileMatchers, getMainFileMatchers, getNodeModuleFileMatcher } = require("app-builder-lib/out/fileMatcher.js");
const { AppFileWalker } = require("app-builder-lib/out/util/AppFileWalker.js");
const root = resolve(import.meta.dirname, "../..");
const outputDirectory = join(root, "release");
const destination = join(outputDirectory, "win-unpacked");
const expand = (arch: string) => (value: string) => value.replace(/\$\{arch\}/g, arch);

describe("Windows package file selection", () => {
  it.each(["x64", "arm64"])("keeps the development core out of app files and extra payloads on %s", async arch => {
    const config = await getConfig(root);
    const macroExpander = expand(arch);
    const packager = { projectDir: root, buildResourcesDir: "build", config, debugLogger: { isEnabled: false } };
    const matchers: FileMatcher[] = getMainFileMatchers(
      root,
      destination,
      macroExpander,
      config.win,
      { info: packager },
      outputDirectory,
      false,
    );
    const extras = ["extraFiles", "extraResources"].flatMap<FileMatcher>(field => {
      const to = field === "extraResources" ? join(destination, "resources") : destination;
      return getFileMatchers(config, field, to, {
        defaultSrc: root, globalOutDir: outputDirectory, macroExpander, customBuildOptions: config.win,
      }) ?? [];
    });
    const file = { isDirectory: () => false };
    const selects = (matcher: FileMatcher) => {
      expect(basename(matcher.from).toLowerCase()).not.toBe("ave-core.exe");
      expect(basename(matcher.to).toLowerCase()).not.toBe("ave-core.exe");
      const walker = new AppFileWalker(matcher, packager);
      // A matcher only walks its own source. An explicit file source is copied directly.
      return (path: string) => path === matcher.from || (path.startsWith(matcher.from + sep) && walker.filter(path, file));
    };

    const candidates = [
      "dist/src/main/main.js", "package.json", "src/main.ts", "THIRD-PARTY-NOTICES.md", windowsPathKindPath(arch),
      `build-evidence/windows-core/${arch}/${windowsPathKindTarget(arch)}/release/ave-core.exe`,
      "native/ave-core/target/release/ave-core.exe",
      "resources/ave-core.exe",
      `resources/windows-path-kind/${arch}/ave-core.exe`,
      `resources/windows-job/${arch}/ave-core.exe`,
      `resources/windows-core/${arch}/ave-core.exe`,
    ];
    const selected = (inputs: FileMatcher[]) => {
      const filters = inputs.map(selects);
      return candidates.filter(path => filters.some(select => select(join(root, path))));
    };
    expect(selected(matchers)).toStrictEqual(["dist/src/main/main.js", "package.json"]);
    expect(selected(extras)).toStrictEqual(["THIRD-PARTY-NOTICES.md", windowsPathKindPath(arch)]);
  });

  it("keeps only the target memory runtime in dependencies", async () => {
    const config = await getConfig(root);
    const packager = { config, debugLogger: { isEnabled: false } };
    const filter = getNodeModuleFileMatcher(root, destination, expand("x64"), config.win, packager).createFilter();
    const directory = { isDirectory: () => true };
    const runtime = join(root, "node_modules", "onnxruntime-node", "bin", "napi-v6");

    expect(filter(join(runtime, "win32", "x64"), directory)).toBe(true);
    expect(filter(join(runtime, "win32", "arm64"), directory)).toBe(false);
    expect(filter(join(runtime, "darwin", "x64"), directory)).toBe(false);
    expect(filter(join(runtime, "linux", "x64"), directory)).toBe(false);
  });
});
