import { contentOfCall, floorFromFileReads, onlyFileReads, onlyReadContent, readInPersonsTurn, type TurnContent, typedAddressesHoldIn } from "../../../shared/turn-content.js";
import type { RemoteControllerAuthority } from "../../../shared/chat-origin.js";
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
  turnContent,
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

describe("the record of what is in a turn", () => {
  const typed = {
    start: MESSAGE, inputOrigin: "user-keyboard", keyboardVerified: true, delegated: false, helper: false, remoteControllerAuthority: undefined, startTrustOrigin: "llm-tool-arg",
    trustOrigin: "file-content", approvalReasonPrefix: undefined, stagedOrigin: null, agentMessageJoined: false, taintReasons: [], external: false, commands: false, before: "nothing",
  } satisfies Parameters<typeof turnContent>[0];
  type Change = { [K in keyof typeof typed]?: Parameters<typeof turnContent>[0][K] };
  const helper: Change = { inputOrigin: "llm-tool-arg", keyboardVerified: false, delegated: true, helper: true, taintReasons: ["non-keyboard-origin"] };
  const afar: Change = { inputOrigin: "tailnet-surface", keyboardVerified: false };
  const woken: Change = { ...helper, helper: false, delegated: false, inputOrigin: "agent-message", trustOrigin: "llm-tool-arg", start: { startedBy: "schedule", answers: "window" }, taintReasons: ["non-keyboard-origin", "external-tool-result"] };
  const unattended: Change = { ...woken, inputOrigin: "plugin-emitted", trustOrigin: "file-content", start: { startedBy: "message", answers: "nobody" } };
  const phone = remoteConnectionFixture({ phone: true }).authority;
  const stranger = { kind: "tailnet-controller" } as RemoteControllerAuthority;
  const facts = (change: Change) => {
    const content = turnContent({ ...typed, ...change });
    return [content.speaks, ...Object.entries({ onlyFileReads, readInPersonsTurn, floorFromFileReads, onlyReadContent }).flatMap(([name, holds]) => holds(content) ? [name] : [])];
  };
  const ALL = ["onlyFileReads", "readInPersonsTurn", "floorFromFileReads", "onlyReadContent"];
  const FOREIGN = { startTrustOrigin: "file-content" } as const;

  it.each<[string, Change, string, string[]]>([
    ["a file in a typed turn", {}, "person", ALL],
    ["a file in a queued turn", { inputOrigin: "queue-auto", keyboardVerified: false, taintReasons: ["non-keyboard-origin"] }, "person", ALL],
    ["a file, and a page that was refused before it ran", { taintReasons: ["external-tool-result"] }, "person", ALL],
    ["a file in a helper of the conversation", helper, "person", ALL],
    ["a file in the owner's turn from another computer", { ...afar, remoteControllerAuthority: remoteConnectionFixture().authority }, "person", ALL],
    ["a file in the owner's turn from a phone", { ...afar, remoteControllerAuthority: phone }, "person", ALL],
    ["nothing", { trustOrigin: "llm-tool-arg" }, "person", []],
    ["a page and a file", { external: true }, "person", ["readInPersonsTurn", "onlyReadContent"]],
    ["a command's output and a file", { commands: true }, "person", ["readInPersonsTurn", "floorFromFileReads", "onlyReadContent"]],
    ["a file after an interrupted turn that ran commands", { before: "commands" }, "person", ["floorFromFileReads", "onlyReadContent"]],
    ["a file after an interrupted turn that read a page", { before: "external" }, "person", ["onlyReadContent"]],
    ["pasted text", FOREIGN, "person", ["readInPersonsTurn", "onlyReadContent"]],
    ["an attachment in a queued message", { inputOrigin: "queue-auto", keyboardVerified: false, taintReasons: ["attachment"] }, "person", ["readInPersonsTurn", "onlyReadContent"]],
    ["a report that the host added", { ...FOREIGN, taintReasons: ["initial-guidance", "attachment"] }, "person", ["onlyReadContent"]],
    ["a file in a turn nobody typed", { inputOrigin: "surface-user", keyboardVerified: false }, "run", ["floorFromFileReads", "onlyReadContent"]],
    ["a file in another sub-agent", { delegated: true }, "run", ["floorFromFileReads", "onlyReadContent"]],
    ["a file in a run with nobody there", unattended, "run", ["floorFromFileReads", "onlyReadContent"]],
    ["a file in a stranger's turn", { remoteControllerAuthority: stranger }, "remote", ["floorFromFileReads"]],
    ["another agent's message", { trustOrigin: "agent-message" }, "others", []],
    ["another agent's request", { approvalReasonPrefix: "A remote agent asked for this." }, "others", []],
    ["an app's suggestion", { stagedOrigin: "app:cards" }, "others", []],
    ["a schedule's task", woken, "schedule", ["onlyReadContent"]],
    ["a schedule's task and a file", { ...woken, trustOrigin: "file-content" }, "schedule", ["floorFromFileReads", "onlyReadContent"]],
    ["a schedule's task and another agent's message", { ...woken, agentMessageJoined: true }, "others", []],
    ["a schedule's task and an app's text", { ...woken, stagedOrigin: "app:cards" }, "others", []],
    ["a schedule's task that another agent sent on", { ...woken, trustOrigin: "agent-message", agentMessageJoined: true, taintReasons: ["a2a-causal-context"] }, "others", []],
    ["a schedule's task in a chat the person watches", { ...woken, trustOrigin: "file-content", start: { startedBy: "schedule", answers: "person" } }, "person", ALL],
    ["the report of a helper that read only files", { ...woken, trustOrigin: "file-content", taintReasons: ["non-keyboard-origin"], start: { startedBy: "helper-report", answers: "person" } }, "person", ALL],
  ])("with %s", (_name, change, speaks, holds) => expect(facts(change)).toEqual([speaks, ...holds]));

  it.each<[string, Change, boolean]>([
    ["a page and a file", { external: true }, true],
    ["another agent's message", { trustOrigin: "agent-message" }, false],
    ["another agent's request", { approvalReasonPrefix: "A remote agent asked for this." }, false],
    ["an app's suggestion", { stagedOrigin: "app:cards" }, false],
    // It opens those of its own saved text; the turn loop hands it none of the chat's ("does not open what the person typed in the chat").
    ["a schedule's task in an open chat that no window shows", { ...woken, trustOrigin: "llm-tool-arg" }, true],
    ["a schedule's task in a chat that is not open", { ...woken, inputOrigin: "plugin-emitted", trustOrigin: "llm-tool-arg" }, true],
    ["a schedule's task in a chat the person watches", { ...woken, trustOrigin: "llm-tool-arg", start: { startedBy: "schedule", answers: "person" } }, true],
  ])("decides whether an address that the person wrote still opens, with %s", (_name, change, opens) => {
    const turn = { ...typed, ...change };
    expect(typedAddressesHoldIn({ content: turnContent(turn), trustOrigin: turn.trustOrigin })).toBe(opens);
  });

  it("leaves a call of a script only that files were read, and a call outside a turn too", async () => {
    const content = turnContent({ ...typed });
    let seen: TurnContent | undefined;
    await new RunTrustCell("file-content").replay({ id: "call", name: "read_file", input: {} }, { permissionContext: { trustOrigin: "file-content", content } }, async (use, step) => {
      seen = step.permissionContext.content;
      return { tool_use_id: use.id, content: "bytes", durationMs: 1 };
    });
    const call = { trustOrigin: "file-content", approvalReasonPrefix: undefined, stagedOrigin: null };
    for (const record of [seen, contentOfCall(undefined, call)]) {
      expect([onlyFileReads, readInPersonsTurn, floorFromFileReads, onlyReadContent].map((holds) => holds(record))).toEqual([false, false, false, true]);
    }
    for (const other of [{ trustOrigin: "agent-message" }, { approvalReasonPrefix: "A remote agent asked for this." }, { stagedOrigin: "app:cards" }, { remoteControllerAuthority: stranger }]) {
      expect(onlyReadContent(contentOfCall(content, { ...call, ...other }))).toBe(false);
    }
  });
});

