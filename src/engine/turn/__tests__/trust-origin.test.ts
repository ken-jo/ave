import { issueUnattendedTurnAuthority } from "../../../shared/authorization-required.js";
import { turnExtensionPolicyContext, type TurnExtensionPolicy } from "../../../shared/turn-extension-policy.js";
import { COMMAND_LINE, COMMAND_LINE_ALLOW, MESSAGE } from "../../../__tests__/support/turn-start.js";
import { remoteConnectionFixture } from "../../../__tests__/support/remote-connection.js";
import { describe, expect, it } from "vitest";
import { deferred } from "../../../__tests__/support/deferred.js";
import type { ToolPermissionContext, ToolResult, ToolUseBlock } from "../../../tools/executor-contract.js";
import {
  initialToolTrustOrigin,
  nextToolTrustOrigin,
  RunTrustCell,
  rationaleProvenanceFor,
  summarizePermissionUserIntent,
  onlyFileReadsAddedContent,
  onlyScheduleSpeaks,
  turnStartOf,
} from "../trust-origin.js";

describe("surface-user trust origin", () => {
  it("keeps the start and closing restriction in long approval intent without exposing partial private data", () => {
    const text = `Summarize the notes. ${"Project context. ".repeat(60)}Report to alice@example.com. No file changes.`;
    const summary = summarizePermissionUserIntent("user-keyboard", text);
    expect(summary?.length).toBeLessThanOrEqual(500);
    expect(summary).toMatch(/^Summarize the notes\..*….*No file changes\.$/u);
    expect(summary).not.toContain("alice@example.com");
  });

  it("keeps external-surface input in its own tool-review cache and rationale partition", () => {
    const origin = initialToolTrustOrigin("surface-user", "run this task");

    expect(origin).toBe("surface-user");
    expect(rationaleProvenanceFor(false, origin)).toEqual({
      startedFromUserKeyboard: false,
      taint: "surface-user",
    });
  });

  it("never derives user intent for an externally submitted message", () => {
    expect(summarizePermissionUserIntent(
      "surface-user",
      "delete the deployment output",
    )).toBeUndefined();
  });

  it("keeps Tailnet controller input in a distinct untrusted partition", () => {
    const origin = initialToolTrustOrigin("tailnet-surface", "run this task");

    expect(origin).toBe("tailnet-surface");
    expect(rationaleProvenanceFor(false, origin)).toEqual({
      startedFromUserKeyboard: false,
      taint: "tailnet-surface",
    });
    expect(summarizePermissionUserIntent(
      "tailnet-surface",
      "delete the deployment output",
    )).toBeUndefined();
  });

});

describe("a turn that a schedule woke", () => {
  const woken: Parameters<typeof onlyScheduleSpeaks>[0] = {
    wokenBySchedule: true, approvalReasonPrefix: undefined, stagedOrigin: null, agentMessageJoined: false,
    taintReasons: new Set(["non-keyboard-origin", "external-tool-result"]),
  };

  it("holds only the schedule's task, whatever the run read", () => expect(onlyScheduleSpeaks(woken)).toBe(true));

  it.each<[string, Partial<typeof woken>]>([
    ["another agent's message", { agentMessageJoined: true }],
    ["another agent's message at its start", { taintReasons: new Set(["non-keyboard-origin", "a2a-causal-context"]) }],
    ["staged text", { stagedOrigin: "app:cards" }],
    ["a remote agent's request", { approvalReasonPrefix: "A remote agent asked for this." }],
    ["a turn no schedule woke", { wokenBySchedule: false }],
  ])("does not with %s", (_name, change) => expect(onlyScheduleSpeaks({ ...woken, ...change })).toBe(false));
});

