// A write deny of the person holds for an isolated command in an ordinary project, as a path and as a pattern.
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it } from "vitest";
import { detectNativePosixShellSupport, initializeRequiredPosixShell } from "../../__tests__/support/native-sandbox.js";
import { cleanupTmpDir } from "../../__tests__/support/tmp-dir-teardown.js";
import { resetOsSandbox } from "../../permissions/os-sandbox.js";
import { BashTool } from "../shell-tools.js";

it.runIf(process.platform === "darwin" || process.platform === "linux").for<[string, (project: string) => string]>([
  ["a file", project => join(project, "sub", "closed.txt")],
  ["a folder", project => join(project, "sub", "deep")],
  // Linux mounts real paths and looks up no pattern for writing.
  ...process.platform === "darwin" ? [
    ["a pattern above the file", project => join(project, "**", "closed.txt")],
    ["a pattern for any place", () => "**/closed.txt"],
  ] satisfies [string, (project: string) => string][] : [],
])("keeps an isolated command from writing what the person closed: %s", async ([, deny], test) => {
  const { platform, support } = await detectNativePosixShellSupport();
  if (support.state !== "available") {
    if (process.env.AVE_REQUIRE_SANDBOX_CASES === "1") throw new Error(`AVE_REQUIRE_SANDBOX_CASES=1 but the ${platform} native shell detector refused the route: ${JSON.stringify(support)}`);
    test.skip("The native confinement route is unavailable");
  }
  const project = realpathSync(mkdtempSync(join(tmpdir(), "ave-write-deny-")));
  const deep = join(project, "sub", "deep"), denied = deny(project);
  const closed = denied.endsWith("closed.txt") ? join(project, "sub", "closed.txt") : join(deep, "closed.txt");
  const run = (command: string) => {
    // From a script, so that only the isolation can refuse.
    writeFileSync(join(project, "try.sh"), `${command}\n`);
    return new BashTool().execute({ command: "sh ./try.sh", timeoutSeconds: 30 }, { cwd: project, extraAllowedDirectories: [], metadata: {} });
  };
  try {
    mkdirSync(deep, { recursive: true });
    for (const file of [closed, join(project, "sub", "open.txt")]) writeFileSync(file, "kept");
    await initializeRequiredPosixShell({ allowedDomains: [], denyWrite: [denied] });
    for (const command of [`printf x > '${closed}'`, `rm '${closed}'`, `mv '${closed}' moved.txt`]) {
      expect(await run(command), command).toMatchObject({ isError: true, metadata: { sandboxed: true } });
      expect(readFileSync(closed, "utf8"), command).toBe("kept");
    }
    expect(await run("printf x > sub/open.txt")).toMatchObject({ isError: false });
    expect(readFileSync(join(project, "sub", "open.txt"), "utf8")).toBe("x");
  } finally {
    try { await resetOsSandbox(); } finally { await cleanupTmpDir(project); }
  }
});
