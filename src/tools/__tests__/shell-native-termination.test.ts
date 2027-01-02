import { mkdtempSync, realpathSync } from "node:fs";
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
    ["plain", "exit 7", "Shell command exited with code 7 without output.", 7, null],
    ["plain", 'kill -TERM "$$"', "Shell command terminated by signal SIGTERM without output.", null, "SIGTERM"],
    ["container", "exit 137", "Shell command exited with code 137 without output.", 137, null],
    ["container", 'kill -TERM "$$"', `(no output)\n${t("sandboxPolicy.containerShellNoExitCode")}`, null, "SIGTERM"],
  ])("reports %s %s from an actual child", async (route, command, expected, code, signal) => {
    const cwd = realpathSync(mkdtempSync(join(tmpdir(), "ave-shell-close-")));
    try {
      const onChildClose = vi.fn();
      const result = route === "plain"
        ? await new BashTool().execute({ command, timeoutSeconds: 5 }, { cwd, extraAllowedDirectories: [], metadata: {} })
        : await spawnWithSandbox(command, cwd, [cwd], 5, prepareSandboxFixture(command, cwd), undefined, undefined,
          undefined, undefined, undefined, undefined, undefined, mockPosixShellChild(onChildClose));
      expect(result).toMatchObject({ output: expected, isError: true });
      expect(result.output).not.toContain("OOM");
      if (route === "container") {
        expect(onChildClose).toHaveBeenCalledExactlyOnceWith(code, signal);
        expect(result.metadata).toMatchObject({ sandboxed: true, returncode: code ?? -1 });
      }
    } finally {
      await cleanupTmpDir(cwd);
    }
  });
});
