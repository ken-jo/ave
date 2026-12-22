// Source-read host command cases must match routing names or same-named skills can be shadowed.
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { describe, expect, it, vi } from "vitest";
import { makeSessionGoalStore } from "../../../__tests__/test-helpers.js";
import { ConversationLoop } from "../../conversation-loop.js";
import { makeConversationLoopDeps } from "../../__tests__/conversation-loop-test-helpers.js";
import { BUILTIN_SLASH_COMMANDS } from "../commands.js";

function handledCommandCases(): string[] {
  const source = readFileSync(fileURLToPath(new URL("../commands.ts", import.meta.url)), "utf8");
  const start = source.indexOf("export async function handleCommand(");
  const end = source.indexOf("export async function handlePermissionCommand(");
  expect(start).toBeGreaterThanOrEqual(0);
  expect(end).toBeGreaterThan(start);
  const body = source.slice(start, end);
  const switchStart = body.indexOf("switch (command) {");
  expect(switchStart).toBeGreaterThanOrEqual(0);
  const cases = [...body.slice(switchStart).matchAll(/^\s*case\s+"([^"]+)"\s*:/gm)].map((m) => m[1]);
  expect(cases.length).toBeGreaterThan(0);
  return cases;
}

describe("BUILTIN_SLASH_COMMANDS", () => {
  // Compaction has its own checkpoint and cancellation tests.
  it.each(["new", "load", "remember", "memory", "sessions", "model", "vendor", "tools", "permission", "goal", "help"])(
    "accepts a successful /%s replay once before returning its text", async command => {
      const loop = new ConversationLoop(makeConversationLoopDeps({
        sessionGoalStore: makeSessionGoalStore().store,
        memoryCaptureService: { captureExplicit: async request => {
          request.commit?.onCommitted();
          return { status: "saved", op: "created", entry: { filename: "memory.md", title: "note", content: "note" } };
        } },
      }));
      loop.initializeConversation("main");
      const load = vi.spyOn(loop, "loadSession");
      const start = vi.spyOn(loop, "newConversation");
      const accept = vi.fn();
      const onTextDelta = vi.fn();
      const [target] = loop.listSessions();
      if (!target) throw new Error("Missing session fixture");
      const args = command === "load" ? target.id : command === "remember" || command === "goal" ? "note" : "";
      await loop.handleCommand(command, args, "user-keyboard", { onTextDelta }, "fresh", { from: 0, accept, signal: new AbortController().signal });
      expect(accept).toHaveBeenCalledOnce();
      expect(accept).toHaveBeenCalledBefore(onTextDelta);
      if (command === "load" || command === "new") {
        expect(command === "load" ? load : start).toHaveBeenCalledBefore(accept);
        expect(accept).toHaveBeenCalledWith("session-replaced");
      } else {
        expect(accept).toHaveBeenCalledWith();
      }
    },
  );

  it("lists exactly the commands handleCommand's switch handles", () => {
    const handled = handledCommandCases();
    expect(new Set(handled).size).toBe(handled.length);
    expect([...BUILTIN_SLASH_COMMANDS].sort()).toEqual([...handled].sort());
  });
});
