import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { applyUnansweredCardCloseMinutes, DEFAULT_UNANSWERED_CARD_CLOSE_MINUTES } from "../../shared/unanswered-card-close.js";
import { existsSync } from "node:fs";
import { mkdir, mkdtemp, realpath, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { randomUUID } from "node:crypto";
import { configureHostResources } from "../../main/host-resources.js";
import { t } from "../../i18n/index.js";
import { ToolExecutor } from "../executor.js";
import { ToolRegistry } from "../registry.js";
import { ApplyPatchTool, CopyPathTool, MoveFileTool, WriteFileTool } from "../file-tools.js";
import { BashTool } from "../shell-tools.js";
import { createDynamicTool } from "../base.js";
import { PermissionManager } from "../../permissions/permission-manager.js";
import { __resetSessionStoreForTest } from "../../permissions/user-approval-store.js";
import { answeringRequestAndWait } from "../../__tests__/support/answering-approval-gate.js";
import { ApprovalGate, IPC_APPROVAL_REQUEST } from "../../permissions/approval-gate.js";
import { TOOL_TIMEOUT_POLICY } from "../../shared/tool-timeout-policy.js";
import { testSurface } from "../../__tests__/support/approval-surface.js";
import { makeMockWebContents } from "../../__tests__/test-helpers.js";
import { clearTurnDenials, deniedCallKey, runWithTurnDenials } from "../pipeline/turn-denials.js";

beforeAll(() => configureHostResources({ resourcePath: join(process.cwd(), "resources"), isPackaged: false }));

describe("a write the user denied in this turn", () => {
  // These rows were written for cards that close after five minutes; that is now one choice of the person's setting.
  let root: string, project: string, sessionId: string, executor: ToolExecutor, manager: PermissionManager;
  let useGate: (gate: ApprovalGate) => void;
  const requestAndWait = answeringRequestAndWait<{ id: string }>(() => ({ choice: "deny-once" as const }));
  beforeEach(async () => {
    applyUnansweredCardCloseMinutes(5);
    root = await realpath(await mkdtemp(join(tmpdir(), "ave-turn-denial-")));
    project = join(root, "project");
    await mkdir(project);
    vi.stubEnv("AVE_HOME", join(root, "state"));
    sessionId = randomUUID();
    __resetSessionStoreForTest();
    requestAndWait.mockClear();
    const registry = new ToolRegistry();
    for (const tool of [new WriteFileTool(), new MoveFileTool(), new ApplyPatchTool(), new CopyPathTool(), new BashTool()]) registry.register(tool);
    // Two optional path fields: the same path under another field is another call.
    registry.register(createDynamicTool({ name: "link_paths", description: "Link two paths", source: "builtin", category: "write",
      pathFields: ["from", "to"], jsonSchema: { type: "object", properties: { from: { type: "string" }, to: { type: "string" } } },
      execute: async () => ({ output: "linked", isError: false }) }));
    manager = new PermissionManager(join(root, "permissions.json"));
    // Strict asks for every in-project write.
    manager.setMode("strict");
    useGate = (gate) => { executor = new ToolExecutor(registry, undefined, manager, undefined, gate, undefined); };
    useGate({ requestAndWait } as never);
  });
  afterEach(async () => { applyUnansweredCardCloseMinutes(DEFAULT_UNANSWERED_CARD_CLOSE_MINUTES); vi.unstubAllEnvs(); __resetSessionStoreForTest(); await rm(root, { recursive: true, force: true }); });
  const call = async (name: string, input: Record<string, unknown>, context: { headless?: true } = {}) => (await executor.executeAll([{ id: randomUUID(), name, input }], {
    sessionId, executionCwd: project, permissionContext: { trustOrigin: "user-keyboard", additionalDirectories: [], ...context },
  }))[0];
  const write = (path: string, content = "denied\n") => call("write_file", { path, content });
  const retryRefusal = t("be_executor.approvalDeniedEarlierInTurn", { name: "write_file" });

  it("is refused without a new card when the model repeats it, and asked again in a new turn", async () => {
    const path = join(project, "Target.txt");
    await runWithTurnDenials(async () => {
      // Both results are host refusals carrying the stop-and-report outcome for the model, never the tool's own output.
      const first = await write(path);
      expect(first).toMatchObject({ is_error: true, hostRefused: true, content: t("be_executor.approvalDeniedByUser", { name: "write_file" }) });
      expect(requestAndWait).toHaveBeenCalledTimes(1);
      const retry = await write(path);
      expect(retry).toMatchObject({ is_error: true, hostRefused: true, content: retryRefusal });
      expect(requestAndWait).toHaveBeenCalledTimes(1);
      // Other arguments are another call, which gets its own card.
      await write(path, "other content\n");
      expect(requestAndWait).toHaveBeenCalledTimes(2);
    });
    expect(existsSync(path)).toBe(false);

    // A new turn starts without the earlier denial.
    await runWithTurnDenials(async () => {
      const again = await write(path);
      expect(again.content).not.toBe(retryRefusal);
    });
    expect(requestAndWait).toHaveBeenCalledTimes(3);
  });

  it.runIf(process.platform === "win32")("is refused in any Windows spelling of the denied path", async () => {
    const path = join(project, "Target.txt");
    await runWithTurnDenials(async () => {
      await write(path);
      for (const variant of [path.replace(/^[A-Z]:/u, (drive) => drive.toLowerCase()), path.replaceAll("\\", "/"), path.toUpperCase()]) {
        const retry = await write(variant);
        expect(retry.is_error).toBe(true);
        expect(retry.content).toBe(retryRefusal);
      }
    });
    expect(requestAndWait).toHaveBeenCalledTimes(1);
    expect(existsSync(path)).toBe(false);
  });

  it("still asks for a call with the same targets in another order or with other text", async () => {
    const first = join(project, "first.txt");
    const second = join(project, "second.txt");
    await writeFile(first, "one\n");
    await writeFile(second, "two\n");
    await runWithTurnDenials(async () => {
      await call("move_file", { sourcePath: first, destinationPath: second });
      await call("move_file", { sourcePath: second, destinationPath: first });
      expect(requestAndWait).toHaveBeenCalledTimes(2);
      const patch = (text: string) => ({ patch: `*** Begin Patch\n*** Update File: ${first}\n@@\n-one\n+${text}\n*** End Patch` });
      await call("apply_patch", patch("uno"));
      expect((await call("apply_patch", patch("uno"))).content).toBe(t("be_executor.approvalDeniedEarlierInTurn", { name: "apply_patch" }));
      await call("apply_patch", patch("eins"));
      expect(requestAndWait).toHaveBeenCalledTimes(4);
    });
  });

  it("asks again for the same path under another field", async () => {
    const path = join(project, "linked.txt");
    await runWithTurnDenials(async () => {
      await call("link_paths", { from: path });
      expect((await call("link_paths", { from: path })).content).toBe(t("be_executor.approvalDeniedEarlierInTurn", { name: "link_paths" }));
      expect((await call("link_paths", { to: path })).content).not.toBe(t("be_executor.approvalDeniedEarlierInTurn", { name: "link_paths" }));
    });
    expect(requestAndWait).toHaveBeenCalledTimes(2);
  });

  it("asks again once a message enters the running turn", async () => {
    const path = join(project, "target.txt");
    await runWithTurnDenials(async () => {
      await write(path);
      expect((await write(path)).content).toBe(retryRefusal);
      clearTurnDenials();
      expect((await write(path)).content).not.toBe(retryRefusal);
    });
    expect(requestAndWait).toHaveBeenCalledTimes(2);
  });

  describe("to a folder outside the project", () => {
    let outside: string;
    beforeEach(async () => { outside = join(root, "outside"); await mkdir(outside); });
    const cardKinds = () => requestAndWait.mock.calls.map(([request]) => (request as { kind?: string }).kind);

    it("raises one folder card for the repeated call, and asks again in a new turn", async () => {
      const path = join(outside, "Target.txt");
      await runWithTurnDenials(async () => {
        const first = await write(path);
        expect(first).toMatchObject({ is_error: true, hostRefused: true });
        expect(first.content).not.toBe(retryRefusal);
        for (let repeat = 0; repeat < 2; repeat += 1) {
          expect(await write(path)).toMatchObject({ is_error: true, hostRefused: true, content: retryRefusal });
        }
        expect(cardKinds()).toEqual(["out-of-allowed-dir"]);
      });
      await runWithTurnDenials(async () => { expect((await write(path)).content).not.toBe(retryRefusal); });
      expect(cardKinds()).toEqual(["out-of-allowed-dir", "out-of-allowed-dir"]);
      expect(existsSync(path)).toBe(false);
    });

    it("asks for another path, other content, another folder and another tool", async () => {
      const path = join(outside, "target.txt");
      const other = join(root, "other");
      await mkdir(other);
      await runWithTurnDenials(async () => {
        await write(path);
        const different = [
          await write(join(outside, "second.txt")),
          await write(path, "other content\n"),
          await write(join(other, "target.txt")),
          await call("apply_patch", { patch: `*** Begin Patch\n*** Add File: ${path}\n+denied\n*** End Patch` }),
        ];
        for (const result of different) expect(result.content).not.toContain("earlier in this turn");
        expect(requestAndWait).toHaveBeenCalledTimes(5);
      });
    });

    it("refuses only the identical shell command when the denied card asked for a write", async () => {
      const refused = t("be_executor.approvalDeniedEarlierInTurn", { name: "bash" });
      await runWithTurnDenials(async () => {
        await call("bash", { command: "printf denied > ../outside/a.txt" });
        expect(cardKinds()).toEqual(["out-of-allowed-dir"]);
        expect(await call("bash", { command: "printf denied > ../outside/a.txt" })).toMatchObject({ is_error: true, hostRefused: true, content: refused });
        expect(requestAndWait).toHaveBeenCalledTimes(1);
        expect((await call("bash", { command: "printf denied > ../outside/b.txt" })).content).not.toBe(refused);
        expect(cardKinds()).toEqual(["out-of-allowed-dir", "out-of-allowed-dir"]);
      });
    });

    it.each([
      ["a shell command that only reads there", "bash", () => ({ command: "cat ../outside/source.txt" })],
      ["a shell command that copies from there", "bash", () => ({ command: "cp ../outside/source.txt copy.txt" })],
      ["a file tool that copies from there", "copy_path", () => ({ sourcePath: join(outside, "source.txt"), destinationPath: join(project, "copy.txt") })],
    ])("asks again for %s", async (_label, name, input) => {
      await writeFile(join(outside, "source.txt"), "source\n");
      manager.setBlockReadsOutsideWorkingDirectories(true);
      await runWithTurnDenials(async () => {
        for (const expected of [1, 2]) {
          await call(name, input());
          expect(cardKinds()).toEqual(Array(expected).fill("out-of-allowed-dir"));
        }
      });
    });

    it("asks again once a message enters the running turn", async () => {
      const path = join(outside, "target.txt");
      await runWithTurnDenials(async () => {
        await write(path);
        clearTurnDenials();
        expect((await write(path)).content).not.toBe(retryRefusal);
      });
      expect(requestAndWait).toHaveBeenCalledTimes(2);
    });

    it("keeps the refusal of a run without an approver", async () => {
      const path = join(outside, "target.txt");
      await runWithTurnDenials(async () => {
        const before = await call("write_file", { path, content: "denied\n" }, { headless: true });
        await write(path);
        const after = await call("write_file", { path, content: "denied\n" }, { headless: true });
        expect(after.content).toBe(before.content);
        expect(after.content).not.toBe(retryRefusal);
      });
      expect(requestAndWait).toHaveBeenCalledTimes(1);
    });

    it("asks again after a card nobody answered", async () => {
      vi.useFakeTimers({ toFake: ["Date", "setTimeout", "clearTimeout"] });
      const surface = makeMockWebContents();
      const gate = new ApprovalGate(testSurface(surface));
      const cards = () => surface.send.mock.calls.filter(([channel]) => channel === IPC_APPROVAL_REQUEST).length;
      useGate(gate);
      try {
        await runWithTurnDenials(async () => {
          for (const expected of [1, 2]) {
            const pending = write(join(outside, "target.txt"));
            await vi.waitFor(() => expect(cards()).toBe(expected));
            await vi.advanceTimersByTimeAsync(TOOL_TIMEOUT_POLICY.approvalGateUserWaitMs);
            expect((await pending).content).toBe(t("be_executor.approvalExpired", { name: "write_file" }));
          }
        });
      } finally {
        gate.disposeAll();
        vi.useRealTimers();
      }
    });
  });
});

it("tells a terminal command in one tab or folder from the same command in another", () => {
  const key = (terminal: { tabId: string; cwdForMatch: string }) => deniedCallKey({
    source: "builtin", toolName: "terminal_run", input: { command: "rm ../notes.txt" }, pathFields: [], cwd: "/project", canonicalTargets: [], terminal,
  });
  const denied = key({ tabId: "one", cwdForMatch: "/project" });
  expect(key({ tabId: "one", cwdForMatch: "/project" })).toBe(denied);
  expect(key({ tabId: "two", cwdForMatch: "/project" })).not.toBe(denied);
  expect(key({ tabId: "one", cwdForMatch: "/project/sub" })).not.toBe(denied);
});
