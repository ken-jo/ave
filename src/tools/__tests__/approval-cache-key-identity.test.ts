import { setReviewerForTest, wireJudgeForTest } from "../../__tests__/support/reviewer-judge.js";
/** Opted-in approval memory follows target scope; new arguments still need a fresh review no riskier than the stored verdict.
 * Unscoped tools keep exact-argument memory, and recorded identity comes only from the host pending snapshot. */
import { beforeAll, afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { configureHostResources } from "../../main/host-resources.js";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, dirname, join } from "node:path";
import * as filesystemPath from "../../shared/shell-filesystem-path.js";
import * as shellDirectory from "../../permissions/shell-working-directory-identity.js";
import { cleanupTmpDir } from "../../__tests__/support/tmp-dir-teardown.js";
import { ApprovalGate, type ApprovalRequest } from "../../permissions/approval-gate.js";
import { PermissionManager } from "../../permissions/permission-manager.js";
import { makeRecentlyDeniedStore } from "../../__tests__/support/recently-denied.js";
import { RuleBasedRiskClassifier, type ToolInvocationContext } from "../../permissions/reviewer/risk-classifier.js";
import { VerdictCache } from "../../permissions/reviewer/verdict-cache.js";
import {
  __resetSessionStoreForTest,
  approvalCacheKeyIdentity,
  canonicalStringify,
  captureApprovalWorkingDirectory,
  captureFileWriteApprovalDirectory,
  type ApprovalCacheKeyIdentity,
  getUserApprovalGeneration,
  lookupUserDecision,
  recordApproval,
} from "../../permissions/user-approval-store.js";
import { ToolUnavailableError, type ToolTrustOrigin } from "../types.js";
import type { Tool } from "../base.js";
import { createDynamicTool } from "../base.js";
import { ToolExecutor } from "../executor.js";
import { ApplyPatchTool, DeleteFileTool, EditFileTool, MoveFileTool, MultiEditTool, ReadFileTool, WriteFileTool } from "../file-tools.js";
import { tryUserApprovalMemorySkip } from "../pipeline/approval-memory-skip.js";
import { approvalIdentityFor } from "../pipeline/display-mask.js";
import { ToolRegistry } from "../registry.js";
import { createRoutineScheduleTool } from "../routine-schedule.js";
import { createWebFetchTool } from "../web-fetch.js";
import { userPermissionContext } from "./tool-context-fixture.js";
import { t } from "../../i18n/index.js";

type CardAnswer = "allow-once" | "allow-session" | "allow-always" | "deny-exact" | "deny-once";

// Windows path admission pins through the shipped path-kind helper; boot configures its resources first.
beforeAll(() => configureHostResources({ resourcePath: join(process.cwd(), "resources"), isPackaged: false }));

