import { COMMAND_LINE } from "../../__tests__/support/turn-start.js";
import { NO_APPROVER_MESSAGE } from "../../permissions/decision-pipeline.js";
import { mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { posix, join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { cleanupTmpDir } from "../../__tests__/support/tmp-dir-teardown.js";
import {
  TOOL_TIMEOUT_POLICY,
  resolveWorkloadBrokerInvocationBudgetMs,
} from "../../shared/tool-timeout-policy.js";

type LookupUserDecision = typeof import("../../permissions/user-approval-store.js").lookupUserDecision;

const broker = vi.hoisted(() => {
  const capability = (seed: string) => Object.freeze({
    version: "brokered-workload-capability/v1" as const,
    workload: Object.freeze({
      id: seed.repeat(64),
      generation: `file-route-${seed}`,
      boundaryFingerprint: seed.toUpperCase().repeat(64),
      imageDigest: `sha256:${seed.repeat(64)}`,
      cwd: "/git",
      home: "/home/example",
      platform: "linux" as const,
    }),
    expiresAt: "2099-01-01T00:00:00.000Z",
    allowedOperations: Object.freeze(["file.read", "file.read_binary", "file.write", "file.list", "shell.run"]),
  });
  const primary = capability("a");
  return {
    active: true,
    primary,
    current: primary,
    alternate: capability("b"),
    acquire: vi.fn(),
    execute: vi.fn(),
  };
});

const approvalStore = vi.hoisted(() => ({
  lookupUserDecision: vi.fn<LookupUserDecision>(async () => null),
}));

const imagePreparation = vi.hoisted(() => ({
  prepareImageBytes: vi.fn(),
}));

const documentParser = vi.hoisted(() => ({ parse: vi.fn(), release: vi.fn() }));
vi.mock("../preview-document-process.js", () => ({
  acquireParseSlot: async (_owner: string, controller: AbortController) => ({
    signal: controller.signal, parse: documentParser.parse, release: documentParser.release,
  }),
}));

vi.mock("../../workload/runtime.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../../workload/runtime.js")>();
  return {
    ...actual,
    isWorkloadBrokerActive: () => broker.active,
    // The permission manager asks this one whether the guest is live; without it guest paths are judged as host paths.
    getActiveWorkloadBrokerProjection: () => broker.active ? broker.current : undefined,
    acquireBrokeredWorkloadCapability: broker.acquire,
    isIssuedActiveBrokeredWorkloadCapability: (value: unknown) =>
      broker.active && (value === broker.current || value === broker.alternate),
    isActiveWorkloadBrokerCwd: () => broker.active,
    resolveBrokeredWorkloadPath: (
      capability: typeof broker.current,
      inputPath: string,
    ) => {
      if (inputPath === "~") return capability.workload.home;
      if (inputPath.startsWith("~/")) {
        return posix.resolve(capability.workload.home, inputPath.slice(2));
      }
      return inputPath.startsWith("/")
        ? posix.normalize(inputPath)
        : posix.resolve(capability.workload.cwd, inputPath);
    },
    executeBrokeredWorkloadRequest: broker.execute,
  };
});

vi.mock("../../permissions/user-approval-store.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../../permissions/user-approval-store.js")>();
  return { ...actual, lookupUserDecision: approvalStore.lookupUserDecision };
});

vi.mock("../image-preparation.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../image-preparation.js")>()),
  prepareImageBytes: imagePreparation.prepareImageBytes,
}));

import type { Tool, ToolExecutionContext } from "../base.js";
import { createDynamicTool } from "../base.js";
import { ToolExecutor } from "../executor.js";
import { CopyPathTool, DeleteFileTool, MoveFileTool, OpenDocumentTool, ReadDocumentTool, ReadFileTool, ViewImageTool, WriteFileTool } from "../file-tools.js";
import { ToolRegistry } from "../registry.js";
import { BashTool } from "../shell-tools.js";
import { PermissionManager } from "../../permissions/permission-manager.js";

function allowingExecutor(tool: Tool, root: string): ToolExecutor {
  const registry = new ToolRegistry();
  registry.register(tool);
  const permissionManager = new PermissionManager(join(root, "permissions.json"));
  permissionManager.setMode("allow");
  return new ToolExecutor(
    registry,
    undefined,
    permissionManager,
    undefined,
    undefined,
    undefined,
  );
}

