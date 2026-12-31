import { build } from "esbuild";
import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { MAIN_BUNDLE_EXTERNALS } from "../../scripts/lib/main-bundle-externals.mjs";
import { MAIN_BUNDLE_ROOT_FILES } from "../../scripts/lib/main-bundle-budget.mjs";
import { MAIN_ENTRY_POINTS } from "../../scripts/lib/main-entry-points.mjs";

const ENTRY = "src/app-entry.ts";

describe("desktop executable entry", () => {
  it("is the packaged main and a root entry of the main build", () => {
    const pkg = JSON.parse(readFileSync("package.json", "utf8")) as { main: string };
    expect(pkg.main).toBe("dist/src/main/app-entry.js");
    expect(MAIN_ENTRY_POINTS["app-entry"]).toBe(ENTRY);
    expect(MAIN_BUNDLE_ROOT_FILES).toContain("app-entry.js");
  });

  it("loads the desktop app and the command line only behind its argv decision", async () => {
    const result = await build({
      absWorkingDir: process.cwd(),
      entryPoints: { "app-entry": ENTRY },
      outdir: ".cache/app-entry-probe", write: false, metafile: true,
      bundle: true, splitting: true, format: "esm", platform: "node", target: "node22",
      preserveSymlinks: true, external: [...MAIN_BUNDLE_EXTERNALS], logLevel: "silent",
      chunkNames: "chunks/[name]-[hash]",
    });
    const inputs = result.metafile.inputs;
    const eager = new Set<string>();
    const pending = [ENTRY];
    const dynamic = new Set<string>();
    for (let current = pending.pop(); current !== undefined; current = pending.pop()) {
      if (eager.has(current)) continue;
      eager.add(current);
      for (const imported of inputs[current]?.imports ?? []) {
        if (imported.kind === "dynamic-import") dynamic.add(imported.path);
        else if (imported.external) expect(imported.path).not.toMatch(/^electron/);
        else pending.push(imported.path);
      }
    }
    expect([...eager].sort()).toEqual([
      "src/app-entry.ts",
      "src/contract/app-command-domains.ts",
      "src/main/bare-program-lookup.ts",
      "src/main/cli-entry.ts",
      "src/main/exec-mode-request.ts",
      "src/main/own-chunk-lookup.ts",
      "src/main/pre-boot-timing.ts",
    ]);
    expect(dynamic).toEqual(new Set(["src/main.ts", "src/cli/run-cli-entry.ts"]));
  }, 120_000);
});
