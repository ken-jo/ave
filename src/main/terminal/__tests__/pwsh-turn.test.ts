import { EventEmitter } from "node:events";
import { expect, it, vi } from "vitest";
import { currentHostTerminalTurn, runWithHostTerminalTurn } from "../../../tools/host-terminal-turn.js";
import { typePwshAtPrompt } from "../pwsh-command.js";
import { TerminalBlockTracker } from "../terminal-blocks.js";
import { TERMINAL_TEST_NONCE, terminalMarker } from "../../../__tests__/support/terminal-markers.js";

const { open } = vi.hoisted(() => ({ open: vi.fn() }));
vi.mock("node:net", async (original) => ({ ...await original<typeof import("node:net")>(), createServer: open }));

it.each([false, true])("rechecks the owning turn on a foreign socket event (ended=%s)", async (ended) => {
  const sessionId = "pane";
  const owner = { sessionId, turnId: "approved" };
  const blocks = new TerminalBlockTracker({ nonce: TERMINAL_TEST_NONCE, marksPromptEnd: true, pwsh: true });
  const ticket = "e".repeat(32);
  blocks.recordOutput(terminalMarker(`P;Cwd=D:\\test;Keys=emacs;Paste=0;Edit=0;Pid=321;PS=${ticket}`)
    + terminalMarker("A") + terminalMarker("B"));
  const server = Object.assign(new EventEmitter(), {
    listen: (_path: string, start: () => void) => start(),
    close: vi.fn(),
  });
  open.mockReturnValueOnce(server);
  const socket = Object.assign(new EventEmitter(), { write: vi.fn(), end: vi.fn(), destroy: vi.fn() });
  const checked: (string | undefined)[] = [];
  const begin = async () => {
    const wake = vi.fn(() => true);
    const operation = typePwshAtPrompt({
      blocks, missing: "closed", isLive: () => true, write: wake, verify: async () => ({ ok: true, cwd: "D:\\test" }),
    }, blocks, "Get-Date", async () => {
      const turn = currentHostTerminalTurn(sessionId);
      checked.push(turn?.turnId);
      return turn?.turnId === owner.turnId ? null : { ok: false, reason: "effect-refused", message: "expired turn" };
    }, () => {});
    await vi.waitFor(() => expect(wake).toHaveBeenCalledOnce());
    return { operation };
  };
  const reply = async ({ operation }: Awaited<ReturnType<typeof begin>>) => {
    await runWithHostTerminalTurn({ sessionId, turnId: "foreign" }, async () => {
      server.emit("connection", socket);
      socket.emit("data", Buffer.from(`${ticket}\n`));
      if (!ended) {
        await vi.waitFor(() => expect(socket.write).toHaveBeenCalledOnce());
        socket.emit("data", Buffer.from(socket.write.mock.calls[0]?.[0]));
      }
      const result = await operation;
      expect(currentHostTerminalTurn(sessionId)?.turnId).toBe("foreign");
      if (ended) {
        expect(result).toMatchObject({ ok: false, reason: "effect-refused" });
        expect(socket.write).not.toHaveBeenCalled();
        expect(socket.end).not.toHaveBeenCalled();
        expect(checked).toEqual(["approved", undefined]);
      } else {
        expect(result.ok).toBe(true);
        expect(socket.end).toHaveBeenCalledWith("accept\n");
        expect(checked).toEqual(["approved", "approved", "approved"]);
      }
    });
  };
  if (ended) await reply(await runWithHostTerminalTurn(owner, begin));
  else await runWithHostTerminalTurn(owner, async () => reply(await begin()));
});
