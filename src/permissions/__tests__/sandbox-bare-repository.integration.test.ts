import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { initializeRequiredPosixShell, runNativePosixShell, shouldSkipNativeSandboxTests } from "../../__tests__/support/native-sandbox.js";
import { getLocale, setLocale } from "../../i18n/index.js";
import { shellQuote } from "../../lib/shell-resolver.js";
import { isAsrtSandboxActive, resetAsrtSandbox } from "../asrt-sandbox.js";
import { sandboxQuarantineRoot } from "../sandbox-quarantine.js";

describe.skipIf(process.platform !== "linux" || shouldSkipNativeSandboxTests())("native Linux bare-layout cleanup", () => {
  let root: string;
  let previousLocale: ReturnType<typeof getLocale>;
  beforeEach(() => {
    previousLocale = getLocale();
    setLocale("en");
  });
  afterEach(async () => {
    if (isAsrtSandboxActive()) await resetAsrtSandbox();
    vi.unstubAllEnvs();
    setLocale(previousLocale);
    if (root) rmSync(root, { recursive: true, force: true });
  });

  it("does not manufacture missing bind targets and quarantines the layout after exit", async () => {
    root = realpathSync.native(mkdtempSync(join(tmpdir(), "sandbox-bare-native-")));
    const work = join(root, "work");
    mkdirSync(work);
    vi.stubEnv("AVE_HOME", join(root, "host"));
    await initializeRequiredPosixShell({ allowedDomains: [] });
    const protectedTarget = join(sandboxQuarantineRoot(), "command-created");
    const result = await runNativePosixShell({
      cwd: work, writeRoots: [root, work],
      command: `printf ordinary > ordinary && printf 'ref: refs/heads/main\\n' > HEAD && mkdir objects refs hooks && printf config > config && if printf tampered > ${shellQuote(protectedTarget)}; then exit 97; fi`,
      beforeStart: () => {
        for (const name of ["HEAD", "objects", "refs", "config", "hooks"]) expect(existsSync(join(work, name))).toBe(false);
      },
    });
    expect(result.status, result.output).toBe(0);
    expect(existsSync(protectedTarget)).toBe(false);
    expect(result.output).toContain("moved to quarantine (not deleted)");
    expect(result.output).toContain(JSON.stringify(join(work, "HEAD")));
    expect(result.output).toContain(sandboxQuarantineRoot());
    for (const name of ["HEAD", "objects", "refs", "config", "hooks"]) expect(existsSync(join(work, name))).toBe(false);
    expect(readFileSync(join(work, "ordinary"), "utf8")).toBe("ordinary");
    const entries = readdirSync(sandboxQuarantineRoot()).flatMap(slot =>
      readdirSync(join(sandboxQuarantineRoot(), slot)).map(name => join(sandboxQuarantineRoot(), slot, name)));
    expect(entries).toHaveLength(5);
    const head = entries.find(name => name.endsWith("-HEAD"));
    expect(readFileSync(head!, "utf8")).toBe("ref: refs/heads/main\n");
  });
});
