import { existsSync, lstatSync, mkdirSync, mkdtempSync, realpathSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";

import { cleanupTmpDir } from "../../__tests__/support/tmp-dir-teardown.js";
import { materializeHomeDenyTargets } from "../mxc-shell-launch.js";

describe.runIf(process.platform === "win32")("container HOME deny targets", () => {
  const roots: string[] = [];
  afterEach(async () => { for (const root of roots.splice(0)) await cleanupTmpDir(root); });
  const fixture = () => {
    const base = realpathSync(mkdtempSync(join(tmpdir(), "ave-home-deny-")));
    roots.push(base);
    const home = join(base, "home");
    mkdirSync(home);
    return { base, home };
  };

  it("creates each missing target inside the HOME as an empty directory, missing parents included", () => {
    const { base, home } = fixture();
    const outside = join(base, "project", ".vscode");
    const created = materializeHomeDenyTargets(home, [
      join(home, ".vscode"), join(home, ".config", "git"), join(home.toUpperCase(), ".agents"), outside, join(home, "*.npmrc"), home,
    ]);
    expect(created).toEqual([join(home, ".vscode"), join(home, ".config"), join(home, ".config", "git"), join(home, ".agents")]);
    for (const path of created) expect(lstatSync(path).isDirectory()).toBe(true);
    expect(existsSync(join(base, "project"))).toBe(false);
    expect(materializeHomeDenyTargets(home, [join(home, ".vscode")])).toEqual([]);
  });

  it("keeps an existing file target and refuses a link or a file on the way", () => {
    const { base, home } = fixture();
    writeFileSync(join(home, ".bashrc"), "");
    expect(materializeHomeDenyTargets(home, [join(home, ".bashrc")])).toEqual([]);
    expect(() => materializeHomeDenyTargets(home, [join(home, ".bashrc", "x")])).toThrow("not a plain directory");
    mkdirSync(join(base, "elsewhere"));
    symlinkSync(join(base, "elsewhere"), join(home, ".config"), "junction");
    expect(() => materializeHomeDenyTargets(home, [join(home, ".config", "git")])).toThrow("not a plain directory");
    expect(existsSync(join(base, "elsewhere", "git"))).toBe(false);
  });
});
