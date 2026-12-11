import { realpathSync } from "node:fs";
import { join } from "node:path";
import { afterEach, expect, it, vi } from "vitest";
import { PermissionManager } from "../permission-manager.js";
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