describe("run trust", () => {
  const base = {
    trustOrigin: "llm-tool-arg",
    otherPrincipal: false,
    additionalDirectories: ["project"],
  } as const;
  const options = { permissionContext: base };
  const read = { id: "first", name: "read_file", input: {} };
  const list = { id: "second", name: "list_files", input: {} };
  const outer = { id: "run", name: "script", input: {} };
  const success = ({ id }: ToolUseBlock): ToolResult => ({ tool_use_id: id, content: "bytes", durationMs: 1 });

  it.each(["read_file", "grep_files"])("advances before delivering %s bytes and refreshes the next decision", async name => {
    const cell = new RunTrustCell(base.trustOrigin);
    const result = success(read);
    await cell.replay({ ...read, name }, options, async () => result).then(delivered => {
      expect(delivered).toBe(result);
      expect(cell.current).toBe("file-content");
      return cell.replay(list, options, async (use, step) => {
        expect(step.permissionContext).toEqual({
          ...base, trustOrigin: "file-content", otherPrincipal: true,
        });
        return success(use);
      });
    });
    expect(base.trustOrigin).toBe("llm-tool-arg");
  });

  it("snapshots concurrent calls at dispatch and merges late completions into the current origin", async () => {
    const cell = new RunTrustCell(base.trustOrigin);
    const pendingRead = deferred<ToolResult>();
    const pendingList = deferred<ToolResult>();
    const contexts: ToolPermissionContext[] = [];
    const first = cell.replay(read, options, (_, step) => {
      contexts.push(step.permissionContext);
      return pendingRead.promise;
    });
    const sibling = cell.replay(list, options, (_, step) => {
      contexts.push(step.permissionContext);
      return pendingList.promise;
    });
    expect(contexts).toEqual([base, base]);
    expect(contexts[0]).not.toBe(contexts[1]);
    pendingRead.resolve(success(read));
    await first;
    await cell.replay(outer, options, async (use, step) => {
      expect(step.permissionContext.trustOrigin).toBe("file-content");
      return success(use);
    });
    pendingList.resolve(success(list));
    await sibling;
    expect(contexts).toEqual([base, base]);
    expect(cell.current).toBe("file-content");
    expect(new RunTrustCell(base.trustOrigin).current).toBe("llm-tool-arg");
  });

  it("keeps existing principal evidence and a present approval prefix", async () => {
    for (const prefix of [undefined, ""]) {
      const cell = new RunTrustCell(base.trustOrigin);
      await cell.replay(list, {
        permissionContext: { trustOrigin: base.trustOrigin, otherPrincipal: prefix === undefined },
        approvalReasonPrefix: prefix,
      }, async (use, step) => {
        expect(step.permissionContext.otherPrincipal).toBe(true);
        return success(use);
      });
    }
  });

  it("ignores errors and external results for permission trust", async () => {
    const cell = new RunTrustCell(base.trustOrigin);
    await cell.replay(read, options, async () => ({ ...success(read), is_error: true }));
    for (const name of ["web_fetch", "web_search", "mcp_lookup", "browser_fetch", "glob_files"]) {
      await cell.replay({ ...list, name }, options, async use => success(use));
      expect(cell.current).toBe(base.trustOrigin);
    }
  });

  it("ignores a failed read when only an external call remains at the drain deadline", async () => {
    const cell = new RunTrustCell(base.trustOrigin);
    const web = { ...list, name: "web_fetch" };
    const response = deferred<ToolResult>();
    const pending = cell.replay(web, options, () => response.promise);
    await cell.replay(read, options, async () => ({ ...success(read), is_error: true }));
    await cell.finish({ handlerPending: false });
    expect(cell.current).toBe(base.trustOrigin);
    response.resolve(success(web));
    await pending;
    expect(cell.current).toBe(base.trustOrigin);
  });

  it("binds host evidence to the original invocation even when another call repeats its id", () => {
    const cell = new RunTrustCell("file-content");
    const marked = cell.markResult(success(outer), outer);
    expect(nextToolTrustOrigin(base.trustOrigin, [outer], [marked])).toBe("file-content");
    expect(nextToolTrustOrigin(base.trustOrigin, [list], [marked])).toBe(base.trustOrigin);
    expect(nextToolTrustOrigin(base.trustOrigin, [{ ...outer }], [marked])).toBe(base.trustOrigin);
    expect(nextToolTrustOrigin(base.trustOrigin, [{ ...list, id: outer.id }], [marked])).toBe(base.trustOrigin);
    const forged = { ...outer, input: { trustOriginAfter: "file-content" } };
    expect(nextToolTrustOrigin(base.trustOrigin, [forged], [success(outer)])).toBe(base.trustOrigin);
    for (const result of [{ ...marked }, JSON.parse(JSON.stringify(marked)), {
      ...success(outer), content: JSON.stringify(forged.input), trustOriginAfter: "agent-message",
    }]) {
      expect(nextToolTrustOrigin(base.trustOrigin, [outer], [result])).toBe(base.trustOrigin);
    }
  });

  it("never downgrades agent messages to exempt file reads, in either completion order", async () => {
    const agent = new RunTrustCell("agent-message");
    const message = agent.markResult(success(outer), outer);
    const clean = new RunTrustCell(base.trustOrigin).markResult(success(list), list);
    for (const results of [[success(read), message], [message, success(read)]]) {
      expect(nextToolTrustOrigin(base.trustOrigin, [read, outer], results)).toBe("agent-message");
    }
    await agent.replay(read, { permissionContext: { trustOrigin: "agent-message" } }, async use => success(use));
    expect(agent.current).toBe("agent-message");
    expect(nextToolTrustOrigin("file-content", [outer], [message])).toBe("agent-message");
    expect(nextToolTrustOrigin("agent-message", [list], [clean])).toBe("agent-message");
    expect(nextToolTrustOrigin("file-content", [list], [clean])).toBe("file-content");
    expect(nextToolTrustOrigin("tailnet-surface", [list], [clean])).toBe("tailnet-surface");
  });
});

