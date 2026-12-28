import { AsyncLocalStorage } from "node:async_hooks";
import { createRequire } from "node:module";
import { createServer, type Socket } from "node:net";
import { buildSafeChildEnv } from "../../tools/safe-env.js";
import { hostExecutable } from "../host-resources.js";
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
    const child = spawnManaged(hostExecutable(), [entry, String(pid)], {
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

const rejected = (detail: string): TypeTerminalCommandResult => ({
  ok: false, reason: "edit-line-mismatch", message: `PowerShell did not accept a command. ${detail}`,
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
  if (!editor || !pid || !isPwshEditorCommand(line)) return Promise.resolve(rejected("The prompt or cmdlet is unavailable."));
  const encoded = Buffer.from(line, "utf8").toString("base64");
  return new Promise((resolve) => {
    let socket: Socket | undefined;
    let done = false;
    const server = createServer();
    server.maxConnections = 1;
    const timer = setTimeout(() => finish(rejected("The private editor timed out.")), 8000);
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
      finish(rejected("The agent lost control of this prompt."));
    }
    const checkFailed = () => finish(rejected("The final host check failed."));
    // A pipe receives data in the socket's context. Re-enter the owning user turn for
    // each authorization, without saving its decision or extending the turn lifetime.
    const guarded = AsyncLocalStorage.bind(async (write: () => void): Promise<void> => {
      const failure = await verify();
      if (failure) return finish(failure);
      assertBound();
      if (done || !target.isLive() || target.signal?.aborted) return cancel();
      if (blocks.currentPwshEditor() !== editor) return finish(rejected("The terminal redrew its prompt."));
      const refusal = target.fence?.();
      if (refusal !== undefined) return finish({ ok: false, reason: "effect-refused", message: refusal });
      write();
    });
    target.signal?.addEventListener("abort", cancel, { once: true });
    server.once("error", () => finish(rejected("The private editor channel is unavailable.")));
    server.on("connection", (connection) => {
      if (socket || done) { connection.destroy(); return; }
      socket = connection;
      connection.once("error", () => finish(rejected("The private editor connection failed.")));
      connection.once("close", () => finish(rejected("The editor withdrew the line or could not confirm its process and directory.")));
      let waiting: "empty" | "line" | "verifying" = "empty";
      let pending = "";
      connection.on("data", (chunk: Buffer) => {
        if (done || waiting === "verifying") return finish(rejected("Unexpected editor response."));
        pending += chunk.toString("utf8");
        const expected = `${waiting === "empty" ? editor.ticket : encoded}\n`;
        if (!expected.startsWith(pending)) return finish(rejected("The editor did not confirm the exact prompt and line."));
        if (pending !== expected) return;
        pending = "";
        const empty = waiting === "empty";
        waiting = "verifying";
        void guarded(() => {
          if (empty) {
            waiting = "line";
            connection.write(`${encoded}\n`);
          } else {
            const firstBlockId = blocks.nextBlockId();
            target.onBeforeEnter?.(firstBlockId);
            // Admission can notify observers synchronously. Check the binding again before commit.
            assertBound();
            if (done || !target.isLive() || target.signal?.aborted || target.fence?.() !== undefined) return cancel();
            connection.end("accept\n");
            finish({ ok: true, firstBlockId });
          }
        }).catch(checkFailed);
      });
    });
    server.listen(`\\\\.\\pipe\\ave-editor-${pid}-${editor.prompt}`, () => {
      void guarded(() => {
        const state = blocks.promptState();
        if (state !== "ready") return finish(rejected(`The terminal changed while checking the prompt (${state}).`));
        if (!target.write("\u001b[24~")) cancel();
      }).catch(checkFailed);
    });
  });
}
