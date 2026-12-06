// @vitest-environment jsdom
import "../../../../../test/renderer/setup.js";
import "../../../../__tests__/vitest-approval-presentation.js";
import { render, within } from "@testing-library/react";
import { mkdtempSync, realpathSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, posix } from "node:path";
import { afterEach, expect, it, onTestFinished, vi } from "vitest";
import { cardGate, defined, probe } from "../../../../__tests__/support/forced-shell-card.js";
import { setProcessPlatform } from "../../../../__tests__/support/process-platform.js";
import { withSourceHostResources } from "../../../../__tests__/support/source-host-resources.js";
import { captureTerminalCommands } from "../../../../__tests__/support/terminal-observation.js";
import { cleanupTmpDir } from "../../../../__tests__/support/tmp-dir-teardown.js";
import { t } from "../../../../i18n/runtime.js";
import { RULE_PROVENANCE } from "../../../../permissions/decision-provenance.js";
import { PermissionManager } from "../../../../permissions/permission-manager.js";
import {
  __resetActiveSandboxCapabilityForTest,
  __resetSandboxRequestedAtBootForTest,
  setActiveSandboxCapability,
  setContainerShellSubstrate,
  setShellSandboxRequestedAtBoot,
} from "../../../../permissions/sandbox-capability.js";
import { commandRouteLabel } from "../../../../shared/shell-execution-environment.js";
import { runWithAgentObservationTurn } from "../../../../tools/agent-observation-context.js";
import { beginShellCommandObservation } from "../../../../tools/agent-terminal-observation.js";
import { ToolExecutor } from "../../../../tools/executor.js";
import { ToolRegistry } from "../../../../tools/registry.js";
import { BashTool } from "../../../../tools/shell-tools.js";
import { TerminalObservationCommands } from "../TerminalObservationContent.js";
import { renderApproval } from "./support/render-approval.js";

const broker = vi.hoisted(() => ({
  active: false,
  capability: Object.freeze({
    version: "brokered-workload-capability/v1",
    workload: Object.freeze({
      id: "1".repeat(64), generation: "route-parity", boundaryFingerprint: "2".repeat(64),
      imageDigest: `sha256:${"3".repeat(64)}`, cwd: "/app", home: "/home/ave", platform: "linux",
    }),
    expiresAt: "2099-01-01T00:00:00.000Z",
    allowedOperations: Object.freeze(["shell.run"]),
  }),
  execute: vi.fn(),
}));

vi.mock("../../../../workload/runtime.js", async original => ({
  ...await original<typeof import("../../../../workload/runtime.js")>(),
  isWorkloadBrokerActive: () => broker.active,
  getActiveWorkloadBrokerProjection: () => broker.active ? broker.capability : undefined,
  acquireBrokeredWorkloadCapability: async () => broker.capability,
  resolveBrokeredWorkloadPath: (_capability: unknown, input: string) => posix.resolve(broker.capability.workload.cwd, input),
  isIssuedActiveBrokeredWorkloadCapability: (value: unknown) => broker.active && value === broker.capability,
  executeBrokeredWorkloadRequest: broker.execute,
}));

vi.mock("../../../../lib/shell-resolver.js", async original => ({
  ...await original<typeof import("../../../../lib/shell-resolver.js")>(),
  resolveShell: () => ({ cmd: "/bin/bash", shellArgs: (script: string) => ["-c", script] }),
  getBashCapabilities: () => ({ unicodeEscapes: true, prefixAssignmentRhs: "incoming" }),
}));

const ORIGINAL_PLATFORM = process.platform;
const EXPLICIT_HOST = { kind: "host", reason: "explicit-host" } as const;

withSourceHostResources();

afterEach(() => {
  setProcessPlatform(ORIGINAL_PLATFORM);
  setContainerShellSubstrate("darwin", { state: "unavailable", reason: "shell-start-failed" });
  __resetActiveSandboxCapabilityForTest();
  __resetSandboxRequestedAtBootForTest();
  broker.execute.mockReset();
});