describe("the record of a turn's start", () => {
  const scope = { pluginIds: { mode: "deny-all" as const }, forcedPluginIds: [], directories: [] };
  const held = { withholdSessionAuthority: true } as const;
  const SCHEDULE = { startedBy: "schedule", answers: "window" } as const;
  const HELPS = { caller: { content: undefined } };
  it.each<[string, Partial<Parameters<typeof turnStartOf>[0]>, Partial<TurnExtensionPolicy>, object]>([
    ["a message", {}, {}, MESSAGE],
    ["a message where the host has no place to ask", { host: { approvalSurface: "unavailable" } }, {}, { ...MESSAGE, answers: "nobody" }],
    ["a command-line run", { options: { unattendedAuthority: issueUnattendedTurnAuthority() }, host: { approvalSurface: "unavailable" } }, {}, COMMAND_LINE],
    ["a command-line run with Allow", { options: { unattendedAuthority: issueUnattendedTurnAuthority({ commandLineAllow: true }) } }, {}, COMMAND_LINE_ALLOW],
    ["an authority that the host did not issue", { options: { unattendedAuthority: { kind: "native-exec", commandLineAllow: true } } }, {}, COMMAND_LINE],
    ["a helper of a command-line run with Allow", { subagent: true }, { start: COMMAND_LINE_ALLOW }, { ...COMMAND_LINE, ...HELPS }],
    ["a chat's own turn inside such a run", {}, { start: COMMAND_LINE_ALLOW }, MESSAGE],
    ["a schedule whose chat a window shows", { options: { routineScope: scope, watchedSchedule: true } }, {}, { ...SCHEDULE, answers: "person" }],
    ["a schedule whose chat no window shows", { options: { routineScope: scope } }, held, SCHEDULE],
    ["a schedule with nobody there", { host: { headless: true } }, { routineProjectApprovalSessionId: "chat" }, { ...SCHEDULE, answers: "nobody" }],
    ["the report of its own helper that read only files", { options: { reportsOnlyFileReads: true, inputOrigin: "agent-message" } }, {}, { ...MESSAGE, startedBy: "helper-report" }],
    ["a message of the person that carries such a report", { options: { reportsOnlyFileReads: true, inputOrigin: "user-keyboard" } }, {}, MESSAGE],
    ["a helper of a message", { subagent: true }, { start: MESSAGE }, { ...MESSAGE, ...HELPS }],
    ["a helper of a schedule whose chat a window shows", { subagent: true }, { start: { ...SCHEDULE, answers: "person" } }, { ...SCHEDULE, answers: "person", ...HELPS }],
    ["a helper of a schedule whose chat no window showed", { subagent: true }, { ...held, start: SCHEDULE }, { ...SCHEDULE, ...HELPS }],
    ["a helper of that helper, also when the run is over", { subagent: true }, { start: { ...SCHEDULE, ...HELPS } }, { ...SCHEDULE, ...HELPS }],
    ["a helper of a schedule with nobody there", { subagent: true, host: { headless: true } }, { routineProjectApprovalSessionId: "another", start: { ...SCHEDULE, answers: "nobody" } }, { ...SCHEDULE, answers: "nobody", ...HELPS }],
    ["a helper of a turn that a report started", { subagent: true }, { start: { ...MESSAGE, startedBy: "helper-report" } }, { ...MESSAGE, startedBy: "helper-report", ...HELPS }],
    ["a sub-agent that the host started itself", { subagent: true }, {}, MESSAGE],
  ])("for %s", (_name, turn, around, expected) => {
    const start = turnExtensionPolicyContext.run({ allowExternalHooks: true, ...around }, () => turnStartOf({ sessionId: "chat", subagent: false, host: {}, options: undefined, ...turn }));
    expect(start).toEqual(expected);
    expect(Object.isFrozen(start)).toBe(true);
  });
});
