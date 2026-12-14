import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";

// Every native extension container must be authorized by row-2 admission (`spawnMxcConfinedChild`), which runs the start
// guard, the single-use receipt, the co-holder nesting registry, the executable re-measure and HOME/temp placement in the
// primitive's `beforeSpawn`. A module that called the primitive directly would bypass all of it, so the caller set is
// pinned here: a later change (or merge) that adds another caller fails this test instead of silently spawning.
const SANCTIONED: Readonly<Record<string, readonly string[]>> = {
  spawnMxcExtensionProcess: ["src/permissions/confined-child.ts", "src/permissions/mxc-extension-process.ts"],
  spawnMxcExtensionProcessForDiagnostics: ["tools/mxc-probes/packaged-main.ts", "tools/mxc-probes/packaged-holder-boundary-main.ts", "src/permissions/mxc-extension-process.ts"],
  _spawnMxcExtensionProcessForTest: ["src/permissions/mxc-extension-process.ts"],
};

function productionSources(): string[] {
  const tracked = execFileSync("git", ["ls-files", "-z", "src", "tools", "scripts"], { encoding: "utf8" }).split("\0");
  return tracked.filter((file) => /\.(?:[cm]?[jt]sx?)$/u.test(file)
    && !/(?:^|\/)__tests__\//u.test(file) && !/\.test\.[cm]?[jt]sx?$/u.test(file) && !/(?:^|\/)__probes__\//u.test(file));
}

describe("native extension spawn callers", () => {
  const sources = productionSources().map((file) => ({ file, text: readFileSync(file, "utf8") }));

  it("scans the real tracked tree", () => {
    expect(sources.some(({ file }) => file === "src/permissions/confined-child.ts")).toBe(true);
    expect(sources.some(({ file }) => file === "tools/mxc-probes/packaged-main.ts")).toBe(true);
  });

  it.each(Object.entries(SANCTIONED))("only sanctioned modules reference %s", (name, allowed) => {
    const pattern = new RegExp(`\\b${name}\\b`, "u");
    const callers = sources.filter(({ text }) => pattern.test(text)).map(({ file }) => file).sort();
    expect(callers).toEqual([...allowed].sort());
  });

  it("the sanctioned production caller passes its admission at the spawn boundary", () => {
    const text = readFileSync("src/permissions/confined-child.ts", "utf8");
    const call = text.split("await spawnMxcExtensionProcess(request, {")[1];
    const boundary = call?.split("beforeSpawn: () => {")[1]?.split("watchRelease:")[0];
    expect(boundary).toMatch(/consumeMxcExtensionAdmission\(admission, currentIdentity\(\), \(\) => \{\s*assertPreparation\("create"\);\s*assertNesting\(\);/u);
    const spend = readFileSync("src/permissions/mxc-extension-admission.ts", "utf8")
      .split("export function consumeMxcExtensionAdmission")[1]?.split("\n/**")[0];
    expect(spend).toMatch(/commitWindowsExtensionStart\(\(\) => \{\s*assertPrepared\?\.\(\);[\s\S]*record\.spent = true/u);
    // The macOS arm asserts nesting at its launch gate through the shared recheck.
    const recheckAt = text.indexOf("const recheck = (when: string): void => {");
    expect(recheckAt).toBeGreaterThan(-1);
    const recheck = text.slice(recheckAt);
    expect(recheck.slice(0, recheck.indexOf("\n    };"))).toContain("assertNesting();");
    expect(text.slice(text.indexOf("starting = startSeatbeltHolder(launch, {"))).toContain('recheck("before native creation");');
  });
});
