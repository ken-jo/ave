import { resolve } from "node:path";
import { beforeAll, describe, expect, it, vi } from "vitest";
import { configureHostResources } from "../../../main/host-resources.js";
import { ConversationLoop } from "../../../engine/conversation-loop.js";
import { makeBasicConversationLoopDeps, said, ScriptedTurnProvider, toolCallRound } from "../../../engine/__tests__/support/conversation-loop-fixtures.js";
import { receivedKeyboardIntent, userKeyboardTurn } from "../../../__tests__/support/user-keyboard-turn.js";
import { activeTerminalCommand, trackTerminalCommand, type TerminalCommandEnd } from "../../../main/terminal/terminal-command-lifetime.js";
import { keyboardTextOfCommand } from "../../../shared/keyboard-intent.js";
import { createDynamicTool } from "../../../tools/base.js";
import { currentHostTerminalTurn } from "../../../tools/host-terminal-turn.js";
import { ToolRegistry } from "../../../tools/registry.js";
import { ConversationInputBinding, createConversationInputSteerer } from "../conversation-input.js";
import { TerminalPaneInput } from "../terminal-pane-input.js";

beforeAll(() => configureHostResources({ resourcePath: resolve("resources"), isPackaged: false }));

function pane(loop: ConversationLoop, preference: "queue" | "immediate" = "queue") {
  const turn = Promise.resolve();
  const current = () => turn;
  let held = false;
  const active = () => activeTerminalCommand(17, loop.getSessionId());
  const terminal: TerminalPaneInput = new TerminalPaneInput(active, current, () => preference, () => binding.reconcile());
  loop.terminalInputBarrier = terminal.wait;
  const binding: ConversationInputBinding = new ConversationInputBinding(() => loop.getSessionEpoch(), {
    terminal, getSessionId: () => loop.getSessionId(), isCurrent: () => true, isHeld: () => held,
    isReady: () => true, isBusy: () => true, isTurnRunning: () => true, send: () => false, publish: () => {},
    steer: createConversationInputSteerer(loop, current, text => text, () => binding.reconcile(), terminal),
  });
  const generation = binding.current().generation;
  const add = (text: string, mode?: "queue" | "immediate", command = active()?.id) => {
    expect(binding.command({
      kind: "add", text, mode: "steer", generation,
      ...(mode && { terminalDelivery: { mode, command } }),
    }, false, receivedKeyboardIntent(text))).toMatchObject({ ok: true });
  };
  return { binding, active, add, generation, hold: (value: boolean) => { held = value; binding.reconcile(); } };
}

function start(loop: ConversationLoop, turnId: string, wake: () => void, blockId = 1) {
  return trackTerminalCommand({ windowId: 17, sessionId: loop.getSessionId(), tabId: "terminal:0000c0de-1",
    terminalSessionId: "pty1", turnId, blockId }, wake);
}

