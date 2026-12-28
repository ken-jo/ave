import { createRequire } from "node:module";
import { createServer, type Socket } from "node:net";
import { buildSafeChildEnv } from "../../tools/safe-env.js";
import { forceKillManagedChildProcess, spawnManaged } from "../managed-child-processes.js";
import type { PromptTypingTarget, TypeTerminalCommandResult } from "./pty-manager.js";
import { isPwshEditorCommand } from "../../shared/terminal-command-text.js";
import type { TerminalBlockTracker } from "./terminal-blocks.js";

// node-pty ships a dedicated console process probe. Its native AttachConsole call
// must not detach the app's own console. The helper counts itself and the one shell.
export function pwshOwnsConsole(pid: number): Promise<boolean> {
  if (process.platform !== "win32") return Promise.resolve(false);
  return new Promise<boolean>((resolve) => {
    const entry = createRequire(import.meta.url).resolve("node-pty/lib/conpty_console_list_agent.js");
    const child = spawnManaged(process.execPath, [entry, String(pid)], {
      env: buildSafeChildEnv({ ELECTRON_RUN_AS_NODE: "1" }), stdio: ["ignore", "ignore", "ignore", "ipc"],
    }, { label: "terminal-console-check" });
    let alone = false;
    const timeout = setTimeout(() => {
      resolve(false);
      void forceKillManagedChildProcess(child, "terminal console check timed out");
    }, 2000);
    child.once("message", (message: unknown) => {
      if (!message || typeof message !== "object" || !("consoleProcessList" in message)) return;
      const list = message.consoleProcessList;
      alone = Array.isArray(list) && list.length === 2 && list.includes(pid) && child.pid !== undefined && list.includes(child.pid);
    });
    child.once("error", () => { clearTimeout(timeout); resolve(false); });
    child.once("close", (code) => { clearTimeout(timeout); resolve(code === 0 && alone); });
  }).catch(() => false);
}

const rejected = (): TypeTerminalCommandResult => ({
  ok: false, reason: "edit-line-mismatch", message: "PowerShell could not confirm the approved editor, line and directory. No command was accepted.",
});

// One editor, one transaction. Never write the command text, Enter or Ctrl-C to the console.
// The console receives only the wake-up key. A failed commit closes the pipe so PSReadLine
// withdraws its own unaccepted insertion before returning to the user's normal keyboard input.
export function typePwshAtPrompt(
  target: PromptTypingTarget,
  blocks: TerminalBlockTracker,
  line: string,
  verify: () => Promise<TypeTerminalCommandResult | null>,
  assertBound: () => void,
): Promise<TypeTerminalCommandResult> {
  const editor = blocks.currentPwshEditor();
  const pid = blocks.reportedShellPid();
  if (!editor || !pid || !isPwshEditorCommand(line)) return Promise.resolve(rejected());
  const encoded = Buffer.from(line, "utf8").toString("base64");
  return new Promise((resolve) => {
    let socket: Socket | undefined;
    let done = false;
    const server = createServer();
    server.maxConnections = 1;
    const timer = setTimeout(cancel, 8000);
    function finish(result: TypeTerminalCommandResult): void {
      if (done) return;
      done = true;
      clearTimeout(timer);
      target.signal?.removeEventListener("abort", cancel);
      server.close();
      if (!result.ok) socket?.destroy();
      resolve(result);
    }
    function cancel(): void {
      finish(rejected());
    }
    async function guarded(write: () => void): Promise<void> {
      const failure = await verify();
      if (failure) return finish(failure);
      assertBound();
      if (done || !target.isLive() || target.signal?.aborted || blocks.currentPwshEditor() !== editor) return cancel();
      const refusal = target.fence?.();
      if (refusal !== undefined) return finish({ ok: false, reason: "effect-refused", message: refusal });
      write();
    }
    target.signal?.addEventListener("abort", cancel, { once: true });
    server.once("error", cancel);
    server.on("connection", (connection) => {
      if (socket || done) { connection.destroy(); return; }
      socket = connection;
      connection.once("error", cancel);
      connection.once("close", cancel);
      let waiting: "empty" | "line" | "verifying" = "empty";
      let pending = "";
      connection.on("data", (chunk: Buffer) => {
        if (done || waiting === "verifying") return cancel();
        pending += chunk.toString("utf8");
        const expected = (waiting === "empty" ? editor.ticket : encoded) + "\n";
        if (!expected.startsWith(pending)) return cancel();
        if (pending !== expected) return;
        pending = "";
        const empty = waiting === "empty";
        waiting = "verifying";
        void guarded(() => {
          if (empty) {
            waiting = "line";
            connection.write(encoded + "\n");
          } else {
            const firstBlockId = blocks.nextBlockId();
            target.onBeforeEnter?.(firstBlockId);
            // Admission can notify observers synchronously. Check the binding again before commit.
            assertBound();
            if (done || !target.isLive() || target.signal?.aborted || target.fence?.() !== undefined) return cancel();
            connection.end("accept\n");
            finish({ ok: true, firstBlockId });
          }
        }).catch(cancel);
      });
    });
    server.listen("\\\\.\\pipe\\ave-editor-" + pid + "-" + editor.prompt, () => {
      void guarded(() => {
        if (blocks.promptState() !== "ready" || !target.write("\u001b[24~")) cancel();
      }).catch(cancel);
    });
  });
}
