import { execFileSync } from "node:child_process";
import { relative, resolve } from "node:path";
import { describe, expect, it } from "vitest";
import { readRepoFile } from "./test-helpers.js";

/** Where the window's build writes its maps, read from the real configuration in its own process. */
function mapFiles(env: Record<string, string>): string[] {
  const script = `const { SourceMapDevToolPlugin } = require("webpack");
    const window = require("./webpack.config.cjs").find((entry) => entry.name === "renderer");
    const maps = window.plugins.filter((plugin) => plugin instanceof SourceMapDevToolPlugin);
    process.stdout.write(JSON.stringify(maps.map((plugin) => require("path").resolve(window.output.path, plugin.sourceMapFilename))));`;
  return JSON.parse(execFileSync(process.execPath, ["-e", script], { encoding: "utf8", env: { ...process.env, AVE_SOURCE_MAPS: "", ...env } })) as string[];
}

describe("source maps of a release", () => {
  it("are written outside the packaged files, and only when asked for", () => {
    expect(mapFiles({})).toEqual([]);
    expect(mapFiles({ AVE_SOURCE_MAPS: "1" }).map((file) => relative(resolve("."), file).replaceAll("\\", "/"))).toEqual(["build-evidence/source-maps/[file].map"]);
  });

  it("are kept as a build artifact that no publishing step downloads and whose failure stops no release", () => {
    const workflow = readRepoFile(".github/workflows/build-installers.yml");
    expect(workflow).toContain('AVE_SOURCE_MAPS: "1"');
    expect(workflow.match(/source-maps$/gmu)).toHaveLength(2);
    expect(workflow).toMatch(/continue-on-error: true\n +timeout-minutes: 5\n +uses: actions\/upload-artifact@\S+ # \S+\n +with:\n +name: ave-\S+ matrix\.target \S+-source-maps\n +path: build-evidence\/source-maps\n +if-no-files-found: error\n +retention-days: 90\n/u);
  });
});
