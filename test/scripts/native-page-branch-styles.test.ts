import { execFileSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { afterAll, describe, expect, it } from "vitest";

const ROOT = resolve(import.meta.dirname, "../..");
const out = mkdtempSync(join(tmpdir(), "ave-native-branch-styles-"));

afterAll(() => rmSync(out, { recursive: true, force: true }));

describe("native page branch styles", () => {
  // Live native pages sit below the UI document, so a backdrop filter left on any ancestor blurs the page itself. The
  // clearing rule must survive the shipped build (`build:styles`), whose minifier merges a vendor-prefixed duplicate.
  it("clear the unprefixed backdrop-filter in the minified build", () => {
    const css = join(out, "styles.css");
    execFileSync(process.execPath, [join(ROOT, "node_modules/@tailwindcss/cli/dist/index.mjs"), "--input", join(ROOT, "src/styles.css"),
      "--output", css, "--minify"], { cwd: ROOT, stdio: "pipe" });
    const rule = /html\[data-ave-native-branch\],html\[data-ave-native-branch\] \[data-ave-native-branch\]\{([^}]*)\}/u.exec(readFileSync(css, "utf8"));
    expect(rule?.[1]?.split(";")).toEqual(expect.arrayContaining(["backdrop-filter:none", "background-color:#0000"]));
  });
});
