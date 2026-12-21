import { execFileSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { afterAll, describe, expect, it } from "vitest";

const ROOT = resolve(import.meta.dirname, "../..");
const out = mkdtempSync(join(tmpdir(), "ave-native-branch-styles-"));
// Tailwind scans this file for class names; the joined property keeps its bare name out of the shipped CSS.
const UNPREFIXED = ["backdrop", "filter"].join("-");

afterAll(() => rmSync(out, { recursive: true, force: true }));

describe("native page branch styles", () => {
  // Live native pages sit below the UI document, so a backdrop blur left on any ancestor blurs the page itself. The clearing
  // rule must survive the shipped build (`build:styles`), whose minifier merges a vendor-prefixed duplicate into one form.
  it("clear the unprefixed backdrop blur in the minified build", () => {
    const css = join(out, "styles.css");
    execFileSync(process.execPath, [join(ROOT, "node_modules/@tailwindcss/cli/dist/index.mjs"), "--input", join(ROOT, "src/styles.css"),
      "--output", css, "--minify"], { cwd: ROOT, stdio: "pipe" });
    const branchRules = [...readFileSync(css, "utf8").matchAll(/([^{}]*)\{([^{}]*)\}/gu)]
      .filter(([, selectors]) => selectors?.split(",").some((selector) => selector.replace(/\s/gu, "") === "html[data-ave-native-branch]"));
    expect(branchRules).toHaveLength(1);
    expect(branchRules[0]?.[2]?.split(";").map((declaration) => declaration.trim())).toContain(`${UNPREFIXED}:none`);
  });
});