describe("remembered decisions keyed on the tool's opted-in memory scope", () => {
  let dir: string;
  let aveHomeDir: string;
  let prevAveHome: string | undefined;

  let reviewerCache: VerdictCache | undefined;

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), "ave-memory-scope-"));
    aveHomeDir = mkdtempSync(join(tmpdir(), "ave-home-memory-scope-"));
    prevAveHome = process.env.AVE_HOME;
    process.env.AVE_HOME = aveHomeDir;
    __resetSessionStoreForTest();
  });

  afterEach(async () => {

    await reviewerCache?.flush();
    reviewerCache = undefined;
    if (prevAveHome === undefined) delete process.env.AVE_HOME;
    else process.env.AVE_HOME = prevAveHome;
    __resetSessionStoreForTest();
    await cleanupTmpDir(dir);
    await cleanupTmpDir(aveHomeDir);
  });

  /** One executor with a rule-based reviewer whose approval cards are answered like the desktop card:
   * persisted from the gate snapshot under the same eligibility gate as the record IPC, then resolved. */
  function harness(
    tools: Tool[],
    answer: () => CardAnswer = () => "allow-session",
    options: { reviewer?: boolean } = {},
  ) {
    const registry = new ToolRegistry();
    for (const tool of tools) registry.register(tool);
    const manager = new PermissionManager(join(dir, "permissions.json"));
    // These tests need an actual human grant before examining its later identity.
    // The conservative mode asks even when a recoverable project write is eligible.
    manager.setMode("strict");
    const rules = new RuleBasedRiskClassifier();
    const classify = vi.fn((ctx: ToolInvocationContext) => rules.classify(ctx));
    if (options.reviewer === false) {
      wireJudgeForTest(manager);
      // No reviewer: every card is an unassessed ask, which may be remembered exactly; the lane a tool without a memory scope always uses.
    } else {
      // Fresh target-wide inputs still use this reviewer before reusing consent.
      reviewerCache = new VerdictCache(join(aveHomeDir, "reviewer-cache.jsonl"));
      setReviewerForTest(manager, {
        classifier: { classify },
        cache: reviewerCache,
        recentlyDenied: makeRecentlyDeniedStore(join(aveHomeDir, "deferred.jsonl")),
      });
    }
    const cards: ApprovalRequest[] = [];
    const recordings: Promise<void>[] = [];
    const nativeWebContents = {
      isDestroyed: () => false,
      send: (channel: string, request: ApprovalRequest) => {
        if (channel !== "ave:approval:request") return;
        cards.push(request);
        recordings.push((async () => {
          const snapshot = gate.getRequestSnapshot(request.id)!;
          const choice = answer();
          const remember = choice === "deny-exact" || (choice === "allow-session" && snapshot.persistentAllowAllowed);
          const record = (guard?: Parameters<typeof recordApproval>[4]) => recordApproval(snapshot.toolName, canonicalStringify(snapshot.args), snapshot.source, {
            decision: choice === "deny-exact" ? "deny" : "allow",
            scope: choice === "allow-session" ? "session" : "persistent",
            // As the record handler does: a session allow is the root conversation's.
            ...(choice === "allow-session" ? { sessionId: snapshot.sessionId } : {}),
            ...(choice === "allow-always" ? { projectCwd: snapshot.projectCwd } : {}),
            verdictAtApproval: snapshot.verdictAtApproval,
            nlJustification: null,
            trustOrigin: snapshot.trustOrigin,
            approvalCacheKey: approvalCacheKeyIdentity(snapshot.approvalCacheKey, snapshot.approvalMemory),
            ...(choice === "deny-exact" ? {} : {
              workingDirectoryIdentity: snapshot.workingDirectoryIdentity,
              riskCeilingAtApproval: snapshot.riskCeilingAtApproval,
            }),
          }, guard);
          if (remember) await record();
          if (choice === "allow-always") {
            expect(snapshot.persistentAllowAllowed).toBe(true);
            expect(gate.stageAllowSave(request.id, async (guard) => {
              const from = getUserApprovalGeneration();
              await record(guard);
              return { ok: true, store: "exact", from, to: getUserApprovalGeneration(), scope: "persistent" };
            })).toBe(true);
          }
          gate.resolveFromDesktopRenderer(request.id, {
            requestId: request.id,
            choice: choice === "deny-exact" || choice === "deny-once" ? "deny-once" : choice === "allow-always" ? choice : "allow-once",
            nonce: request.nonce,
            hmac: request.hmac,
          }, nativeWebContents as never);
        })());
      },
    };
    const gate = new ApprovalGate(nativeWebContents as never);
    const approvalInputs = vi.spyOn(gate, "requestAndWait");
    const executor = new ToolExecutor(registry, undefined, manager, undefined, gate, undefined);
    let seq = 0;
    const run = async (
      name: string,
      input: Record<string, unknown>,
      trustOrigin: ToolTrustOrigin = "user-keyboard",
      executionCwd = dir,
    ) => {
      const [result] = await executor.executeAll(
        [{ id: `call-${seq += 1}`, name, input }],
        {
          sessionId: "memory-scope",
          executionCwd,
          permissionContext: userPermissionContext({ trustOrigin, additionalDirectories: [executionCwd] }),
        },
      );
      await Promise.all(recordings);
      return result;
    };
    const reviewedUrls = () => classify.mock.calls.map(([ctx]) => (ctx.finalInput as { url?: string }).url);
    const reviewedTools = () => classify.mock.calls.map(([ctx]) => ctx.toolName);
    return { cards, run, reviewedUrls, reviewedTools, approvalInputs, manager };
  }

  it.skipIf(process.platform !== "win32")("reuses a project write approval across Windows project spellings", async () => {
    const slashCwd = dir.toLowerCase().replaceAll("\\", "/");
    const nativeCwd = dir.replace(/^[a-z]:/i, (drive) => drive.toUpperCase());
    let first = true;
    const tool = new WriteFileTool();
    const { cards, run } = harness([tool, new ReadFileTool()], () => {
      if (!first) return "deny-once";
      first = false;
      return "allow-always";
    }, { reviewer: false });
    const input = { path: "chat-w.txt", content: "approved content" };

    expect((await run("write_file", input, "llm-tool-arg", slashCwd)).is_error).toBeUndefined();
    expect(cards).toHaveLength(1);
    const lookup = async (cwd: string) => {
      const { approvalCacheKey, approvalMemory } = await approvalIdentityFor(tool, input, cwd);
      return lookupUserDecision(tool.name, canonicalStringify(input), tool.source, "llm-tool-arg",
        approvalCacheKeyIdentity(approvalCacheKey, approvalMemory), cwd);
    };
    expect(await lookup(slashCwd)).toMatchObject({
      decision: "allow", scope: "persistent", approvalCacheKey: `write_file:path:${slashCwd}/${input.path}`,
    });
    expect.soft(await lookup(nativeCwd)).toMatchObject({ decision: "allow", scope: "persistent" });
    const { approvalCacheKey, approvalMemory } = await approvalIdentityFor(tool, input, nativeCwd);
    expect.soft(await tryUserApprovalMemorySkip(tool.name, tool.source, tool.category, tool.pathFields, input,
      nativeCwd, [nativeCwd], [], userPermissionContext({ trustOrigin: "llm-tool-arg", approvalMemory }),
      approvalCacheKey, {}, "raw-project-root")).toMatchObject({ decision: "allow" });
    expect((await run("read_file", { path: input.path }, "llm-tool-arg", nativeCwd)).is_error).toBeUndefined();
    expect((await run("write_file", input, "llm-tool-arg", nativeCwd)).is_error).toBeUndefined();
    expect(cards).toHaveLength(1);
  });

  it.runIf(process.platform === "win32")("requires the same physical project identity for saved file-write approval", async () => {
    const cwd = dir.toLowerCase().replaceAll("\\", "/");
    const otherProject = join(dirname(dir), basename(dir).toUpperCase());
    const nativeCapture = shellDirectory.captureShellWorkingDirectoryIdentity;
    const physical = nativeCapture(cwd);
    if (physical === undefined) throw new Error("Fixture directory identity is unavailable");
    // Model the two file IDs returned by a case-sensitive directory. This host's temp parent is case-insensitive.
    const directoryEvidence = vi.spyOn(shellDirectory, "captureShellWorkingDirectoryIdentity")
      .mockImplementation((path, batch) => path === otherProject
        ? { realpath: otherProject, dev: physical.dev, ino: physical.ino + 1n }
        : nativeCapture(path, batch));
    try {
      const tool = new WriteFileTool();
      const { run } = harness([tool], () => "allow-always", { reviewer: false });
      const input = { path: join(dir, "shared.txt"), content: "saved" };
      expect((await run("write_file", input, "llm-tool-arg", cwd)).is_error).toBeUndefined();
      const { approvalCacheKey, approvalMemory } = await approvalIdentityFor(tool, input, cwd);
      const identity = approvalCacheKeyIdentity(approvalCacheKey, approvalMemory);
      const lookup = (project: string) => lookupUserDecision(tool.name, canonicalStringify(input), tool.source,
        "llm-tool-arg", identity, project);
      expect(await lookup(dir)).toMatchObject({ decision: "allow" });
      expect(await lookup(otherProject)).toBeNull();
    } finally {
      directoryEvidence.mockRestore();
    }
  });

  it.runIf(process.platform === "win32").each(["uppercase drive", "equivalent casing", "unproven casing"])(
    "checks an older deny with %s before using a remembered write",
    async (spelling) => {
      const cwd = dir.toLowerCase().replaceAll("\\", "/");
      const tool = new WriteFileTool();
      const { run } = harness([tool], () => "allow-always", { reviewer: false });
      const input = { path: "shared.txt", content: "saved" };
      const { approvalCacheKey, approvalMemory } = await approvalIdentityFor(tool, input, cwd);
      const args = canonicalStringify(input);
      const trustOrigin = "llm-tool-arg";
      const identity = approvalCacheKeyIdentity(approvalCacheKey, approvalMemory);
      const lookup = () => lookupUserDecision(tool.name, args, tool.source, trustOrigin, identity, cwd);
      expect((await run("write_file", input, trustOrigin, cwd)).is_error).toBeUndefined();
      expect(await lookup()).toMatchObject({ decision: "allow" });

      const path = `${cwd}/${input.path}`;
      const legacyPath = spelling === "uppercase drive" ? `${path.charAt(0).toUpperCase()}${path.slice(1)}` : path.toUpperCase();
      const scope = { kind: "path", path: legacyPath };
      await recordApproval(tool.name, args, tool.source, {
        scope: "persistent", decision: "deny", nlJustification: null, verdictAtApproval: "low", trustOrigin,
        approvalCacheKey: {
          ...(spelling === "unproven casing" ? {} : { key: `write_file:path:${legacyPath}` }),
          memoryKey: `file-write-path:${canonicalStringify({ scope, executionPlan: null })}`,
        },
      });
      __resetSessionStoreForTest();
      const remembered = await lookup();
      if (spelling !== "unproven casing") expect(remembered).toMatchObject({ decision: "deny" });
      else expect(remembered).toBeNull();
    },
  );

  it.runIf(process.platform === "win32").each(["persistent", "global"] as const)(
    "reuses an existing %s write approval for its original request",
    async (scope) => {
      const cwd = dir.toLowerCase().replaceAll("\\", "/");
      const input = { path: "existing.txt", content: "approved content" };
      const tool = new WriteFileTool();
      const trustOrigin = "llm-tool-arg";
      const { approvalCacheKey, approvalMemory } = await approvalIdentityFor(tool, input, cwd);
      if (approvalMemory.kind !== "key") throw new Error("Expected file-write memory");
      const project = captureApprovalWorkingDirectory(cwd);
      await recordApproval(tool.name, canonicalStringify(input), tool.source, {
        scope, decision: "allow", nlJustification: null, verdictAtApproval: "high",
        riskCeilingAtApproval: "medium", trustOrigin,
        ...(scope === "persistent" ? { projectCwd: project.path, workingDirectoryIdentity: project.identity } : {}),
        approvalCacheKey: {
          key: approvalCacheKey,
          memoryKey: `file-write-path:${canonicalStringify({ scope: approvalMemory.scope, executionPlan: null })}`,
        },
      });
      __resetSessionStoreForTest();

      const identity = approvalCacheKeyIdentity(approvalCacheKey, approvalMemory);
      expect(await lookupUserDecision(tool.name, canonicalStringify(input), tool.source, "user-keyboard", identity, cwd)).toBeNull();
      const { cards, run } = harness([tool], () => "deny-once", { reviewer: false });
      expect((await run(tool.name, input, trustOrigin, cwd)).is_error).toBeUndefined();
      expect(cards).toHaveLength(0);
    },
  );

  it.runIf(process.platform === "win32").each(["current", "original"] as const)(
    "keeps the %s deny on its own file in a case-sensitive directory",
    async (format) => {
      const cwd = dir.toLowerCase().replaceAll("\\", "/");
      const deniedInput = { path: "Note.txt", content: "denied" };
      const allowedInput = { path: "note.txt", content: "allowed" };
      const trustOrigin = "llm-tool-arg";
      const tool = new WriteFileTool();
      // Use two real file IDs without changing the host directory’s case-sensitivity setting.
      const physicalDeny = join(dir, "denied-target.txt");
      const physicalAllow = join(dir, "allowed-target.txt");
      writeFileSync(physicalDeny, "denied");
      writeFileSync(physicalAllow, "allowed");
      const nativeResolve = filesystemPath.resolvePhysicalFilesystemPath;
      const fixtureSpelling = (path: string) => path.replaceAll("\\", "/");
      const native = vi.spyOn(filesystemPath, "resolvePhysicalFilesystemPath")
        .mockImplementation((path, base, limit) => fixtureSpelling(path) === `${cwd}/Note.txt` ? physicalDeny
          : fixtureSpelling(path) === `${cwd}/note.txt` ? physicalAllow : nativeResolve(path, base, limit));
      try {
        const getIdentity = (input: Record<string, unknown>) => approvalIdentityFor(tool, input, cwd);
        const project = captureApprovalWorkingDirectory(cwd);
        const directory = captureFileWriteApprovalDirectory(cwd);
        if (directory === undefined) throw new Error("Expected physical project identity");
        const denied = await getIdentity(deniedInput);
        const allowed = await getIdentity(allowedInput);
        if (denied.approvalMemory.kind !== "key") throw new Error("Expected file-write memory");
        const write = (input: Record<string, unknown>, identity: ApprovalCacheKeyIdentity | undefined,
          decision: "allow" | "deny", workingDirectory: typeof project) => recordApproval(tool.name, canonicalStringify(input), tool.source, {
          scope: "persistent", decision, nlJustification: null, verdictAtApproval: "medium", trustOrigin,
          approvalCacheKey: identity, projectCwd: workingDirectory.path, workingDirectoryIdentity: workingDirectory.identity,
        });
        const deniedIdentity = approvalCacheKeyIdentity(denied.approvalCacheKey, denied.approvalMemory);
        const allowedIdentity = approvalCacheKeyIdentity(allowed.approvalCacheKey, allowed.approvalMemory);
        await write(deniedInput, format === "current" ? deniedIdentity : {
          key: denied.approvalCacheKey,
          memoryKey: `file-write-path:${canonicalStringify({ scope: denied.approvalMemory.scope, executionPlan: null })}`,
        }, "deny", format === "current" ? directory : project);
        await write(allowedInput, allowedIdentity, "allow", directory);
        __resetSessionStoreForTest();

        const lookup = (input: Record<string, unknown>, identity: ApprovalCacheKeyIdentity | undefined) =>
          lookupUserDecision(tool.name, canonicalStringify(input), tool.source, trustOrigin, identity, cwd);
        expect(await lookup(deniedInput, deniedIdentity)).toMatchObject({ decision: "deny" });
        expect(await lookup(allowedInput, allowedIdentity)).toMatchObject({ decision: "allow" });
        // Two spellings with one native binding still respect the denial.
        native.mockImplementation((path, base, limit) => fixtureSpelling(path) === `${cwd}/Note.txt` || fixtureSpelling(path) === `${cwd}/note.txt`
          ? physicalDeny : nativeResolve(path, base, limit));
        const alias = await getIdentity(allowedInput);
        expect(await lookup(allowedInput, approvalCacheKeyIdentity(alias.approvalCacheKey, alias.approvalMemory)))
          .toMatchObject({ decision: "deny" });
      } finally {
        native.mockRestore();
      }
    },
  );

  /** The real web_fetch identity (keys + schema), with the network stubbed out. */
  function webFetch(execute = vi.fn(async () => ({ output: "ok", isError: false }))) {
    const real = createWebFetchTool(vi.fn() as unknown as typeof fetch);
    const execution = vi.spyOn(real, "execute").mockImplementation(execute);
    return { tool: real, execute: execution };
  }

  it("shares one path memory identity across native text write tools", async () => {
    const path = join(dir, "shared.txt");
    const calls: Array<[Tool, Record<string, unknown>]> = [
      [new WriteFileTool(), { path, content: "next" }],
      [new EditFileTool(), { path, oldText: "old", newText: "next" }],
      [new MultiEditTool(), { path, replacements: [{ oldText: "old", newText: "next" }] }],
      [new ApplyPatchTool(), { patch: `*** Begin Patch\n*** Add File: ${path}\n+next\n*** End Patch` }],
    ];
    const identities = await Promise.all(calls.map(([tool, input]) => approvalIdentityFor(tool, input, dir)));
    expect(identities[0].approvalMemory.kind).toBe("key");
    for (const identity of identities) expect(identity.approvalMemory).toEqual(identities[0].approvalMemory);
    const other = await approvalIdentityFor(new WriteFileTool(), { path: join(dir, "other.txt"), content: "next" }, dir);
    expect(other.approvalMemory).not.toEqual(identities[0].approvalMemory);
  });

  it("uses a session path approval across native text write tools after fresh risk review", async () => {
    const tools = [new WriteFileTool(), new EditFileTool(), new MultiEditTool(), new ApplyPatchTool()];
    const executed = tools.map((tool) => vi.spyOn(tool, "execute").mockResolvedValue({ output: "ok", isError: false }));
    const { cards, run } = harness(tools);
    const path = join(dir, "shared.txt");
    await run("write_file", { path, content: "first" });
    expect(cards).toHaveLength(1);
    expect(cards[0].approvalMemory).toMatchObject({ kind: "key", scope: { kind: "path" } });
    expect((await run("edit_file", { path, oldText: "first", newText: "second" })).is_error).toBeUndefined();
    expect((await run("multi_edit", { path, replacements: [{ oldText: "second", newText: "third" }] })).is_error).toBeUndefined();
    expect((await run("apply_patch", { patch: `*** Begin Patch\n*** Add File: ${path}\n+fourth\n*** End Patch` })).is_error).toBeUndefined();
    expect(cards).toHaveLength(1);
    for (const execute of executed) expect(execute).toHaveBeenCalledTimes(1);
    await run("apply_patch", { patch: `*** Begin Patch\n*** Add File: ${path}\n+fifth\n*** End Patch` });
    expect(cards).toHaveLength(1);
    await run("write_file", { path: join(dir, "other.txt"), content: "other" });
    expect(cards).toHaveLength(2);
  });

  it("freshly reviews a different text write tool even when its raw arguments are identical", async () => {
    const write = new WriteFileTool();
    const edit = new EditFileTool();
    vi.spyOn(write, "execute").mockResolvedValue({ output: "ok", isError: false });
    const edited = vi.spyOn(edit, "execute").mockResolvedValue({ output: "ok", isError: false });
    const { cards, run, reviewedTools } = harness([write, edit]);
    const input = { path: join(dir, "shared.txt"), content: "first", oldText: "first", newText: "second" };
    await run("write_file", input);
    expect(cards).toHaveLength(1);
    await run("edit_file", input);
    expect(cards).toHaveLength(1);
    expect(edited).toHaveBeenCalledTimes(1);
    expect(reviewedTools()).toContain("edit_file");
  });

  it("does not reuse a session edit approval for a delete patch of the same home file", async () => {
    const edit = new EditFileTool();
    const patch = new ApplyPatchTool();
    vi.spyOn(edit, "execute").mockResolvedValue({ output: "ok", isError: false });
    vi.spyOn(patch, "execute").mockResolvedValue({ output: "ok", isError: false });
    const { cards, run } = harness([edit, patch]);
    await run("edit_file", { path: "~/notes.txt", oldText: "old", newText: "next" });
    expect(cards).toHaveLength(1);
    await run("apply_patch", { patch: "*** Begin Patch\n*** Delete File: ~/notes.txt\n*** End Patch" });
    expect(cards).toHaveLength(2);
    expect(cards[1].approvalMemory).toMatchObject({ kind: "key", scope: { kind: "paths" } });
  });

  it("partitions delete patches from update patches with the same touched path set", async () => {
    const tool = new ApplyPatchTool();
    const update = "*** Begin Patch\n*** Update File: a.txt\n@@\n-old\n+new\n*** Update File: b.txt\n@@\n-old\n+new\n*** End Patch";
    const deletion = "*** Begin Patch\n*** Delete File: a.txt\n*** Delete File: b.txt\n*** End Patch";
    const editIdentity = await approvalIdentityFor(tool, { patch: update }, dir);
    const deleteIdentity = await approvalIdentityFor(tool, { patch: deletion }, dir);
    expect(deleteIdentity.approvalMemory).not.toEqual(editIdentity.approvalMemory);
  });

  it("remembers a browser origin independently of the invocation's concrete tab and document", async () => {
    let tabId = "tab-1";
    let documentId = 1;
    const tool = createDynamicTool({
      name: "browser_click",
      description: "Acts on the approved page",
      source: "builtin",
      category: "write",
      jsonSchema: { type: "object" },
      approvalMemoryScope: () => Object.assign({ kind: "browser-origin" as const, origin: "https://a.example:443", tabOpener: "agent" as const }, { tabId, documentId }),
      execute: async () => ({ output: "ok", isError: false }),
    });
    const first = (await approvalIdentityFor(tool, {}, dir)).approvalMemory;
    tabId = "tab-2";
    documentId = 9;
    const second = (await approvalIdentityFor(tool, {}, dir)).approvalMemory;
    expect(first.kind).toBe("key");
    expect(second.kind).toBe("key");
    if (first.kind !== "key" || second.kind !== "key") throw new Error("Expected scoped approval identity");
    expect(second.key).toBe(first.key);
    expect(first.scope).toMatchObject({ tabId: "tab-1", documentId: 1 });
    expect(second.scope).toMatchObject({ tabId: "tab-2", documentId: 9 });
  });

  it("allow-session on one URL covers the same origin after a fresh review, not another host", async () => {
    const { tool, execute } = webFetch();
    const { cards, run, reviewedUrls } = harness([tool]);

    await run("web_fetch", { url: "https://a.example/x" });
    expect(cards).toHaveLength(1);
    expect(cards[0].approvalMemory).toMatchObject({ kind: "key", scope: { kind: "origin", origin: "https://a.example:443" } });

    await run("web_fetch", { url: "https://a.example:443/y?page=2" });
    expect(cards).toHaveLength(1);
    // The new arguments went through the reviewer before the grant was reused.
    expect(reviewedUrls()).toContain("https://a.example:443/y?page=2");

    await run("web_fetch", { url: "https://b.example/" });
    expect(cards).toHaveLength(2);
    expect(execute).toHaveBeenCalledTimes(3);
  });

  it.each([
    ["another scheme", "http://a.example/x"],
    ["another port", "https://a.example:8443/x"],
  ])("an origin approval does not cover %s", async (_label, url) => {
    const { tool } = webFetch();
    const { cards, run } = harness([tool]);
    await run("web_fetch", { url: "https://a.example/x" });
    await run("web_fetch", { url });
    expect(cards).toHaveLength(2);
  });

  it("uses a normal card when an exfiltration assessment exceeds the origin approval", async () => {
    const { tool, execute } = webFetch();
    const { cards, run, approvalInputs } = harness([tool]);
    await run("web_fetch", { url: "https://a.example/x" });
    await run("web_fetch", { url: "https://a.example/x?token=sk-live-0123456789abcdefghijklmnop" });
    expect(cards).toHaveLength(2);
    expect(cards[1].allowedChoices).toBeUndefined();
    expect(approvalInputs.mock.calls[1]![0].forceExplicit).not.toBe(true);
    expect(cards[1].reason).toContain("exfiltration");
    await run("web_fetch", { url: "https://a.example/x?token=sk-live-0123456789abcdefghijklmnop" });
    expect(cards).toHaveLength(2);
    expect(execute).toHaveBeenCalledTimes(3);
  });

  describe("without a configured reviewer", () => {
    it("reuses a rules-only origin approval for a benign new path after the rule check", async () => {
      const { tool, execute } = webFetch();
      const { cards, run } = harness([tool], undefined, { reviewer: false });
      await run("web_fetch", { url: "https://a.example/x" });
      expect(cards).toHaveLength(1);
      // An unreviewed prompt must not invent a completed reviewer assessment.
      expect(cards[0].reviewerVerdict).toBeUndefined();
      await run("web_fetch", { url: "https://a.example/docs/y" });
      expect(cards).toHaveLength(1);
      expect(execute).toHaveBeenCalledTimes(2);
    });

    it("asks again when the new query escalates under the rules", async () => {
      const { tool } = webFetch();
      const { cards, run, approvalInputs } = harness([tool], undefined, { reviewer: false });
      await run("web_fetch", { url: "https://a.example/x" });
      await run("web_fetch", { url: "https://a.example/x?token=sk-live-0123456789abcdefghijklmnop" });
      expect(cards).toHaveLength(2);
      expect(approvalInputs.mock.calls[1]![0].forceExplicit).not.toBe(true);
      expect(cards[1].allowedChoices).toBeUndefined();
    });

    it("asks for a row approved under a reviewer, which the rules alone cannot re-check", async () => {
      const { tool } = webFetch();
      const approved = { url: "https://a.example/x" };
      const identity = await approvalIdentityFor(tool, approved, dir);
      // A reviewer-assessed row: a verdict, no rules-only ceiling.
      await recordApproval("web_fetch", canonicalStringify(approved), "builtin", {
        scope: "session",
        sessionId: "memory-scope",
        verdictAtApproval: "low",
        nlJustification: null,
        trustOrigin: "user-keyboard",
        approvalCacheKey: approvalCacheKeyIdentity(identity.approvalCacheKey, identity.approvalMemory),
        workingDirectoryIdentity: captureApprovalWorkingDirectory(dir).identity,
      });
      // A one-shot answer to the new input leaves the original remembered row intact.
      const { cards, run } = harness([tool], () => "allow-once", { reviewer: false });
      await run("web_fetch", { url: "https://a.example/y" });
      expect(cards).toHaveLength(1);
      // The exact approved request is still its own decision.
      await run("web_fetch", approved);
      expect(cards).toHaveLength(1);
    });
  });

  it("a private-network fetch is remembered by exact URL only", async () => {
    const { tool } = webFetch();
    const privateInput = { url: "http://localhost:3000/a", allowPrivateNetwork: true };
    expect((await approvalIdentityFor(tool, privateInput, dir)).approvalMemory).toEqual({ kind: "args" });
    const { cards, run } = harness([tool]);
    await run("web_fetch", privateInput);
    await run("web_fetch", { url: "http://localhost:3000/b", allowPrivateNetwork: true });
    await run("web_fetch", { url: "http://localhost:3001/a", allowPrivateNetwork: true });
    expect(cards).toHaveLength(3);
    expect(cards.every((card) => card.approvalMemory?.kind === "args")).toBe(true);
  });

  it("an approval from one trust origin is never inherited by another", async () => {
    const { tool } = webFetch();
    const { cards, run } = harness([tool]);
    await run("web_fetch", { url: "https://a.example/x" }, "user-keyboard");
    await run("web_fetch", { url: "https://a.example/y" }, "llm-tool-arg");
    expect(cards).toHaveLength(2);
  });

  it("an exact deny applies across the whole origin and nowhere else", async () => {
    const { tool, execute } = webFetch();
    const { cards, run } = harness([tool], () => "deny-exact");
    expect((await run("web_fetch", { url: "https://a.example/x" })).is_error).toBe(true);
    expect((await run("web_fetch", { url: "https://a.example/other" })).is_error).toBe(true);
    expect(cards).toHaveLength(1);
    await run("web_fetch", { url: "https://b.example/" });
    expect(cards).toHaveLength(2);
    expect(execute).not.toHaveBeenCalled();
  });

  it("a path approval covers repeat writes of that path, not another path or a delete", async () => {
    const { cards, run } = harness([new WriteFileTool(), new DeleteFileTool()]);
    const target = join(dir, "notes.md");
    expect((await run("write_file", { path: target, content: "one" })).is_error).toBeUndefined();
    expect((await run("write_file", { path: target, content: "two" })).is_error).toBeUndefined();
    expect(cards).toHaveLength(1);
    expect(cards[0].approvalMemory).toMatchObject({ kind: "key", scope: { kind: "path", path: target } });
    await run("write_file", { path: join(dir, "other.md"), content: "one" });
    expect(cards).toHaveLength(2);
    await run("delete_file", { path: target });
    expect(cards).toHaveLength(3);
    expect(cards[2].toolName).toBe("delete_file");
  });

  it("a move approval without overwrite never covers a move that overwrites", async () => {
    writeFileSync(join(dir, "a.txt"), "a");
    const { cards, run } = harness([new MoveFileTool()]);
    const move = { sourcePath: join(dir, "a.txt"), destinationPath: join(dir, "b.txt") };
    await run("move_file", move);
    expect(cards[0].approvalMemory).toMatchObject({ scope: { kind: "transfer", overwrite: false } });
    await run("move_file", { ...move, overwrite: true });
    expect(cards).toHaveLength(2);
    expect(cards[1].approvalMemory).toMatchObject({ scope: { kind: "transfer", overwrite: true } });
  });

  it("a read approval of a path never answers for a write to it", async () => {
    const target = join(dir, "notes.md");
    writeFileSync(target, "content");
    const read = new ReadFileTool();
    expect((await approvalIdentityFor(read, { path: target }, dir)).approvalMemory).toEqual({ kind: "args" });
    await recordApproval("read_file", canonicalStringify({ path: target }), "builtin", {
      scope: "session", sessionId: "memory-scope", verdictAtApproval: "low", nlJustification: null, trustOrigin: "user-keyboard",
    });
    const { cards, run } = harness([read, new WriteFileTool()]);
    await run("write_file", { path: target, content: "changed" });
    expect(cards).toHaveLength(1);
    expect(cards[0].toolName).toBe("write_file");
  });

  it("a tool without a memory scope keeps exact-args matching", async () => {
    const execute = vi.fn(async () => ({ output: "ok", isError: false }));
    const probe = createDynamicTool({
      name: "shell_probe", description: "probe", source: "builtin", category: "shell",
      jsonSchema: { type: "object", properties: { target: { type: "string" } }, required: ["target"] },
      execute,
    });
    const { cards, run } = harness([probe], undefined, { reviewer: false });
    await run("shell_probe", { target: "a" });
    await run("shell_probe", { target: "a" });
    expect(cards).toHaveLength(1);
    await run("shell_probe", { target: "b" });
    expect(cards).toHaveLength(2);
    expect(cards[0].approvalMemory).toEqual({ kind: "args" });
  });

  it("names a tool that cannot run here as unavailable, not as bad input, and offers no rerun of it", async () => {
    const execute = vi.fn(async () => ({ output: "ok", isError: false }));
    const probe = (name: string, failure: Error) => createDynamicTool({
      name, description: "probe", source: "builtin", category: "shell",
      jsonSchema: { type: "object", properties: { command: { type: "string" } }, required: ["command"] },
      approvalMemoryScope: () => { throw failure; },
      execute,
    });
    const { cards, run, manager } = harness([
      probe("unavailable_probe", new ToolUnavailableError("Terminal requires the OS tool sandbox")),
      probe("bad_input_probe", new Error("command must not be empty")),
    ]);
    const unavailable = await run("unavailable_probe", { command: "Get-Location" });
    expect(unavailable).toMatchObject({ is_error: true });
    expect(unavailable.content).toBe(t("be_executor.toolUnavailable", { name: "unavailable_probe", error: "Terminal requires the OS tool sandbox" }));
    expect(await manager.getRecentlyDenied()!.list()).toEqual([]);
    const badInput = await run("bad_input_probe", { command: "" });
    expect(badInput.content).toBe(t("be_executor.invalidToolInput", { name: "bad_input_probe", error: "command must not be empty" }));
    expect(await manager.getRecentlyDenied()!.list()).toEqual([]);
    expect(execute).not.toHaveBeenCalled();
    expect(cards).toHaveLength(0);
  });

  it("declaring only a policy approvalCacheKey never widens memory", async () => {
    const tool = createRoutineScheduleTool({} as never, { projectRootForSession: () => undefined, chatForSession: () => undefined, removeRoutine: async () => false });
    expect(await approvalIdentityFor(tool, { execution: "notification-only", schedule: {} }, dir)).toEqual({
      approvalCacheKey: "routine_schedule:action:add:connect:no:scope:deny-all",
      approvalMemory: { kind: "args" },
    });
  });
});