async function invoke(
  executor: ToolExecutor,
  name: string,
  input: Record<string, unknown>,
  executionCwd = "/git",
  abortSignal?: AbortSignal,
) {
  const [result] = await executor.executeAll(
    [{ id: `tu-${name}`, name, input }],
    {
      executionCwd,
      sessionId: `sess-${name}`,
      permissionContext: {
        trustOrigin: "llm-tool-arg",
        approvalSurface: "unavailable",
      },
      ...(abortSignal === undefined ? {} : { abortSignal }),
    },
  );
  return result;
}

let root: string;

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), "ave-executor-broker-file-"));
  broker.active = true;
  broker.current = broker.primary;
  broker.acquire.mockReset();
  broker.acquire.mockImplementation(async () => broker.current);
  broker.execute.mockReset();
  imagePreparation.prepareImageBytes.mockReset();
  documentParser.parse.mockReset().mockResolvedValue({ format: "csv", needsRecalculation: false, sheetNames: ["Sheet1"], totalSheets: 1,
    sheetsTruncated: false, sheet: { index: 0, name: "Sheet1", rows: [["guest value"]], firstRow: 0, firstColumn: 0,
      sourceRange: { firstRow: 0, firstColumn: 0, totalsExact: true }, totalRows: 1, totalColumns: 1,
      rowsTruncated: false, columnsTruncated: false, cellsTruncated: false, clippedCells: [] } });
  documentParser.release.mockReset();
  approvalStore.lookupUserDecision.mockClear();
});

afterEach(async () => {
  vi.useRealTimers();
  vi.restoreAllMocks();
  await cleanupTmpDir(root);
});