describe("terminal pane input", () => {
  it.each(["queue", "immediate"] as const)("delivers two corrections exactly once at the %s boundary of a real turn", async mode => {
    const toolRegistry = new ToolRegistry();
    const loop = new ConversationLoop(makeBasicConversationLoopDeps({ toolRegistry }));
    const { binding, add } = pane(loop);
    const provider = new ScriptedTurnProvider([toolCallRound("live_probe"), said("first"), said("second")]);
    const requests = vi.spyOn(provider, "streamTurn");
    Object.assign(loop, { provider });
    const wake = vi.fn();
    let finish: ((reason: TerminalCommandEnd) => void) | undefined;
    toolRegistry.register(createDynamicTool({
      name: "live_probe", description: "Check the pane", source: "builtin", category: "read",
      jsonSchema: { type: "object", properties: {} },
      execute: async () => {
        const turn = currentHostTerminalTurn(loop.getSessionId());
        if (!turn) throw new Error("missing terminal turn");
        finish = start(loop, turn.turnId, wake);
        add("Inspect README once", mode);
        add("Verify NOTICE once", mode);
        return { output: "still running", isError: false };
      },
    }));
    const run = loop.runTurn("run the command", {}, undefined, userKeyboardTurn());
    try {
      await vi.waitFor(() => expect(finish).toBeDefined());
      if (mode === "queue") {
        expect(binding.publish().snapshot.rows.map(row => row.terminalWaiting)).toEqual([true, true]);
        expect(loop.guidanceQueue).toHaveLength(0);
        expect(requests).toHaveBeenCalledTimes(1);
        expect(wake).not.toHaveBeenCalled();
        finish?.("done");
      }
      await run;
      expect(requests).toHaveBeenCalledTimes(mode === "queue" ? 2 : 3);
      if (mode === "immediate") expect(wake).toHaveBeenCalled();
      const history = loop.getHistory().getMessages().filter(message => message.meta?.withinTurn);
      for (const text of ["Inspect README once", "Verify NOTICE once"]) {
        expect(history.filter(message => String(message.content).includes(text))).toHaveLength(1);
      }
      expect(JSON.stringify(requests.mock.calls[1])).toContain("Inspect README once");
      expect(JSON.stringify(requests.mock.calls[mode === "queue" ? 1 : 2])).toContain("Verify NOTICE once");
      expect(history.every(message => message.meta?.userGuidance)).toBe(true);
      expect(binding.publish().snapshot.rows).toHaveLength(0);
    } finally {
      finish?.("done");
      binding.retire();
    }
  });

  it.each(["take-over", "closed", "binding", "stop", "user-input"] as const)("reports %s once, without transferring a correction to a replacement command", async reason => {
    const loop = new ConversationLoop(makeBasicConversationLoopDeps({}));
    vi.spyOn(loop, "hasActiveTurn").mockReturnValue(true);
    const steer = vi.spyOn(loop, "queueUserGuidance").mockReturnValue("queued");
    const { add, binding, active, hold } = pane(loop);
    const wake = vi.fn();
    const end = start(loop, "turn", wake);
    const first = active()?.id;
    hold(true);
    add("Check the file");
    const blocked = loop.terminalInputBarrier?.("turn");
    expect(blocked).toBeDefined();
    expect(loop.terminalInputBarrier?.("unrelated")).toBeUndefined();
    end(reason);
    const next = start(loop, "turn", wake, 2);
    try {
      await blocked;
      expect(steer).not.toHaveBeenCalled();
      add("Look at README", "immediate", first);
      hold(false);
      expect(steer).toHaveBeenCalledTimes(1);
      expect(steer.mock.calls[0][1]?.displayText).toContain("Check the file");
      expect(binding.publish().snapshot.rows[1].terminalWaiting).toBe(true);
      expect(wake).not.toHaveBeenCalled();
    } finally {
      next("done");
      binding.retire();
    }
  });

  it("gives a typed row without a proof no keyboard authority over the running command", () => {
    const loop = new ConversationLoop(makeBasicConversationLoopDeps({}));
    vi.spyOn(loop, "hasActiveTurn").mockReturnValue(true);
    const steer = vi.spyOn(loop, "queueGuidanceWithDisposition").mockReturnValue("queued");
    const user = vi.spyOn(loop, "queueUserGuidance");
    const { binding, generation } = pane(loop);
    start(loop, "turn", vi.fn());
    binding.command({ generation, kind: "add", mode: "steer", text: "typed row" }, false, undefined, true);
    expect(steer).toHaveBeenCalledWith("typed row", expect.objectContaining({ typedText: ["typed row"] }));
    expect(user).not.toHaveBeenCalled();
    binding.retire();
  });

  it("rejects replay and removes keyboard provenance on edit", async () => {
    const loop = new ConversationLoop(makeBasicConversationLoopDeps({}));
    vi.spyOn(loop, "hasActiveTurn").mockReturnValue(true);
    const steer = vi.spyOn(loop, "queueGuidanceWithDisposition").mockReturnValue("queued");
    const { binding, generation } = pane(loop);
    const finish = start(loop, "turn", vi.fn());
    const input = { generation, kind: "add", mode: "steer", text: "Check A", draft: { text: "Check B" } };
    expect(keyboardTextOfCommand(input)).toBe("Check A");
    const intent = receivedKeyboardIntent(input.text);
    binding.command(input, false, intent);
    expect(() => binding.command(input, false, intent)).toThrow();
    const [row] = binding.publish().snapshot.rows;
    binding.command({ generation, kind: "edit", id: row.id, text: "Check C" }, false);
    finish("done");
    await Promise.resolve();
    expect(steer).toHaveBeenCalledWith("Check C", expect.anything());
    binding.retire();
  });

  it("keeps pasted data and automatic input out of the keyboard principal", () => {
    const loop = new ConversationLoop(makeBasicConversationLoopDeps({}));
    vi.spyOn(loop, "hasActiveTurn").mockReturnValue(true);
    const steer = vi.spyOn(loop, "queueGuidanceWithDisposition").mockReturnValue("queued");
    const { binding, generation, add } = pane(loop);
    const wake = vi.fn();
    const finish = start(loop, "turn", wake);
    binding.command({ generation, kind: "add", mode: "queue", text: "from an app" }, false);
    expect(wake).not.toHaveBeenCalled();
    add("----- Pasted text #1 (2 lines) -----\na\nb", "immediate");
    expect(steer).toHaveBeenCalledOnce();
    expect(wake).toHaveBeenCalledOnce();
    finish("done");
    binding.retire();
  });

  it("removing the last row releases a parked turn without delivering it", async () => {
    const loop = new ConversationLoop(makeBasicConversationLoopDeps({}));
    const { binding, generation, add } = pane(loop);
    const finish = start(loop, "turn", vi.fn());
    add("never deliver");
    const pending = loop.terminalInputBarrier?.("turn");
    expect(pending).toBeDefined();
    binding.command({ generation, kind: "clear" }, false);
    await pending;
    finish("done");
    expect(loop.guidanceQueue).toHaveLength(0);
    binding.retire();
  });
});
