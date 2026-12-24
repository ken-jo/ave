import { realpathSync } from "node:fs";
import { join } from "node:path";
import { afterEach, expect, it, vi } from "vitest";
import type { ToolTrustOrigin } from "../../tools/types.js";
import { PermissionManager } from "../permission-manager.js";
import { remoteConnectionFixture } from "../../__tests__/support/remote-connection.js";
import { PermissionTestResources } from "./test-resources.js";

const broker = vi.hoisted(() => ({ id: "a".repeat(64) }));
vi.mock("../../workload/runtime.js", async original => ({
  ...await original<typeof import("../../workload/runtime.js")>(),
  getActiveWorkloadBrokerProjection: () => ({ workload: { id: broker.id, home: "/home/alice" } }),
}));

const resources = new PermissionTestResources();
afterEach(async () => { await resources.cleanup(); });

it.each(["guest directory", "workload"] as const)("asks when the broker %s changes", changed => {
  broker.id = "a".repeat(64);
  const cwd = realpathSync.native(resources.makeTmpDir("ave-shell-conversation-"));
  const manager = new PermissionManager(join(cwd, "permissions.json"));
  // A destructive command stays outside containment in every mode, so the conversation grant decides it.
  manager.setMode("strict");
  const sessionId = "broker-shell-session";
  const check = (guestCwd: string) => manager.checkDetailed("bash", "builtin", "shell", null, {
    sessionId,
    trustOrigin: "user-keyboard",
    ruleSubject: { kind: "shell", dialect: "bash", command: "rm -r output", cwd },
    shellExecution: { runsSandboxed: true },
    disposableShellRoute: true,
    disposableSubstrate: { authority: "workload-broker", id: broker.id },
    guestCwd,
  });
  const ask = check("/app");
  expect(ask).toMatchObject({ decision: "ask", reasonCode: "shell-approval" });
  const subject = ask.pipelineRequest?.shellConversationSubject;
  if (subject === undefined) throw new Error("Expected an eligible conversation grant");
  manager.addShellConversationGrant(sessionId, subject);
  expect(check("/app")).toMatchObject({ decision: "allow", reasonCode: "shell-conversation-allow" });

  if (changed === "workload") broker.id = "b".repeat(64);
  expect(check(changed === "guest directory" ? "/workspace" : "/app"))
    .toMatchObject({ decision: "ask", reasonCode: "shell-approval" });
});

it("holds a conversation allow given over a remote connection for that connection only", () => {
  const cwd = realpathSync.native(resources.makeTmpDir("ave-shell-conversation-"));
  const manager = new PermissionManager(join(cwd, "permissions.json"));
  manager.setMode("strict");
  const [laptop, later, phone] = [remoteConnectionFixture(), remoteConnectionFixture({ share: "later" }), remoteConnectionFixture({ phone: true })];
  const check = (connection?: ReturnType<typeof remoteConnectionFixture>, { command = "node build.js", trustOrigin = "llm-tool-arg" as ToolTrustOrigin } = {}) =>
    manager.checkDetailed("bash", "builtin", "shell", null, {
      sessionId: "opened-from-afar", trustOrigin, ruleSubject: { kind: "shell", dialect: "bash", command, cwd }, approvedRoots: [cwd],
      shellExecution: { runsSandboxed: false, environmentSnapshot: {} },
      ...(connection && { remoteControllerAuthority: connection.in("opened-from-afar") }),
    });
  const subject = check(laptop).pipelineRequest?.shellConversationSubject;
  if (subject === undefined) throw new Error("Expected an eligible conversation grant");
  manager.addShellConversationGrant("opened-from-afar", subject, laptop.authority);
  expect(check(laptop)).toMatchObject({ decision: "allow", reasonCode: "shell-conversation-allow" });
  for (const [who, asked] of Object.entries({
    office: check(), later: check(later), phone: check(phone), command: check(laptop, { command: "node other.js" }),
    web: check(laptop, { trustOrigin: "file-content" }), agent: check(laptop, { trustOrigin: "agent-message" }),
  })) expect(asked.decision, who).toBe("ask");
  // What runs without any card stays with a person at this computer.
  expect(check(undefined, { command: "pwd" }).pipelineRequest?.inProjectReadOnly).toBe(true);
  expect(check(laptop, { command: "pwd" }).pipelineRequest?.inProjectReadOnly).toBeUndefined();
  manager.endSession("opened-from-afar");
  expect(check(laptop).decision).toBe("ask");
});
