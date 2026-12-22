import type { TerminalTarget, TerminalTypeParams } from "../core-protocol/messages.js";
import { getWindowTerminalBlockTracker } from "../main/terminal/terminal-blocks.js";
import { terminalDirectoryChange, type typeHostTerminalCommand, type waitForHostTerminalDisclosure } from "../main/terminal/pty-manager.js";
import { isPersistedPolicyVersionCurrent } from "../permissions/persisted-policy-version.js";
import { errorMessage } from "../shared/error-message.js";
import type { TerminalSessionRef } from "../shared/terminal-session.js";
import { currentHostTerminalTurn } from "../tools/host-terminal-turn.js";
import type { HostTerminalDeps } from "../tools/terminal-run.js";
import { desktopCalls, wireObject } from "./desktop-loopback.js";

export function desktopTerminalCommands(
  host: Pick<HostTerminalDeps, "control" | "shellName" | "placement"> & {
    typeCommand: typeof typeHostTerminalCommand;
    waitDisclosure: typeof waitForHostTerminalDisclosure;
    boundSurface(windowId: number, sessionId: string): { kind: string; tabId: string } | undefined;
  },
  calls = desktopCalls,
): Pick<HostTerminalDeps, "typeCommand" | "waitDisclosure"> {
  const refOf = ({ tabId, terminalSessionId }: TerminalTarget): TerminalSessionRef => ({ tabId, terminalSessionId, lane: "manual" });
  const bound = ({ windowId, sessionId, tabId }: TerminalTarget) => {
    const surface = host.boundSurface(windowId, sessionId);
    return surface?.kind === "terminal" && surface.tabId === tabId && host.placement(windowId, tabId) === "workspace";
  };
  const type = calls.request("core", "terminal/type", async ({ target, command, rules }, signal, check) => {
    const { windowId, sessionId, turnId, shell, cwd, controlGeneration } = target;
    const ref = refOf(target);
    const control = host.control(ref, windowId);
    const tracker = getWindowTerminalBlockTracker(ref, windowId);
    const turn = currentHostTerminalTurn(sessionId);
    if (!bound(target) || !tracker || !turn || turn.turnId !== turnId || host.shellName(ref, windowId) !== shell
      || control?.mode !== "available" || control.generation !== controlGeneration) {
      return { ok: false, reason: "no-terminal", message: "The approved terminal or its control has changed." };
    }
    const writeFence = () => terminalDirectoryChange(target, tracker.currentCwd())
      ?? (rules.every(isPersistedPolicyVersionCurrent) ? undefined : "Permission rules changed before typing.");
    return wireObject(await host.typeCommand(ref, windowId, {
      requestingSessionId: sessionId, turn, line: command, expectedCwd: cwd, bound: () => bound(target), writeFence,
      effectCheck: async () => {
        try {
          await check();
          const refusal = writeFence();
          return refusal === undefined ? { ok: true } : { ok: false, message: refusal };
        } catch (error) {
          return { ok: false, message: errorMessage(error) };
        }
      },
    }, signal));
  }, { settleAfterCancel: true });
  const wait = calls.request("core", "terminal/disclosure.wait", async ({ target, blockId, waitMs }, signal) => {
    const { windowId, sessionId, turnId } = target;
    const span = await host.waitDisclosure(refOf(target), windowId, sessionId, turnId, blockId, waitMs, signal);
    return span === undefined ? null : wireObject(span);
  }, { settleAfterCancel: true });
  const deadlineMs = Number.MAX_SAFE_INTEGER;
  return {
    async typeCommand(_ref, windowId, request, signal, scope, versions) {
      if (!versions?.length) throw new Error("Missing terminal rule versions");
      const { tabId, terminalSessionId, sessionId, turnId, shell, cwd, physicalCwd, cwdDevice, cwdInode, controlGeneration } = scope;
      const target: TerminalTypeParams["target"] = {
        windowId, tabId, terminalSessionId, sessionId, turnId, shell, cwd, physicalCwd, cwdDevice, cwdInode, controlGeneration,
      };
      const rules = versions.map(({ filePath, digest, withheld }) => ({ filePath, digest, ...(withheld && { withheld }) }));
      const result = await type({ deadlineMs, target, command: request.line, rules }, signal, async () => {
        const admission = await request.effectCheck();
        if (!admission.ok) throw new Error(admission.message);
      });
      return result as unknown as Awaited<ReturnType<typeof typeHostTerminalCommand>>;
    },
    async waitDisclosure(ref, windowId, sessionId, turnId, blockId, waitMs, signal) {
      const target = { tabId: ref.tabId, terminalSessionId: ref.terminalSessionId, windowId, sessionId, turnId };
      const span = await wait({ deadlineMs, target, blockId, waitMs }, signal);
      return span === null ? undefined : span as unknown as NonNullable<Awaited<ReturnType<typeof waitForHostTerminalDisclosure>>>;
    },
  };
}
