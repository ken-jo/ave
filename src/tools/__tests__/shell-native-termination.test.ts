import { mkdtempSync, realpathSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it, vi } from "vitest";

import { t } from "../../i18n/index.js";
import { mockPosixShellChild } from "./support/posix-shell-child.js";

vi.mock("../mxc-posix-shell-launch.js", () => ({ prepareMxcPosixShellLaunch: vi.fn() }));

import { cleanupTmpDir } from "../../__tests__/support/tmp-dir-teardown.js";
import { BashTool, spawnWithSandbox } from "../shell-tools.js";
import { prepareSandboxFixture } from "./support/prepared-shell.js";

describe.skipIf(process.platform === "win32")("native shell termination observations", () => {
  it.each([
    ["plain", "exit 7", "Shell command exited with code 7 without output."],
    ["plain", 'kill -TERM "$$"', "Shell command terminated by signal SIGTERM without output."],
    ["container", "exit 137", "Shell command exited with code 137 without output."],
    ["container", 'kill -TERM "$$"', t("sandboxPolicy.containerShellNoExitCode")],
  ])("reports %s %s from an actual child", async (route, source, expected) => {
    const cwd = realpathSync(mkdtempSync(join(tmpdir(), "ave-shell-close-")));
    try {
      writeFileSync(join(cwd, "child.sh"), `${source}\n`);
      const command = route === "container" ? "exec bash ./child.sh" : "bash ./child.sh";
      const result = route === "plain"
        ? await new BashTool().execute({ command, timeoutSeconds: 5 }, { cwd, extraAllowedDirectories: [], metadata: {} })
        : await spawnWithSandbox(command, cwd, [cwd], 5, prepareSandboxFixture(command, cwd),
          undefined, undefined, undefined, undefined, undefined, mockPosixShellChild());
      expect(result).toMatchObject({ output: expected, isError: true });
      expect(result.output).not.toContain("OOM");
      if (route === "container") expect(result.metadata?.sandboxed).toBe(true);
    } finally {
      await cleanupTmpDir(cwd);
    }
  });
});
