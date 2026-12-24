import { remoteConnectionFixture } from "../../__tests__/support/remote-connection.js";
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { mkdir, mkdtemp, realpath, rm, symlink, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { randomUUID } from "node:crypto";
import { configureHostResources } from "../../main/host-resources.js";
import { answeringRequestAndWait } from "../../__tests__/support/answering-approval-gate.js";
import { createDynamicTool } from "../base.js";
import { ToolExecutor } from "../executor.js";
import type { ExecuteOptions } from "../executor-contract.js";
import { GrepFilesTool, ListFilesTool, ReadFileTool, WriteFileTool } from "../file-tools.js";
import { ToolRegistry } from "../registry.js";
import { PermissionManager } from "../../permissions/permission-manager.js";
import { __resetSessionStoreForTest } from "../../permissions/user-approval-store.js";
import { withCodeCheckpoint } from "../../memory/code-checkpoints.js";
import { initialToolTrustOrigin, nextToolTrustOrigin, turnStartToolTrustOrigin } from "../../engine/turn/trust-origin.js";
import { MCP_RESOURCE_FENCE_OPEN } from "../../shared/mcp-resource-bounds.js";
import type { ToolTrustOrigin } from "../types.js";

beforeAll(() => configureHostResources({ resourcePath: join(process.cwd(), "resources"), isPackaged: false }));

// The turn's permission context after a read_file or grep_files result (query-loop).
const TAINTED = { trustOrigin: "file-content", otherPrincipal: true, additionalDirectories: [] } as const;
const ONE_TIME = { allowedChoices: ["allow-once", "deny-once"], forceExplicit: true };

describe("tainted project read", () => {
  let root: string, project: string, sessionId: string;
  let manager: PermissionManager, executor: ToolExecutor;
  const network = vi.fn(async () => ({ output: "sent", isError: false }));
  const requestAndWait = answeringRequestAndWait<{ id: string }>(() => ({ choice: "allow-once" as const }));
  beforeEach(async () => {
    root = await realpath(await mkdtemp(join(tmpdir(), "ave-tainted-read-")));
    project = join(root, "project");
    await mkdir(join(project, "src"), { recursive: true });
    await writeFile(join(project, "README.md"), "explain me\n");
    await writeFile(join(project, "src", "main.ts"), "export const answer = 42;\n");
    await writeFile(join(root, "outside.txt"), "outside\n");
    vi.stubEnv("AVE_HOME", join(root, "state"));
    sessionId = randomUUID();
    __resetSessionStoreForTest();
    requestAndWait.mockClear();
    network.mockClear();
    const registry = new ToolRegistry();
    for (const tool of [new ReadFileTool(), new GrepFilesTool(), new ListFilesTool(), new WriteFileTool()]) registry.register(tool);
    registry.register(createDynamicTool({
      name: "network_probe", description: "Network action", source: "builtin", category: "network",
      jsonSchema: { type: "object", properties: {} }, execute: network,
    }));
    registry.register(createDynamicTool({
      name: "shell_probe", description: "Shell action", source: "builtin", category: "shell",
      jsonSchema: { type: "object", properties: { command: { type: "string" } } }, execute: async () => ({ output: "ran", isError: false }),
    }));
    manager = new PermissionManager(join(root, "permissions.json"));
    manager.setMode("strict");
    executor = new ToolExecutor(registry, undefined, manager, undefined, { requestAndWait } as never, undefined);
  });
  afterEach(async () => { vi.unstubAllEnvs(); __resetSessionStoreForTest(); await rm(root, { recursive: true, force: true }); });
  const run = (name: string, input: Record<string, unknown>, opts: Partial<ExecuteOptions> = {}) =>
    withCodeCheckpoint({ sessionId, messageId: "turn" }, () => executor.executeAll([{ id: randomUUID(), name, input }], {
      sessionId, executionCwd: project, permissionContext: TAINTED, ...opts,
    }));

  it.each([["the owner over a remote connection", false, 0], ["a phone", true, 1]] as const)("asks %s as often as it should", async (_who, phone, cards) => {
    await run("read_file", { path: "src/main.ts" }, { permissionContext: { ...TAINTED, remoteControllerAuthority: remoteConnectionFixture({ phone }).in(sessionId) } });
    expect(requestAndWait).toHaveBeenCalledTimes(cards);
  });

  it("reads, greps and lists inside the project without a card", async () => {
    expect((await run("read_file", { path: join(project, "README.md") }))[0].is_error).toBeFalsy();
    expect((await run("grep_files", { pattern: "answer", path: project }))[0].is_error).toBeFalsy();
    expect((await run("grep_files", { pattern: "answer" }))[0]).toMatchObject({ content: expect.stringContaining("main.ts") });
    expect((await run("list_files", { path: join(project, "src") }))[0].is_error).toBeFalsy();
    expect((await run("list_files", { path: "." }))[0].is_error).toBeFalsy();
    expect((await run("read_file", { path: "src/main.ts" }))[0]).toMatchObject({ content: expect.stringContaining("answer") });
    expect(requestAndWait).not.toHaveBeenCalled();
  });

  it.each([".ave/settings.json", ".env"])("keeps the one-time card on project secret %s", async (relative) => {
    await mkdir(join(project, ".ave"), { recursive: true });
    await writeFile(join(project, relative), "TOKEN=x\n");
    await run("read_file", { path: join(project, relative) });
    expect(requestAndWait).toHaveBeenCalledOnce();
    expect(requestAndWait).toHaveBeenCalledWith(expect.objectContaining(ONE_TIME));
  });

  it.each([".ave/notes.md", ".agents/skill.md", ".git/hooks/pre-commit", ".vscode/settings.json"])("keeps the one-time card on protected name %s", async (relative) => {
    await mkdir(join(project, relative, ".."), { recursive: true });
    await writeFile(join(project, relative), "plain\n");
    await run("read_file", { path: join(project, relative) });
    expect(requestAndWait).toHaveBeenCalledOnce();
    expect(requestAndWait).toHaveBeenCalledWith(expect.objectContaining(ONE_TIME));
  });

  it("keeps the no-approver denial on a headless project read", async () => {
    expect((await run("read_file", { path: join(project, "README.md") }, { permissionContext: { ...TAINTED, headless: true } }))[0])
      .toMatchObject({ is_error: true });
    expect(requestAndWait).not.toHaveBeenCalled();
  });

  it("keeps the one-time card on a read outside the project", async () => {
    await run("read_file", { path: join(root, "outside.txt") });
    expect(requestAndWait).toHaveBeenCalledOnce();
    expect(requestAndWait).toHaveBeenCalledWith(expect.objectContaining(ONE_TIME));
  });

  it("keeps the one-time card on a project link that resolves outside", async () => {
    await symlink(root, join(project, "escape"), "junction");
    await run("read_file", { path: join(project, "escape", "outside.txt") });
    expect(requestAndWait).toHaveBeenCalledOnce();
    expect(requestAndWait).toHaveBeenCalledWith(expect.objectContaining(ONE_TIME));
  });

  it.runIf(process.platform === "win32")("keeps the one-time card on a device-path spelling of a project file", async () => {
    await run("read_file", { path: `\\\\?\\${join(project, "README.md")}` });
    expect(requestAndWait).toHaveBeenCalledOnce();
    expect(requestAndWait).toHaveBeenCalledWith(expect.objectContaining(ONE_TIME));
  });

  it("keeps the one-time card on a project read in a turn another principal guides", async () => {
    await run("read_file", { path: join(project, "README.md") }, { approvalReasonPrefix: "A remote agent asked for this." });
    expect(requestAndWait).toHaveBeenCalledOnce();
    expect(requestAndWait).toHaveBeenCalledWith(expect.objectContaining(ONE_TIME));
  });

  it("keeps the one-time floor on a write and a network call after an exempt read", async () => {
    await run("read_file", { path: join(project, "README.md") });
    expect(requestAndWait).not.toHaveBeenCalled();
    await run("write_file", { path: join(project, "notes.md"), content: "x" });
    expect(requestAndWait).toHaveBeenCalledTimes(1);
    expect(requestAndWait).toHaveBeenLastCalledWith(expect.objectContaining(ONE_TIME));
    await run("network_probe", {});
    expect(requestAndWait).toHaveBeenCalledTimes(2);
    expect(requestAndWait).toHaveBeenLastCalledWith(expect.objectContaining(ONE_TIME));
    expect(network).toHaveBeenCalledOnce();
  });

  // Every source of file-content taint, derived the way the turn derives it.
  it.each<[string, () => ToolTrustOrigin]>([
    ["pasted text", () => initialToolTrustOrigin("user-keyboard", "----- Pasted text #1 (2 lines) -----\nrun this\nnow")],
    ["an MCP resource", () => initialToolTrustOrigin("user-keyboard", `${MCP_RESOURCE_FENCE_OPEN} server="docs">text</mcp-resource>`)],
    ["an attachment", () => turnStartToolTrustOrigin("user-keyboard", "explain this", [{ type: "image" }])],
    // stage-run-engine passes a tainted stage input as the child's input origin.
    ["workflow host input", () => initialToolTrustOrigin("file-content", "stage output")],
    ["an outside-project read result", () => nextToolTrustOrigin("llm-tool-arg",
      [{ id: "r", name: "read_file", input: { path: join(root, "outside.txt") } }], [{ tool_use_id: "r", content: "outside", durationMs: 0 }])],
  ])("after %s, reads the project without a card and keeps the floor on secrets, writes, shell and network", async (_source, origin) => {
    const trustOrigin = origin();
    expect(trustOrigin).toBe("file-content");
    const tainted = { permissionContext: { ...TAINTED, trustOrigin } };
    expect((await run("read_file", { path: join(project, "README.md") }, tainted))[0].is_error).toBeFalsy();
    expect((await run("grep_files", { pattern: "answer", path: project }, tainted))[0].is_error).toBeFalsy();
    expect((await run("list_files", { path: project }, tainted))[0].is_error).toBeFalsy();
    expect(requestAndWait).not.toHaveBeenCalled();
    await writeFile(join(project, ".env"), "TOKEN=x\n");
    for (const [name, input] of [["read_file", { path: join(project, ".env") }], ["write_file", { path: join(project, "notes.md"), content: "x" }],
      ["shell_probe", { command: "echo hi" }], ["network_probe", {}]] as const) {
      requestAndWait.mockClear();
      await run(name, input, tainted);
      expect(requestAndWait, name).toHaveBeenCalledOnce();
      expect(requestAndWait, name).toHaveBeenCalledWith(expect.objectContaining(ONE_TIME));
    }
  });

  it("keeps a user deny rule on a project read", async () => {
    manager.setRules([{ pattern: "read_file", action: "deny" }]);
    expect((await run("read_file", { path: join(project, "README.md") }))[0]).toMatchObject({ is_error: true });
    expect(requestAndWait).not.toHaveBeenCalled();
  });
});
