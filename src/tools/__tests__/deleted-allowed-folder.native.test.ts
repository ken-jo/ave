// A folder allowed for the conversation can be deleted later. Its grant stays, and isolated commands go on without it.
import { existsSync, mkdirSync, mkdtempSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it } from "vitest";
import { detectNativePosixShellSupport, initializeRequiredPosixShell } from "../../__tests__/support/native-sandbox.js";
import { cleanupTmpDir } from "../../__tests__/support/tmp-dir-teardown.js";
import { resetOsSandbox } from "../../permissions/os-sandbox.js";
import { BashTool } from "../shell-tools.js";

it.runIf(process.platform === "darwin" || process.platform === "linux")(
  "runs an isolated command after an allowed folder was deleted, and writes there again once it is back",
  async (test) => {
    const { platform, support } = await detectNativePosixShellSupport();
    if (support.state !== "available") {
      if (process.env.AVE_REQUIRE_SANDBOX_CASES === "1") {
        throw new Error(`AVE_REQUIRE_SANDBOX_CASES=1 but the ${platform} native shell detector refused the route: ${JSON.stringify(support)}`);
      }
      test.skip("The native confinement route is unavailable");
    }
    const root = realpathSync(mkdtempSync(join(tmpdir(), "ave-deleted-folder-")));
    const [project, allowed] = [join(root, "project"), join(root, "allowed")];
    const run = (command: string) => new BashTool().execute({ command, timeoutSeconds: 30 }, { cwd: project, extraAllowedDirectories: [allowed], metadata: {} });
    try {
      for (const folder of [project, allowed]) mkdirSync(folder);
      await initializeRequiredPosixShell({ allowedDomains: [] });
      const write = `printf x > '${join(allowed, "a.txt")}'`;
      expect(await run(write)).toMatchObject({ isError: false, metadata: { sandboxed: true } });

      rmSync(allowed, { recursive: true });
      expect(await run("printf x > here.txt")).toMatchObject({ isError: false, metadata: { sandboxed: true } });
      expect(existsSync(join(project, "here.txt"))).toBe(true);

      mkdirSync(allowed);
      expect(await run(write)).toMatchObject({ isError: false, metadata: { sandboxed: true } });
      expect(existsSync(join(allowed, "a.txt"))).toBe(true);
    } finally {
      try { await resetOsSandbox(); } finally { await cleanupTmpDir(root); }
    }
  },
);