it.each([
  { name: "contained", route: { kind: "contained", backend: "seatbelt" } },
  { name: "explicit host", route: EXPLICIT_HOST },
  { name: "conversation host", route: { kind: "host", reason: "conversation-off" } },
  { name: "sandbox off", route: { kind: "host", reason: "sandbox-off" } },
  { name: "disposable guest", route: { kind: "disposable", authority: "workload-broker" } },
  { name: "card deny", route: EXPLICIT_HOST, refusal: "denied" },
  { name: "card cancel", route: EXPLICIT_HOST, refusal: "cancelled-before-start" },
] as const)("renders the same issued route on the card and command block for $name", async scenario => {
  const { name, route } = scenario;
  const refusal = "refusal" in scenario ? scenario.refusal : undefined;
  const cwd = realpathSync(mkdtempSync(join(tmpdir(), "ave-route-parity-")));
  onTestFinished(() => cleanupTmpDir(cwd));
  setProcessPlatform("darwin");
  setShellSandboxRequestedAtBoot(name !== "sandbox off");
  setActiveSandboxCapability({
    kind: "os-sandbox", confidence: "verified", platform: "darwin", reason: "fixture",
    confines: { filesystem: true, process: true, network: true },
  });
  setContainerShellSubstrate("darwin", { state: "available" });
  broker.active = route.kind === "disposable";

  const identity = { sessionId: "route-parity", turnId: "turn" };
  const command = "printf parity";
  const toolUseId = "shell";
  const manager = new PermissionManager(join(cwd, "permissions.json"));
  if (name === "conversation host") manager.setConversationShellRoute(identity.sessionId, "host");
  vi.spyOn(manager, "checkDetailed").mockReturnValue({ decision: "ask", provenance: RULE_PROVENANCE, reason: "Review command" });
  const approval = cardGate(refusal === "denied" ? "deny-once" : "allow-once", () => {
    if (refusal === "cancelled-before-start") {
      const card = defined(approval.cards()[0], "pending approval");
      expect(approval.gate.cancelPendingRequest(card.id, identity.sessionId)).toBe(true);
    }
  });
  const commands = captureTerminalCommands(identity.sessionId);
  // Native execution is stubbed at the shell boundary. The observation still reads the invocation's issued route.
  const nativeExecution = vi.fn(() => {
    beginShellCommandObservation({ command, cwd })?.finish({ kind: "ran", exitCode: 0 });
  });
  const registry = broker.active ? new ToolRegistry() : probe(() => new BashTool(), nativeExecution);
  if (broker.active) {
    registry.register(new BashTool());
    broker.execute.mockResolvedValueOnce({
      output: "created", isError: false, status: "exited", exitCode: 0, signal: null, timedOut: false,
      cancelled: false, oomDelta: 0, ownedResourcesZero: true, receiptDigest: "4".repeat(64),
    });
  }
  const host = route.kind === "host" && route.reason === "explicit-host"
    ? { executionMode: "host", justification: "Use the host execution environment" } : {};
  const executor = new ToolExecutor(registry, undefined, manager, undefined, approval.gate);
  const [result] = await runWithAgentObservationTurn(identity, () => executor.executeAll(
    [{ id: toolUseId, name: "bash", input: { command, ...host } }],
    { sessionId: identity.sessionId, executionCwd: cwd, permissionContext: { trustOrigin: "user-keyboard" } },
  ));
  expect(result?.is_error, JSON.stringify(result?.content)).toBe(refusal === undefined ? undefined : true);
  expect(nativeExecution).toHaveBeenCalledTimes(broker.active || refusal !== undefined ? 0 : 1);
  expect(broker.execute).toHaveBeenCalledTimes(broker.active ? 1 : 0);

  expect(approval.cards()).toHaveLength(1);
  const card = defined(approval.cards()[0], "approval card");
  const cardRoute = defined(card.commandRoute, "approval route");
  expect(cardRoute).toEqual(route);
  await vi.waitFor(() => expect(commands()).toHaveLength(1));
  const block = defined(commands()[0], "command block");
  expect(block).toMatchObject({ toolUseId, turnId: identity.turnId, status: refusal === undefined ? "completed" : "not-run" });
  expect(block.route).toEqual(refusal === undefined ? cardRoute : { kind: "not-run", reason: refusal, selectedRoute: cardRoute });

  const cardView = renderApproval(card, () => undefined);
  const blockView = render(<TerminalObservationCommands observation={{ ...identity, error: undefined, commands: [block] }} />);
  const cardLabel = within(cardView.container).getByTestId(
    route.kind === "disposable" ? "tool-approval-sandbox" : "tool-approval-execution-plan",
  );
  const blockLabel = within(blockView.container).getByTestId(
    route.kind === "host" ? "terminal-approved-host-identity" : "terminal-isolated-identity",
  );
  expect(cardLabel).toBeVisible();
  expect(blockLabel).toBeVisible();
  expect(cardLabel.textContent).toBe(commandRouteLabel(route, t));
  if (name === "conversation host") {
    expect(result?.executionPlan?.route).toEqual(cardRoute);
    expect(within(cardView.container).getByText(t("shellExecution.conversationHostEgress"))).toBeVisible();
  }
  const refusalLabel = refusal === undefined ? "" : ` / ${t("commandRoute.not-run")} · ${t(`commandRoute.reason.${refusal}`)}`;
  expect(blockLabel.textContent).toBe(`${cardLabel.textContent}${refusalLabel}`);
});
