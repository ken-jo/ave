import { build } from "esbuild";
import { describe, expect, it } from "vitest";
import { assertCliBundleBoundary, CLI_ENTRY_POINT } from "../../scripts/lib/cli-bundle-boundary.mjs";
import { MAIN_BUNDLE_EXTERNALS } from "../../scripts/lib/main-bundle-externals.mjs";
import { MAIN_BUNDLE_ROOT_FILES } from "../../scripts/lib/main-bundle-budget.mjs";
import { MAIN_ENTRY_POINTS } from "../../scripts/lib/main-entry-points.mjs";

function graph(extra: { path: string; external?: boolean }) {
  return {
    inputs: {
      [CLI_ENTRY_POINT]: { imports: [{ path: "src/cli/run-cli-entry.ts" }] },
      "src/cli/run-cli-entry.ts": { imports: [{ path: "node:fs", external: true }, extra] },
      [extra.path]: { imports: [] },
    },
    outputs: {},
  };
}

describe("packaged ave command bundle boundary", () => {
  it.each([
    { path: "electron", external: true },
    { path: "src/main.ts" },
    { path: "src/app-entry.ts" },
    { path: "src/ipc/domains/chat.ts" },
    { path: "src/ui/renderer/App.tsx" },
  ])("rejects $path in the command graph", (dependency) => {
    expect(() => assertCliBundleBoundary(graph(dependency))).toThrow(/cli-desktop-dependency/);
  });

  it("accepts a graph of command modules only", () => {
    expect(assertCliBundleBoundary(graph({ path: "src/contract/app-commands.ts" })).inputCount).toBe(3);
  });

  it("is a root entry of the main build", () => {
    expect(MAIN_ENTRY_POINTS["ave-cli"]).toBe(CLI_ENTRY_POINT);
    expect(MAIN_BUNDLE_ROOT_FILES).toContain("ave-cli.js");
  });

  it("bundles the real command graph without the desktop entry, IPC or UI", async () => {
    const result = await build({
      absWorkingDir: process.cwd(),
      entryPoints: { "ave-cli": CLI_ENTRY_POINT },
      outdir: ".cache/cli-bundle-probe", write: false, metafile: true,
      bundle: true, splitting: true, format: "esm", platform: "node", target: "node22",
      preserveSymlinks: true, external: [...MAIN_BUNDLE_EXTERNALS], logLevel: "silent",
      chunkNames: "chunks/[name]-[hash]",
    });
    expect(() => assertCliBundleBoundary(result.metafile)).not.toThrow();
    expect(Object.keys(result.metafile.inputs)).not.toContain("src/main.ts");
  }, 60_000);
});
