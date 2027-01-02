import { testSurface } from "../../__tests__/support/approval-surface.js";
import { trackInvocationCorrelations, collectPermissionEvents } from "../../__tests__/support/permission-events.js";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { applyUnansweredCardCloseMinutes, DEFAULT_UNANSWERED_CARD_CLOSE_MINUTES } from "../../shared/unanswered-card-close.js";
import { existsSync, mkdirSync, mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { cleanupTmpDir } from "../../__tests__/support/tmp-dir-teardown.js";
import { makeMockWebContents } from "../../__tests__/test-helpers.js";
import { getLocale, setLocale, type Locale } from "../../i18n/index.js";
import {
  ApprovalGate,
  IPC_APPROVAL_REQUEST,
  type ApprovalRequest,
} from "../../permissions/approval-gate.js";
import { PermissionManager } from "../../permissions/permission-manager.js";
import { HostExitAbortError } from "../../shared/host-exit-abort.js";
import { TOOL_TIMEOUT_POLICY } from "../../shared/tool-timeout-policy.js";
import { ToolExecutor } from "../executor.js";
import { ToolRegistry } from "../registry.js";
import { makeWriteProbeTool } from "./approval-memory-test-fixtures.js";
import { userPermissionContext } from "./tool-context-fixture.js";

const invocationCorrelationId = trackInvocationCorrelations();

describe("tool approval expiration attribution", () => {
  // These rows were written for cards that close after five minutes; that is now one choice of the person's setting.
  let root: string;
  let workspace: string;
  let previousHome: string | undefined;
  let previousLocale: Locale;
  let logs: ReturnType<typeof collectPermissionEvents>;
  let gate: ApprovalGate | undefined;

  beforeEach(async () => {
    applyUnansweredCardCloseMinutes(5);
    root = mkdtempSync(join(tmpdir(), "averoval-expiry-"));
    workspace = join(root, "workspace");
    mkdirSync(workspace);
    previousHome = process.env.AVE_HOME;
    process.env.AVE_HOME = join(root, "host-home");
    previousLocale = getLocale();
    setLocale("en");
    logs = collectPermissionEvents();

  });

  afterEach(async () => { applyUnansweredCardCloseMinutes(DEFAULT_UNANSWERED_CARD_CLOSE_MINUTES);
    logs.restore();
    gate?.disposeAll();
    gate = undefined;
    vi.useRealTimers();

    setLocale(previousLocale);
    if (previousHome === undefined) delete process.env.AVE_HOME;
    else process.env.AVE_HOME = previousHome;
    await cleanupTmpDir(root);
  });

  function start(kind: "tool" | "directory", signal?: AbortSignal) {
    const execute = vi.fn(async () => "wrote");
    const registry = new ToolRegistry();
    registry.register(makeWriteProbeTool(execute));
    const manager = new PermissionManager(join(root, "permissions.json"));
    const wc = makeMockWebContents();
    let resolveSent!: (request: ApprovalRequest) => void;
    const sent = new Promise<ApprovalRequest>((resolve) => { resolveSent = resolve; });
    wc.send.mockImplementation((channel: string, request: ApprovalRequest) => {
      if (channel === IPC_APPROVAL_REQUEST) resolveSent(request);
    });
    // Use real host-issued approval provenance; advance only wall time.
    gate = new ApprovalGate(testSurface(wc), undefined, undefined);
    const executor = new ToolExecutor(
      registry, undefined, manager, undefined, gate, undefined,
    );
    const result = executor.executeAll([
      {
        id: "approval-expiry-call",
        name: "write_probe",
        input: { path: join(kind === "tool" ? workspace : root, "notes.txt") },
      },
    ], {
      sessionId: "approval-expiry-session",
      executionCwd: workspace,
      ...(signal ? { abortSignal: signal } : {}),
      permissionContext: userPermissionContext({ additionalDirectories: [workspace] }),
    });
    return { execute, sent, result };
  }

  function permissions() {
    return logs.events.filter((event) => event.event === "permission_decision" && event.correlationId === invocationCorrelationId("approval-expiry-call"));
  }

  it.each([
    { kind: "tool", locale: "en", marker: "Approval expired" },
    { kind: "tool", locale: "ko", marker: "승인 대기 시간 만료" },
    { kind: "directory", locale: "en", marker: "Approval expired" },
    { kind: "directory", locale: "ko", marker: "승인 대기 시간 만료" },
  ] as const)("reports $kind expiration in $locale without claiming a user refusal", async ({ kind, locale, marker }) => {
    setLocale(locale);
    vi.useFakeTimers({ toFake: ["Date", "setTimeout", "clearTimeout"] });
    const run = start(kind);
    const request = await run.sent;
    expect(request.kind ?? "tool").toBe(kind === "directory" ? "out-of-allowed-dir" : "tool");
    expect(gate?.pendingCount).toBe(1);
    expect(run.execute).not.toHaveBeenCalled();

    await vi.advanceTimersByTimeAsync(TOOL_TIMEOUT_POLICY.approvalGateUserWaitMs - 1);
    expect(gate?.pendingCount).toBe(1);
    expect(run.execute).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(1);
    const [result] = await run.result;

    expect(result.is_error).toBe(true);
    expect(result.content).toContain(marker);
    expect(result.content).not.toMatch(/user denied|사용자가.*거부/);
    expect(run.execute).not.toHaveBeenCalled();
    expect(gate?.pendingCount).toBe(0);
    // An expired approval cannot be reused to authorize a late execution.
    expect(gate?.resolve(request.id, {
      requestId: request.id, choice: "allow-once", nonce: request.nonce, hmac: request.hmac,
    })).toBeNull();

    const denied = permissions().find((entry) => entry.decision === "deny");
    expect(denied).toMatchObject({
      decision: "deny",
      // No one answered: the host ended the approval.
      trustOrigin: "unknown",
    });
    expect(logs.events).toContainEqual(expect.objectContaining({ event: "approval_timeout", requestId: request.id }));
    expect(existsSync(join(root, "permissions.json"))).toBe(false);
  });

  it.each(["tool", "directory"] as const)("attributes a rejected %s approval receipt to the host", async (kind) => {
    const run = start(kind);
    const request = await run.sent;
    gate?.resolve(request.id, {
      requestId: request.id, choice: "allow-once", nonce: request.nonce, hmac: "invalid-receipt",
    });
    const [result] = await run.result;
    expect(result.is_error).toBe(true);
    expect(result.content).toContain("Approval blocked by host");
    expect(result.content).not.toMatch(/user denied|사용자가.*거부/);
    expect(run.execute).not.toHaveBeenCalled();
    expect(permissions().find((entry) => entry.decision === "deny")).toMatchObject({
      trustOrigin: "unknown",
    });
  });

  it.each(["tool", "directory"] as const)("retains an actual user denial of the %s request", async (kind) => {
    const run = start(kind);
    const request = await run.sent;
    expect(gate?.resolve(request.id, {
      requestId: request.id, choice: "deny-once", nonce: request.nonce, hmac: request.hmac,
    })?.choice).toBe("deny-once");
    const [result] = await run.result;
    expect(result.is_error).toBe(true);
    expect(result.content).not.toContain("Approval expired");
    expect(run.execute).not.toHaveBeenCalled();
    if (kind === "tool") expect(result.content).toContain("user denied execution");
    expect(JSON.stringify(permissions())).not.toContain("approval request expired");
    expect(permissions().find((entry) => entry.decision === "deny")).toMatchObject({ trustOrigin: "user-keyboard" });
  });

  it.each(["tool", "directory"] as const)("keeps an answered %s denial as the user's when the quit lands before the executor resumes", async (kind) => {
    const quit = new AbortController();
    const run = start(kind, quit.signal);
    const request = await run.sent;
    // The person's answer settles the gate; the quit lands before the awaiting executor runs again.
    expect(gate?.resolve(request.id, {
      requestId: request.id, choice: "deny-once", nonce: request.nonce, hmac: request.hmac,
    })?.choice).toBe("deny-once");
    quit.abort(new HostExitAbortError());
    const [result] = await run.result;
    expect(result.is_error).toBe(true);
    expect(run.execute).not.toHaveBeenCalled();
    const denied = permissions().filter((entry) => entry.decision === "deny");
    expect(denied).toEqual([expect.objectContaining({ trustOrigin: "user-keyboard" })]);
    expect(JSON.stringify(denied)).not.toContain("host-shutdown");
  });

  it.each(["tool", "directory"] as const)("records a parked %s approval the quit cancels as the host's", async (kind) => {
    const quit = new AbortController();
    const run = start(kind, quit.signal);
    await run.sent;
    quit.abort(new HostExitAbortError());
    const [result] = await run.result;
    expect(result.is_error).toBe(true);
    expect(run.execute).not.toHaveBeenCalled();
    expect(permissions().filter((entry) => entry.decision === "deny")).toEqual([expect.objectContaining({
      terminationReason: "host-shutdown",
      trustOrigin: "unknown",
    })]);
  });

  it("executes once after a real allow-once decision", async () => {
    const run = start("tool");
    const request = await run.sent;
    expect(gate?.resolve(request.id, {
      requestId: request.id, choice: "allow-once", nonce: request.nonce, hmac: request.hmac,
    })?.choice).toBe("allow-once");
    const [result] = await run.result;
    expect(result.is_error).not.toBe(true);
    expect(result.content).toBe("wrote");
    expect(run.execute).toHaveBeenCalledTimes(1);
    expect(gate?.pendingCount).toBe(0);
  });

  it("retains turn cancellation instead of reporting expiration", async () => {
    const turn = new AbortController();
    const run = start("tool", turn.signal);
    await run.sent;
    turn.abort(new Error("user cancelled turn"));
    const [result] = await run.result;
    expect(result.is_error).toBe(true);
    expect(result.content).toMatch(/cancel/i);
    expect(result.tool_use_id).toBe("approval-expiry-call");
    const decisions = logs.events.filter((entry) => entry.event === "permission_decision" && entry.tool === "write_probe");
    expect(decisions).toEqual([
      expect.objectContaining({ decision: "ask", correlationId: expect.stringMatching(/^[a-p]{32}$/) }),
      expect.objectContaining({ decision: "deny", terminalKind: "cancelled", correlationId: decisions[0]?.correlationId }),
    ]);
    expect(JSON.stringify(decisions)).not.toContain(result.tool_use_id);
    expect(result.content).not.toContain("Approval expired");
    expect(run.execute).not.toHaveBeenCalled();
    expect(gate?.pendingCount).toBe(0);
  });
});
