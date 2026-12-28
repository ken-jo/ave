import { describe, expect, it, vi } from "vitest";
import { HostTerminalControl } from "../host-terminal-control.js";
import { activeTerminalCommand, onTerminalCommandChanged } from "../terminal-command-lifetime.js";

const ref = { lane: "manual", tabId: "workspace", terminalSessionId: "terminal-1" } as const;
const current = () => activeTerminalCommand(8, "pane", "turn");

function requiredCommand() {
  const command = current();
  if (!command) throw new Error("Missing command for pane");
  return command;
}

function begin(control: HostTerminalControl, blockId = 1) {
  const admission = control.admit("pane", "turn", "sleep 180", "/cwd");
  if (!admission.ok) throw new Error(admission.message);
  const { lease } = admission;
  control.beginDisclosure(lease, blockId, () => () => {});
  return lease;
}

describe("terminal command lifetime", () => {
  it("announces only authenticated commands, isolated by window, conversation and turn", async () => {
    const control = new HostTerminalControl("supported");
    const changed = vi.fn();
    const off = onTerminalCommandChanged(changed);
    try {
      const first = begin(control);
      expect(current()).toBeUndefined();
      control.mismatch(first);
      expect(current()).toBeUndefined();
      expect(control.handBack(true).ok).toBe(true);
      const lease = begin(control, 2);
      control.authenticatedBlock(lease, 8, ref);
      control.authenticatedBlock(lease, 8, ref);
      await Promise.resolve();
      expect(changed).toHaveBeenCalledTimes(1);
      expect(activeTerminalCommand(9, "pane")).toBeUndefined();
      expect(activeTerminalCommand(8, "other")).toBeUndefined();
      expect(activeTerminalCommand(8, "pane", "another")).toBeUndefined();
      const command = requiredCommand();
      expect(activeTerminalCommand(8, "pane")).toBe(command);
      expect(command).toMatchObject({ tabId: ref.tabId, terminalSessionId: ref.terminalSessionId, blockId: 2 });
      expect(command).not.toHaveProperty("command");
      control.complete(lease, 0);
      expect(current()).toBeUndefined();
      await expect(command.ended).resolves.toBe("done");
      expect(changed).toHaveBeenCalledTimes(2);
    } finally {
      off();
      control.revoke("closed");
    }
  });

  it("latches a foreground wake only for the original lease, never the next block", async () => {
    const control = new HostTerminalControl("supported");
    const lease = begin(control);
    const waiting = control.foregroundWake("pane", "turn", 1);
    expect(control.foregroundWake("other", "turn", 1)).toBeUndefined();
    expect(control.foregroundWake("pane", "other", 1)).toBeUndefined();
    expect(control.foregroundWake("pane", "turn", 2)).toBeUndefined();
    control.authenticatedBlock(lease, 8, ref);
    const command = requiredCommand();
    command.yieldWait();
    expect(waiting?.aborted).toBe(true);
    expect(control.holds(lease)).toBe(true);
    expect(control.disclosure("pane", "turn", 1)?.state).toBe("running");
    control.complete(lease, 0);
    const second = begin(control, 2);
    control.authenticatedBlock(second, 8, ref);
    command.yieldWait();
    expect(control.foregroundWake("pane", "turn", 2)?.aborted).toBe(false);
    expect(current()?.id).not.toBe(command.id);
    control.complete(second, 0);
    await expect(command.ended).resolves.toBe("done");
  });

  it.each(["user-input", "stop", "take-over", "binding", "closed", "purpose", "turn-ended"] as const)(
    "reports %s even when an old completion arrives later", async (reason) => {
      const control = new HostTerminalControl("supported");
      const lease = begin(control);
      control.authenticatedBlock(lease, 8, ref);
      const command = requiredCommand();
      control.revoke(reason);
      control.complete(lease, 0);
      expect(current()).toBeUndefined();
      await expect(command.ended).resolves.toBe(reason);
    },
  );
});
