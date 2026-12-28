import { describe, expect, it, vi } from "vitest";
import { mkdtempSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { TerminalBlockTracker } from "../terminal-blocks.js";
import { typeLineAtPrompt } from "../pty-manager.js";
import { generatePwshHostHooks } from "../shell-integration.js";
import { isPwshEditorCommand } from "../../../shared/terminal-command-text.js";
import { pwshOwnsConsole } from "../pwsh-command.js";

const nonce = "test-agent-shell-marker";
const ticket = "f".repeat(32);
const prompt = "e".repeat(32);
const marker = (value: string) => `\x1b]133;${value};${nonce}\x07`;
const editor = marker(`P;Cwd=D:\\project;Keys=emacs;Paste=0;NotFound=0;Edit=0;B=${prompt};Pid=234;PS=${ticket}`)
  + `${marker("A")}\x1b]133;B;${prompt}\x07`;

describe("Windows PowerShell private editor", () => {
  it("distinguishes a console repaint after prompt end from an actual keystroke", () => {
    const blocks = new TerminalBlockTracker({ nonce, marksPromptEnd: true, pwsh: true });
    blocks.recordOutput(editor);
    blocks.recordOutput("\r\x1b[2KPS D:\\project> ");
    expect(blocks.userInputGeneration()).toBe(0);
    expect(blocks.promptState()).toBe("ready");
    blocks.recordInput("x");
    expect(blocks.promptState()).toBe("pending-input");
    const posix = new TerminalBlockTracker({ nonce, marksPromptEnd: true });
    posix.recordOutput(editor.replace("Paste=0", "Paste=1") + "user text");
    expect(posix.promptState()).toBe("pending-input");
  });

  it("keeps the ticket out of the view and bounds it to the authenticated prompt", () => {
    const blocks = new TerminalBlockTracker({ nonce, marksPromptEnd: true, pwsh: true });
    expect(blocks.recordOutput(editor)).not.toContain(ticket);
    expect(blocks.currentPwshEditor()).toEqual({ prompt, ticket });
    expect(blocks.promptState()).toBe("ready");
    expect(blocks.supportsEditLineQuery()).toBe(false);
    blocks.recordOutput(marker("C;cmdline_url=Get-Date"));
    expect(blocks.currentPwshEditor()).toBeNull();
  });
  it.each([editor.replace(ticket, ""), editor.replace(ticket, `${ticket};PS=${ticket}`), editor.replace("Keys=emacs", "Keys=vi"),
    editor.replace("Pid=234", "Pid=0"), editor.replace(nonce, "other")])("refuses unproved editor %#", (data) => {
    const blocks = new TerminalBlockTracker({ nonce, marksPromptEnd: true, pwsh: true });
    blocks.recordOutput(data);
    expect(blocks.currentPwshEditor()).toBeNull();
    expect(blocks.promptState()).not.toBe("ready");
  });
  it("does not make a POSIX or ordinary PowerShell editor ready", () => {
    const blocks = new TerminalBlockTracker({ nonce, marksPromptEnd: true });
    blocks.recordOutput(editor);
    expect(blocks.promptState()).toBe("no-bracketed-paste");
  });
  it.each(["echo foo", "Get-Date; Get-Location", "Get-Date | Out-File x", "Write-Output $(pwd)", "Start-Sleep $n",
    "Get-Content variable:editor", "Get-ChildItem 'Env:'", "Get-Content Function:\\prompt",
    "Get-Date > file", "& Get-Date", "Get-Date -Format ‘foo’", "Write-Output 'hello'\rGet-Date"])("rejects %s", command => {
    expect(isPwshEditorCommand(command)).toBe(false);
  });
  it.each(["Start-Sleep -Seconds 180", "Get-Date", "Write-Output 'hello world'", "Get-Content .\\README.md"])("admits literal %s", command => {
    expect(isPwshEditorCommand(command)).toBe(true);
  });
});

it.runIf(process.platform === "win32" && !!process.env.AVE_TEST_PWSH)("inserts and accepts through PSReadLine with only one wake key", async () => {
  const { spawn } = await import("node-pty");
  const { AVE_TEST_PWSH, SystemRoot, Path } = process.env;
  if (!AVE_TEST_PWSH || !SystemRoot || !Path) throw new Error("PowerShell test environment is incomplete.");
  const cwd = realpathSync(mkdtempSync(join(tmpdir(), "ave-ps-editor-")));
  const blocks = new TerminalBlockTracker({ nonce, marksPromptEnd: true, pwsh: true });
  const setup = `Set-PSReadLineOption -HistorySaveStyle SaveNothing; $global:__ave_nonce='${nonce}'; ${generatePwshHostHooks()}`;
  const pty = spawn(AVE_TEST_PWSH, ["-NoLogo", "-NoProfile", "-NoExit", "-Command", setup], {
    cwd, cols: 135, rows: 45,
    env: { USERPROFILE: cwd, HOME: cwd, APPDATA: cwd, LOCALAPPDATA: cwd, TEMP: cwd, TMP: cwd, POWERSHELL_TELEMETRY_OPTOUT: "1",
      SystemRoot, Path },
  });
  let live = true;
  const exit = new Promise<void>(resolve => pty.onExit(() => { live = false; resolve(); }));
  const writes: string[] = [];
  pty.onData(chunk => blocks.recordOutput(chunk));
  try {
    await vi.waitFor(() => expect(blocks.promptState()).toBe("ready"), { timeout: 7000 });
    expect(blocks.reportedShellPid()).toBe(pty.pid);
    expect(blocks.currentCwd()).toBe(cwd);
    expect(await pwshOwnsConsole(pty.pid)).toBe(true);
    // Revoke immediately after PSReadLine inserts the exact text but before final acceptance.
    let checks = 0;
    const first = blocks.currentPwshEditor();
    const denied = await typeLineAtPrompt({
      blocks, isLive: () => live, missing: "not running",
      write(data) { writes.push(data); pty.write(data); return true; },
      verify: async () => ++checks === 3 ? { ok: false, reason: "effect-refused", message: "policy changed" } : { ok: true, cwd },
    }, "Write-Output cancelled");
    expect(denied).toEqual({ ok: false, reason: "effect-refused", message: "policy changed" });
    await vi.waitFor(() => {
      expect(blocks.promptState()).toBe("ready");
      expect(blocks.currentPwshEditor()).not.toEqual(first);
    }, { timeout: 5000 });
    expect(blocks.list()).toEqual([]);
    expect(writes.splice(0)).toEqual(["\x1b[24~"]);
    const beforeEnter = vi.fn();
    const run = (line: string) => typeLineAtPrompt({
      blocks, isLive: () => live, missing: "not running", onBeforeEnter: beforeEnter,
      write(data) { writes.push(data); pty.write(data); return true; },
      verify: async () => await pwshOwnsConsole(pty.pid) ? { ok: true, cwd } : { ok: false, reason: "shell-busy", message: "not alone" },
    }, line);
    const result = await run("Write-Output hello");
    expect(result).toEqual({ ok: true, firstBlockId: 1 });
    expect(beforeEnter).toHaveBeenCalledWith(1);
    expect(writes).toEqual(["\x1b[24~"]);
    await vi.waitFor(() => expect(blocks.get(1)).toMatchObject({ command: "Write-Output hello", exitCode: 0 }), { timeout: 5000 });
    await vi.waitFor(() => expect(blocks.promptState()).toBe("ready"));
    const delayed = await run("Start-Sleep -Seconds 1");
    expect(delayed).toEqual({ ok: true, firstBlockId: 2 });
    await vi.waitFor(() => expect(blocks.get(2)).toMatchObject({ command: "Start-Sleep -Seconds 1", status: "running" }));
    expect(blocks.reportedShellPid()).toBe(pty.pid);
    await vi.waitFor(() => expect(blocks.get(2)?.exitCode).toBe(0), { timeout: 4000 });
    expect(writes).toEqual(["\x1b[24~", "\x1b[24~"]);
    // Simulate text already in the line editor but not seen on the normal app input path.
    // A display echo alone cannot establish that the editor is empty.
    await vi.waitFor(() => expect(blocks.promptState()).toBe("ready"));
    pty.write("pending");
    await vi.waitFor(() => expect(blocks.editLineText()).toContain("pending"));
    expect((await run("Write-Output never")).ok).toBe(false);
    expect(blocks.list()).toHaveLength(2);
  } finally {
    pty.kill();
    await exit;
    rmSync(cwd, { recursive: true, force: true });
  }
}, 25_000);