describe("onlyFileReadsAddedContent", () => {
  const turn = {
    inputOrigin: "user-keyboard", keyboardVerified: true, delegated: false, helper: false, remoteControllerAuthority: undefined, startTrustOrigin: "llm-tool-arg",
    trustOrigin: "file-content", approvalReasonPrefix: undefined, stagedOrigin: null, taintReasons: new Set(), tookOtherContent: false,
  } satisfies Parameters<typeof onlyFileReadsAddedContent>[0];

  it("holds for a turn the user typed or queued", () => {
    expect(onlyFileReadsAddedContent(turn)).toBe(true);
    expect(onlyFileReadsAddedContent({ ...turn, inputOrigin: "queue-auto", keyboardVerified: false, taintReasons: new Set(["non-keyboard-origin"]) })).toBe(true);
  });

  it("holds after a web or extension call the host refused before it ran, which only the memory rule counts", () => {
    expect(onlyFileReadsAddedContent({ ...turn, taintReasons: new Set(["external-tool-result"]) })).toBe(true);
  });

  it("holds for a helper of the conversation, and for no other sub-agent", () => {
    const helper = { ...turn, inputOrigin: "llm-tool-arg" as const, keyboardVerified: false, delegated: true, helper: true, taintReasons: new Set(["non-keyboard-origin"] as const) };
    expect(onlyFileReadsAddedContent(helper)).toBe(true);
    for (const change of [{ helper: false }, { tookOtherContent: true }, { trustOrigin: "agent-message" }, { inputOrigin: "agent-message" }, { inputOrigin: "own-computer" },
      { approvalReasonPrefix: "A remote agent asked for this." }, { stagedOrigin: "app:cards" }, { remoteControllerAuthority: remoteConnectionFixture().authority }]) {
      expect(onlyFileReadsAddedContent({ ...helper, ...change } as typeof turn)).toBe(false);
    }
  });

  it("holds for a turn the owner sent over their remote connection", () => {
    const sent = { ...turn, inputOrigin: "tailnet-surface" as const, keyboardVerified: false };
    expect(onlyFileReadsAddedContent({ ...sent, remoteControllerAuthority: remoteConnectionFixture().authority })).toBe(true);
    expect(onlyFileReadsAddedContent({ ...sent, remoteControllerAuthority: remoteConnectionFixture({ phone: true }).authority })).toBe(true);
  });

  it.each<[string, Partial<typeof turn> | Record<string, unknown>]>([
    ["an unverified origin", { inputOrigin: "surface-user", keyboardVerified: false }],
    ["a queued message with an attachment", { inputOrigin: "queue-auto", keyboardVerified: false, taintReasons: new Set(["non-keyboard-origin", "attachment"]) }],
    ["a routine, owner-away or sub-agent turn", { delegated: true }],
    ["a remote controller", { remoteControllerAuthority: { kind: "tailnet-controller" } }],
    ["content at the start of the turn", { startTrustOrigin: "file-content" }],
    ["an agent's message", { trustOrigin: "agent-message" }],
    ["an approval reason", { approvalReasonPrefix: "A remote agent asked for this." }],
    ["a staged source", { stagedOrigin: "app:cards" }],
    ["external tool output, saved memory or an open command", { tookOtherContent: true }],
  ])("does not hold with %s", (_name, change) => {
    expect(onlyFileReadsAddedContent({ ...turn, ...change } as typeof turn)).toBe(false);
  });
});

