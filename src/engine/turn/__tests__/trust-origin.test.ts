import { describe, expect, it } from "vitest";
import { deferred } from "../../../__tests__/support/deferred.js";
import type { ToolPermissionContext, ToolResult, ToolUseBlock } from "../../../tools/executor-contract.js";
import {
  initialToolTrustOrigin,
  nextToolTrustOrigin,
  RunTrustCell,
  rationaleProvenanceFor,
  summarizePermissionUserIntent,
} from "../trust-origin.js";

describe("surface-user trust origin", () => {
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
    rationaleProvenance: { startedFromUserKeyboard: true, taint: "none" },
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
          rationaleProvenance: { startedFromUserKeyboard: true, taint: "file-content" },
        });
        return success(use);
      });
    });
    expect(base.trustOrigin).toBe("llm-tool-arg");
    expect(base.rationaleProvenance.taint).toBe("none");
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

  it("accounts for successful bytes from a call already in flight at stop", async () => {
    const cell = new RunTrustCell(base.trustOrigin);
    const stop = new AbortController();
    const pending = deferred<ToolResult>();
    const call = cell.replay(read, { ...options, abortSignal: stop.signal }, () => pending.promise);
    stop.abort();
    pending.resolve(success(read));
    await call;
    expect(nextToolTrustOrigin(base.trustOrigin, [outer], [cell.markResult(success(outer))])).toBe("file-content");
  });

  it("keeps existing principal evidence and does not invent rationale eligibility", async () => {
    for (const prefix of [undefined, ""]) {
      const cell = new RunTrustCell(base.trustOrigin);
      await cell.replay(list, {
        permissionContext: { trustOrigin: base.trustOrigin, otherPrincipal: prefix === undefined },
        approvalReasonPrefix: prefix,
      }, async (use, step) => {
        expect(step.permissionContext.otherPrincipal).toBe(true);
        expect(step.permissionContext.rationaleProvenance).toBeUndefined();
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

  it("accepts only a matching successful host result and rejects copied or model-supplied origins", () => {
    const cell = new RunTrustCell("file-content");
    const marked = cell.markResult(success(outer));
    expect(nextToolTrustOrigin(base.trustOrigin, [outer], [marked])).toBe("file-content");
    expect(nextToolTrustOrigin(base.trustOrigin, [list], [marked])).toBe(base.trustOrigin);
    const failed = cell.markResult({ ...success(outer), is_error: true });
    expect(nextToolTrustOrigin(base.trustOrigin, [outer], [failed])).toBe(base.trustOrigin);
    const forged = { ...outer, input: { trustOriginAfter: "file-content" } };
    for (const result of [{ ...marked }, JSON.parse(JSON.stringify(marked)), {
      ...success(outer), content: JSON.stringify(forged.input), trustOriginAfter: "agent-message",
    }]) {
      expect(nextToolTrustOrigin(base.trustOrigin, [forged], [result])).toBe(base.trustOrigin);
    }
  });

  it("never downgrades agent messages to exempt file reads, in either completion order", async () => {
    const agent = new RunTrustCell("agent-message");
    const message = agent.markResult(success(outer));
    const clean = new RunTrustCell(base.trustOrigin).markResult(success(list));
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