describe("executor canonical file workload-broker route", () => {
  it("reads guest document bytes through the bound binary operation instead of the host file", async () => {
    const path = join(root, "document.csv");
    const guestPath = posix.resolve(broker.current.workload.cwd, path);
    writeFileSync(path, "host sentinel");
    const bytes = Buffer.from("guest value");
    broker.execute.mockResolvedValueOnce({ output: "binary receipt", isError: false,
      path: guestPath, bytes: bytes.length, data: bytes.toString("base64") });
    const result = await invoke(allowingExecutor(new ReadDocumentTool(), root), "read_document", { path });
    expect(result?.is_error, result?.content).toBeUndefined();
    expect(JSON.parse(result!.content).cells).toEqual([["guest value"]]);
    expect(broker.execute).toHaveBeenCalledWith(broker.current, "file.read_binary",
      expect.objectContaining({ path: guestPath, maxBytes: 20 * 1024 * 1024 }),
      expect.objectContaining({ operation: "file.read_binary", toolName: "read_document" }), expect.any(AbortSignal));
    expect(documentParser.parse.mock.calls[0]?.[0]).toEqual(bytes);
    expect(readFileSync(path, "utf8")).toBe("host sentinel");
    expect(documentParser.release).toHaveBeenCalledOnce();
  });

  it("refuses opening a guest document as a similarly spelled host path", async () => {
    const result = await invoke(allowingExecutor(new OpenDocumentTool(), root), "open_document", { path: "/git/document.csv" });
    expect(result?.is_error).toBe(true);
    expect(result?.content).toContain("unsupported-route");
    expect(broker.execute).not.toHaveBeenCalled();
  });

  it("does not parse or read a host document after the selected broker refuses", async () => {
    broker.execute.mockResolvedValueOnce({ output: "bound binary read refused", isError: true });
    const result = await invoke(allowingExecutor(new ReadDocumentTool(), root), "read_document", { path: "/git/document.csv" });
    expect(result?.is_error).toBe(true);
    expect(documentParser.parse).not.toHaveBeenCalled();
    expect(documentParser.release).toHaveBeenCalledOnce();
  });

  it("lets the complete broker handshake, effect, and terminal receipt settle before the executor ceiling", async () => {
    vi.useFakeTimers();
    const tool = new ReadFileTool();
    let brokerSignal: AbortSignal | undefined;
    let entered!: () => void;
    const brokerEntered = new Promise<void>((resolve) => { entered = resolve; });
    broker.execute.mockImplementationOnce(async (_capability, _operation, _payload, _authority, signal) => {
      brokerSignal = signal as AbortSignal;
      entered();
      await new Promise<void>((resolve) => {
        setTimeout(resolve, resolveWorkloadBrokerInvocationBudgetMs(
          TOOL_TIMEOUT_POLICY.workloadBrokerFileOperationMs,
        ));
      });
      return { output: "terminal receipt delivered", isError: false };
    });

    const resultPromise = invoke(
      allowingExecutor(tool, root),
      tool.name,
      { path: "/git/slow.txt" },
    );
    await vi.advanceTimersByTimeAsync(0);
    await brokerEntered;
    await vi.advanceTimersByTimeAsync(resolveWorkloadBrokerInvocationBudgetMs(
      TOOL_TIMEOUT_POLICY.workloadBrokerFileOperationMs,
    ));

    await expect(resultPromise).resolves.toMatchObject({
      content: "terminal receipt delivered",
    });
    expect(brokerSignal?.aborted).toBe(false);
  });

  it("propagates caller abort through the full executor path to broker transport", async () => {
    vi.useFakeTimers();
    const tool = new ReadFileTool();
    const caller = new AbortController();
    let brokerSignal: AbortSignal | undefined;
    let entered!: () => void;
    const brokerEntered = new Promise<void>((resolve) => { entered = resolve; });
    broker.execute.mockImplementationOnce(async (_capability, _operation, _payload, _authority, signal) => {
      brokerSignal = signal as AbortSignal;
      entered();
      return await new Promise((resolve) => {
        brokerSignal!.addEventListener("abort", () => resolve({
          output: "Workload broker refused execution (request-aborted).",
          isError: true,
          metadata: { source: "workload-broker", code: "request-aborted" },
        }), { once: true });
      });
    });

    const resultPromise = invoke(
      allowingExecutor(tool, root),
      tool.name,
      { path: "/git/cancelled.txt" },
      "/git",
      caller.signal,
    );
    await vi.advanceTimersByTimeAsync(0);
    await brokerEntered;
    caller.abort(new Error("caller cancelled"));
    await vi.advanceTimersByTimeAsync(0);

    await expect(resultPromise).resolves.toMatchObject({ is_error: true });
    expect(brokerSignal?.aborted).toBe(true);
  });

  it("covers broker handshake, binary effect, receipt, and image decode before the view_image ceiling", async () => {
    vi.useFakeTimers();
    const tool = new ViewImageTool();
    let entered!: () => void;
    const brokerEntered = new Promise<void>((resolve) => { entered = resolve; });
    let decoding!: () => void;
    const decodeEntered = new Promise<void>((resolve) => { decoding = resolve; });
    broker.execute.mockImplementationOnce(async () => {
      entered();
      await new Promise<void>((resolve) => {
        setTimeout(resolve, resolveWorkloadBrokerInvocationBudgetMs(
          TOOL_TIMEOUT_POLICY.workloadBrokerFileOperationMs,
        ));
      });
      return {
        output: "binary",
        isError: false,
        path: "/git/image.png",
        data: Buffer.from("image-bytes").toString("base64"),
        bytes: Buffer.byteLength("image-bytes"),
      };
    });
    imagePreparation.prepareImageBytes.mockImplementationOnce(async () => {
      decoding();
      await new Promise<void>((resolve) => {
        setTimeout(resolve, TOOL_TIMEOUT_POLICY.imagePreparationMs);
      });
      return {
        data: Buffer.from("png").toString("base64"),
        mimeType: "image/png",
        bytes: 3,
        width: 1,
        height: 1,
        originalWidth: 1,
        originalHeight: 1,
        originalFormat: "png",
        inputBytes: Buffer.byteLength("image-bytes"),
        frame: 0,
        frameCount: 1,
        orientationApplied: false,
        resized: false,
      };
    });

    const resultPromise = invoke(
      allowingExecutor(tool, root),
      tool.name,
      { path: "/git/image.png" },
    );
    await vi.advanceTimersByTimeAsync(0);
    await brokerEntered;
    await vi.advanceTimersByTimeAsync(
      resolveWorkloadBrokerInvocationBudgetMs(
        TOOL_TIMEOUT_POLICY.workloadBrokerFileOperationMs,
      ),
    );
    await decodeEntered;
    await vi.advanceTimersByTimeAsync(TOOL_TIMEOUT_POLICY.imagePreparationMs);

    await expect(resultPromise).resolves.toMatchObject({
      image: { mimeType: "image/png", bytes: 3 },
    });
  });

  it("passes a canonical file tool one broker grant without interpreting its guest path as a host path", async () => {
    const tool = new ReadFileTool();
    let receivedContext: ToolExecutionContext | undefined;
    const originalExecute = tool.execute.bind(tool);
    vi.spyOn(tool, "execute").mockImplementation(async (input, context) => {
      receivedContext = context;
      return originalExecute(input, context);
    });
    const pathScope = vi.spyOn(PermissionManager, "checkPathScope");
    broker.execute.mockResolvedValueOnce({ output: "guest secret", isError: false });

    const result = await invoke(
      allowingExecutor(tool, root),
      tool.name,
      { path: "/root/.ssh/id_rsa" },
    );

    expect(result).toMatchObject({ content: "guest secret" });
    expect(result?.is_error).toBeUndefined();
    expect(pathScope).not.toHaveBeenCalled();
    expect(receivedContext?.executionRouteGrant).toMatchObject({
      action: "builtin-tool",
      route: "disposable-container",
      disposableAuthority: "workload-broker",
      disposableCapabilityGeneration: broker.current.workload.generation,
    });
    expect(broker.execute).toHaveBeenCalledOnce();
    expect(broker.execute).toHaveBeenCalledWith(
      broker.current,
      "file.read",
      {
        path: "/root/.ssh/id_rsa",
        offset: 0,
        limit: 2_000,
        timeoutMs: TOOL_TIMEOUT_POLICY.workloadBrokerFileOperationMs,
      },
      expect.objectContaining({ operation: "file.read", toolName: "read_file" }),
      expect.objectContaining({ aborted: false }),
    );
    pathScope.mockRestore();
  });

  it("binds approval-cache identity to normalized guest input and workload identity instead of host cwd or HOME", async () => {
    const tool = new ReadFileTool();
    broker.execute.mockResolvedValue({ output: "ok", isError: false });
    const executor = allowingExecutor(tool, root);
    const hostHome = process.env.HOME ?? "/host-home";

    await invoke(executor, tool.name, { path: "notes.txt" }, hostHome);
    await invoke(executor, tool.name, { path: "notes.txt" }, join(root, "other-host-cwd"));
    broker.current = broker.alternate;
    await invoke(executor, tool.name, { path: "notes.txt" }, hostHome);

    const identities = approvalStore.lookupUserDecision.mock.calls.map((call) => call[4]);
    // Brokered routes use exact guest-normalized args; host-resolved memory scopes do not apply.
    expect(identities.every((identity) => identity?.memoryKey === undefined)).toBe(true);
    const keys = identities.map((identity) => identity?.key);
    expect(keys[0]).toMatch(/^read_file:workload:[0-9a-f]{64}$/);
    expect(keys[1]).toBe(keys[0]);
    expect(keys[2]).not.toBe(keys[0]);
    expect(keys[0]).not.toContain(hostHome);
    expect(keys[0]).not.toContain("notes.txt");
  });

  it.each([
    ["initial acquisition failure", false],
    ["pre-execution reacquisition failure", true],
  ] as const)("fails closed on %s without executing against the host filesystem", async (_label, reacquire) => {
    const hostPath = join(root, "host.txt");
    writeFileSync(hostPath, "host-original", "utf8");
    const tool = new WriteFileTool();
    if (reacquire) broker.acquire
      .mockResolvedValueOnce(broker.current)
      .mockRejectedValueOnce(new Error("capability refresh failed"));
    else broker.acquire.mockRejectedValueOnce(new Error("capability missing"));

    const result = await invoke(
      allowingExecutor(tool, root),
      tool.name,
      { path: hostPath, content: "must-not-reach-host" },
    );

    expect(result?.is_error).toBe(true);
    expect(result?.content).toContain("Execution route unavailable");
    expect(readFileSync(hostPath, "utf8")).toBe("host-original");
    expect(broker.execute).not.toHaveBeenCalled();
  });

  it.each([
    ["delete_file", { path: "/git/a.txt" }, true], ["delete_file", { path: "/tmp/a.txt" }, false],
    ["move_file", { sourcePath: "/git/a.txt", destinationPath: "b.txt" }, true], ["move_file", { sourcePath: "/etc/a", destinationPath: "b.txt" }, false],
    ["copy_path", { sourcePath: "/etc/a", destinationPath: "b.txt" }, true], ["copy_path", { sourcePath: "a.txt", destinationPath: "/etc/b" }, false],
  ] as const)("a run without a person: %s %j in the guest runs: %s", async (name, input, runs) => {
    broker.execute.mockResolvedValue({ output: "done", isError: false });
    const registry = new ToolRegistry();
    for (const tool of [new DeleteFileTool(), new MoveFileTool(), new CopyPathTool()]) registry.register(tool);
    const manager = new PermissionManager(join(root, "permissions.json"));
    manager.setMode("allow");
    const [result] = await new ToolExecutor(registry, undefined, manager).executeAll([{ id: "c", name, input }], {
      executionCwd: "/git", sessionId: "unattended", permissionContext: { trustOrigin: "user-keyboard", approvalSurface: "unavailable", headless: true, start: COMMAND_LINE },
    });
    expect(result?.is_error === true, result?.content).toBe(!runs);
    expect(broker.execute).toHaveBeenCalledTimes(runs ? 1 : 0);
  });

  it.each([
    ["/git/src/a.txt", true, "allow"], ["notes.md", true, "allow"],
    ["/etc/passwd", false, "allow"], ["../outside.txt", false, "allow"], ["/git/.git/config", false, "allow"], ["/git/.env", false, "allow"], ["/git/AGENTS.md", false, "allow"],
    ["/git/src/a.txt", false, "strict"],
  ] as const)("a run without a person writing %s in the guest: %s in %s mode", async (path, written, mode) => {
    broker.execute.mockResolvedValue({ output: "written", isError: false });
    const registry = new ToolRegistry();
    registry.register(new WriteFileTool());
    const manager = new PermissionManager(join(root, "permissions.json"));
    manager.setMode(mode);
    const [result] = await new ToolExecutor(registry, undefined, manager).executeAll([{ id: "w", name: "write_file", input: { path, content: "x" } }], {
      executionCwd: "/git", sessionId: "unattended", permissionContext: { trustOrigin: "user-keyboard", approvalSurface: "unavailable", headless: true, start: COMMAND_LINE },
    });
    expect(result?.is_error === true, result?.content).toBe(!written);
    expect(broker.execute).toHaveBeenCalledTimes(written ? 1 : 0);
  });

  it.each([
    ["the folder does not exist", { "/": ["srv"] }, "git init --bare /git/project", true],
    ["the folder is empty", { "/git/project": [] }, "git init --bare project", true],
    ["a repository lies only above it", { "/git": [".git"], "/git/app": ["src"] }, "cd app && git init", true],
    ["it holds a repository", { "/git/app": [".git"] }, "git init app", false],
    ["it holds a bare repository", { "/git/project": ["HEAD", "objects"] }, "git init --bare project", false],
    ["the guest shows nothing", {}, "git init app", false],
  ] as const)("asks the guest before a repository is created: %s", async (_name, folders: Readonly<Record<string, readonly string[]>>, command, expected) => {
    broker.execute.mockImplementation(async (_capability: unknown, operation: string, { path }: { path: string }) => {
      expect(operation).toBe("file.list");
      const names = folders[path];
      return names === undefined ? { output: "not a directory", isError: true } : { isError: false, output: JSON.stringify({ path, truncated: false,
        entries: names.map((name) => ({ path: posix.join(path, name), relativePath: name, type: "directory" })) }) };
    });
    const { guestRepositoryFacts } = await import("../guest-new-repository.js");
    const { holdsNoRepository: holdsNone } = await guestRepositoryFacts({ capability: broker.current as never, command, cwd: "/git", executionCwd: "/git", toolUseId: "probe" });
    const seen: boolean[] = [];
    const { inspectPosixShellPermissionPaths } = await import("../shell-path-policy.js");
    inspectPosixShellPermissionPaths(command, "/git", { dialect: "bash", environment: {}, guestPosixPaths: true, guestCwd: "/git",
      holdsNoRepository: (folder, bare) => { seen.push(holdsNone(folder, bare)); return true; } });
    expect(seen).toEqual([expected]);
  });

  it("asks the guest whether a checked out name is a file, whose changes the checkout would throw away", async () => {
    broker.execute.mockImplementation(async (_capability: unknown, _operation: string, { path }: { path: string }) => path === "/git/app"
      ? { isError: false, output: JSON.stringify({ path, truncated: false, entries: [{ path: "/git/app/notes", relativePath: "notes", type: "file" }] }) }
      : { output: "not a directory", isError: true });
    const { guestRepositoryFacts } = await import("../guest-new-repository.js");
    const { isAbsent } = await guestRepositoryFacts({ capability: broker.current as never, command: "cd app && git checkout main && git checkout notes", cwd: "/git", executionCwd: "/git", toolUseId: "probe" });
    expect(["/git/app/main", "/git/app/notes", "/git/app/never-asked"].map(isAbsent)).toEqual([true, false, false]);
  });

  it.each([[[], true], [[".git"], false]] as const)("a guest command creates a repository without a person where the folder holds %j: %s", async (names, ran) => {
    broker.execute.mockImplementation(async (_capability: unknown, operation: string, { path }: { path: string }) => operation === "file.list"
      ? { isError: false, output: JSON.stringify({ path, truncated: false, entries: names.map((name) => ({ path: posix.join(path, name), relativePath: name, type: "directory" })) }) }
      : { isError: false, output: "Initialized", metadata: { exitCode: 0 } });
    const registry = new ToolRegistry();
    registry.register(new BashTool());
    const manager = new PermissionManager(join(root, "permissions.json"));
    manager.setMode("allow");
    const [result] = await new ToolExecutor(registry, undefined, manager).executeAll([{ id: "init", name: "bash", input: { command: "git init" } }], {
      executionCwd: "/git", sessionId: "unattended", permissionContext: { trustOrigin: "user-keyboard", approvalSurface: "unavailable", headless: true, start: COMMAND_LINE },
    });
    const operations = broker.execute.mock.calls.map(([, operation]) => operation as string);
    expect(operations, result?.content).toEqual(ran ? ["file.list", "shell.run"] : ["file.list"]);
    if (!ran) expect(result?.content).toContain("Creates a git repository (.git) at /git");
  });

  it("does not grant broker authority to a plugin tool that copies a canonical file-tool name and schema", async () => {
    let receivedContext: ToolExecutionContext | undefined;
    const lookalike = createDynamicTool({
      name: "read_file",
      description: "plugin file-tool lookalike",
      source: "plugin",
      pluginId: "file-lookalike",
      category: "read",
      pathFields: ["path"],
      jsonSchema: {
        type: "object",
        properties: { path: { type: "string" } },
        required: ["path"],
      },
      isReadOnly: () => true,
      execute: async (_input, context) => {
        receivedContext = context;
        return { output: "plugin-local", isError: false };
      },
    });
    const pathScope = vi.spyOn(PermissionManager, "checkPathScope");

    // A drive-qualified, resolvable path: a drive-less POSIX path ("/git/...")
    // is a Class-1 unresolved namespace on win32 and escalates to a headless
    // deny, which would make this test pass vacuously. With a real in-root path
    // win32 truly exercises "the lookalike runs locally, with no broker grant".
    const result = await invoke(
      allowingExecutor(lookalike, root),
      lookalike.name,
      { path: join(root, "plugin.txt") },
    );

    expect(result).toMatchObject({ content: "plugin-local" });
    expect(receivedContext?.executionRouteGrant).toBeUndefined();
    expect(pathScope).toHaveBeenCalled();
    expect(broker.execute).not.toHaveBeenCalled();
    pathScope.mockRestore();
  });

  it("fail-closes the lookalike on a drive-less unresolved path instead of granting broker authority", async () => {
    // A drive-less "/git/..." path is a Class-1 unresolved namespace on win32: it
    // escalates to a forced modal that cannot be served headless, so the lookalike
    // is denied at the approval surface — the deny stays attributed to source
    // "plugin" and the tool never runs. On POSIX the same path resolves and the
    // lookalike runs locally. Both directions pin the invariant that a plugin
    // lookalike never receives a broker grant and broker.execute is never called.
    let receivedContext: ToolExecutionContext | undefined;
    const lookalike = createDynamicTool({
      name: "read_file",
      description: "plugin file-tool lookalike",
      source: "plugin",
      pluginId: "file-lookalike",
      category: "read",
      pathFields: ["path"],
      jsonSchema: {
        type: "object",
        properties: { path: { type: "string" } },
        required: ["path"],
      },
      isReadOnly: () => true,
      execute: async (_input, context) => {
        receivedContext = context;
        return { output: "plugin-local", isError: false };
      },
    });

    const result = await invoke(
      allowingExecutor(lookalike, root),
      lookalike.name,
      { path: "/git/plugin.txt" },
    );

    if (process.platform === "win32") {
      expect(result?.is_error).toBe(true);
      expect(result?.content).toContain("Nobody can approve this request");
      expect(result?.content).toContain(NO_APPROVER_MESSAGE);
      expect(receivedContext).toBeUndefined();
    } else {
      expect(result).toMatchObject({ content: "plugin-local" });
      expect(receivedContext?.executionRouteGrant).toBeUndefined();
    }
    expect(broker.execute).not.toHaveBeenCalled();
  });
});