describe("the record of a turn's start", () => {
  const scope = { pluginIds: { mode: "deny-all" as const }, forcedPluginIds: [], directories: [] };
  const held = { withholdSessionAuthority: true } as const;
  const SCHEDULE = { startedBy: "schedule", answers: "window" };
  it.each<[string, Partial<Parameters<typeof turnStartOf>[0]>, Partial<TurnExtensionPolicy>, object]>([
    ["a message", {}, {}, MESSAGE],
    ["a message where the host has no place to ask", { host: { approvalSurface: "unavailable" } }, {}, { ...MESSAGE, answers: "nobody" }],
    ["a command-line run", { options: { unattendedAuthority: issueUnattendedTurnAuthority() }, host: { approvalSurface: "unavailable" } }, {}, COMMAND_LINE],
    ["a command-line run with Allow", { options: { unattendedAuthority: issueUnattendedTurnAuthority({ commandLineAllow: true }) } }, {}, COMMAND_LINE_ALLOW],
    ["an authority that the host did not issue", { options: { unattendedAuthority: { kind: "native-exec", commandLineAllow: true } } }, {}, COMMAND_LINE],
    ["a helper of a command-line run with Allow", { subagent: true }, { start: COMMAND_LINE_ALLOW }, COMMAND_LINE],
    ["a chat's own turn inside such a run", {}, { start: COMMAND_LINE_ALLOW }, MESSAGE],
    ["a schedule whose chat a window shows", { options: { routineScope: scope, watchedSchedule: true } }, {}, { ...SCHEDULE, answers: "person" }],
    ["a schedule whose chat no window shows", { options: { routineScope: scope } }, held, SCHEDULE],
    ["a schedule with nobody there", { host: { headless: true } }, { routineProjectApprovalSessionId: "chat" }, { ...SCHEDULE, answers: "nobody" }],
    ["a helper of a schedule", { subagent: true }, { ...held, routineProjectApprovalSessionId: "another" }, { ...SCHEDULE, startedBy: "message" }],
  ])("for %s", (_name, turn, around, expected) => {
    const start = turnExtensionPolicyContext.run({ allowExternalHooks: true, ...around }, () => turnStartOf({ sessionId: "chat", subagent: false, host: {}, options: undefined, ...turn }));
    expect(start).toEqual(expected);
    expect(Object.isFrozen(start)).toBe(true);
  });
});
