import { mkdtempSync, mkdirSync, renameSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { beforeAll, describe, expect, it, vi } from "vitest";
import { t } from "../../i18n/index.js";

const warn = vi.hoisted(() => vi.fn());
vi.mock("../../lib/logger.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../../lib/logger.js")>();
  return { ...actual, createLogger: (name: string) => ({ ...actual.createLogger(name), warn }) };
});
import { compileHookMatcher, hookMatcherError } from "../hook-discovery.js";
import * as hookDiscovery from "../hook-discovery.js";
import { parseHookConfig } from "../hook-config.js";
import { bindHookConfigPaths } from "../hook-config-trust.js";
import { buildHookRegistry } from "../hook-registry.js";
import { ScriptHookManager } from "../script-hook-manager.js";
import { collectHookMatcherDiagnostics } from "../hook-matcher-diagnostics.js";
import { listHookTrustState } from "../hook-trust-commands.js";
import { hookJsonInput, lifecycleMatcherSubject } from "../hook-contract.js";
import { wireHookSystem } from "../../boot/steps/hook-system-wiring.js";
import { cleanupTmpDir } from "../../__tests__/support/tmp-dir-teardown.js";
import type { NotificationService } from "../../main/notification-service.js";
import { configureHostResources } from "../../main/host-resources.js";

const COMMAND = resolve(__dirname, "../../../test/fixtures/hooks/contract-command.cjs");
const PAYLOAD = { toolName: "read_file", source: "builtin" as const, category: "read" as const,
  input: {}, sessionId: "session-example", trustOrigin: "user-keyboard" as const };

// Windows reads the admin policy through a native helper; an uncomposed host reads it as unreadable and closes user hooks.
beforeAll(() => configureHostResources({ resourcePath: resolve("resources"), isPackaged: false }));

describe("hook matcher safety", () => {
  it.each([
    "(?:.|.)".repeat(36) + "!",
    "(?:a|aa)".repeat(30),
    "(?:\\w|\\w)".repeat(25),
    "(?:.|.)".repeat(3),
    "(?:a|(?:b|c))".repeat(2),
    "(?=a+)a+a+",
    "[^][^][^]a*a*a*!",
    "(?<n>a)\\k<n>",
    "(?<=a+)a+a+",
    "a{1,2}a?a+",
  ])("refuses grouped choice explosions without evaluating them: %s", async (matcher) => {
    const constructor = vi.spyOn(globalThis, "RegExp");
    try {
      expect(hookMatcherError(matcher)).toBeDefined();
      expect(constructor).not.toHaveBeenCalled();
    } finally {
      constructor.mockRestore();
    }
    for (const event of ["PreToolUse", "PermissionRequest"] as const) {
      const parsed = parseHookConfig({ hooks: { [event]: [{ matcher, hooks: [{ type: "command", command: ["node", COMMAND] }] }] } });
      const manager = new ScriptHookManager();
      bindHookConfigPaths(parsed.entries, dirname(COMMAND));
      manager.setTrustedRegistry([], parsed.entries);
      const result = await (event === "PreToolUse" ? manager.runPreToolUse(PAYLOAD) : manager.runPermissionRequest(PAYLOAD));
      expect(result).toMatchObject({ decision: "deny", results: [] });
      expect(result.reason).toContain(JSON.stringify(matcher));
    }
  });

  it("allows a third choice only with a leading anchor and no top-level alternative", () => {
    for (const pattern of ["^a*a*a*!", "^(?:a|aa)a*a*!", "^a*a*\\|a*!", "^a*a*[|]a*!"]) {
      expect(hookMatcherError(pattern), pattern).toBeUndefined();
    }
    for (const pattern of ["a*a*a*!", "^a*a*a*!|b", "^b|a*a*a*!", "^a*a*a*a*!", "(?:a|aa)(?:a|aa)a*!", "^(?:a|aa)(?:a|aa)a*a*!"]) {
      expect(hookMatcherError(pattern), pattern).toBeDefined();
    }
  });

  it.each(["script", "config"] as const)("ignores user-disabled forensic %s copies but retains system quarantine guards", async (kind) => {
    const dir = mkdtempSync(join(tmpdir(), "hook-forensic-"));
    try {
      const disabledDir = join(dir, ".disabled");
      mkdirSync(disabledDir);
      const fileName = kind === "script" ? "pre-guard.sh" : "hooks.json";
      const content = kind === "script" ? "#!/bin/sh\n# ave-hook-matcher: *danger*\nexit 0\n" : JSON.stringify({ hooks: {
        PreToolUse: [{ matcher: "*danger*", hooks: [{ type: "command", command: ["node", COMMAND] }] }],
      } });
      // A previous rejection occupies the canonical name; the next rejection keeps a timestamped copy.
      writeFileSync(join(disabledDir, fileName), kind === "script" ? "#!/bin/sh\nexit 0\n" : "{}");
      writeFileSync(join(dir, fileName), content);
      const hook = kind === "script" ? hookDiscovery.discoverHooks(dir)[0] : { path: join(dir, fileName), fileName, hookType: "pre" as const, sha256: "hash", size: 1 };
      const forensic = await hookDiscovery.disableHook(hook, disabledDir, "user");
      expect(forensic).not.toBe(join(disabledDir, fileName));
      const manager = new ScriptHookManager();
      let diagnostics = collectHookMatcherDiagnostics(dir, disabledDir);
      expect(diagnostics.notices).toEqual([]);
      manager.setMatcherGuards(diagnostics.guards);
      expect(await manager.runPreToolUse(PAYLOAD)).toMatchObject({ decision: "allow", results: [] });
      const listed = listHookTrustState({ hooksDir: dir, disabledDir, lockfilePath: join(dir, ".lockfile.json") });
      expect(listed.disabled.map((row) => row.fileName)).toContain(forensic.slice(disabledDir.length + 1));

      writeFileSync(join(disabledDir, fileName), content);
      diagnostics = collectHookMatcherDiagnostics(dir, disabledDir);
      expect(diagnostics.guards).toHaveLength(1);
      manager.setMatcherGuards(diagnostics.guards);
      expect(await manager.runPreToolUse(PAYLOAD)).toMatchObject({ decision: "deny", results: [] });
      expect(diagnostics.notices.join(" ")).not.toContain(forensic);
    } finally {
      await cleanupTmpDir(dir);
    }
  });

  it("lists every diagnostic guard even when active and quarantined configs coexist", async () => {
    const dir = mkdtempSync(join(tmpdir(), "hook-inventory-"));
    try {
      const disabledDir = join(dir, ".disabled");
      mkdirSync(disabledDir);
      for (const [directory, matcher] of [[dir, "["], [disabledDir, "*danger*"]] as const) {
        writeFileSync(join(directory, "pre-guard.sh"), `#!/bin/sh\n# ave-hook-matcher: ${matcher}\nexit 0\n`);
        writeFileSync(join(directory, "hooks.json"), JSON.stringify({ hooks: {
          PreToolUse: [{ matcher, hooks: [{ type: "command", command: ["node", COMMAND] }] }],
        } }));
      }
      const diagnostics = collectHookMatcherDiagnostics(dir, disabledDir);
      const listed = listHookTrustState({ hooksDir: dir, disabledDir, lockfilePath: join(dir, ".lockfile.json") });
      const rows = [...listed.active.map((row) => ({ row, directory: dir })), ...listed.disabled.map((row) => ({ row, directory: disabledDir }))];
      expect(rows).toHaveLength(4);
      expect(diagnostics.guards).toHaveLength(4);
      for (const { row, directory } of rows) {
        expect(row.errors?.join(" ")).toContain(directory === dir ? '"["' : '"*danger*"');
        expect(diagnostics.notices.join(" ")).toContain(join(directory, row.fileName));
      }
    } finally {
      await cleanupTmpDir(dir);
    }
  });

  it("exposes invalid matchers through the compiled path without a swallowing shortcut", () => {
    expect(() => compileHookMatcher("*danger*")).toThrow();
    expect(hookDiscovery).not.toHaveProperty("hookMatchesTool");
  });

  it.each(["PreToolUse", "PermissionRequest"] as const)("invalid %s config matcher denies every tool with its file and pattern", async (event) => {
    const manager = new ScriptHookManager();
    const parsed = parseHookConfig({ hooks: { [event]: [{ matcher: "*danger*", hooks: [{ type: "command", command: ["node", COMMAND, "echo"] }] }] } });
    bindHookConfigPaths(parsed.entries, dirname(COMMAND));
    manager.setTrustedRegistry([], parsed.entries);
    for (const toolName of ["read_file", "mcp__server__tool"]) {
      const result = await (event === "PreToolUse" ? manager.runPreToolUse({ ...PAYLOAD, toolName }) : manager.runPermissionRequest({ ...PAYLOAD, toolName }));
      expect(result.decision).toBe("deny");
      expect(result.reason).toContain("hooks.json");
      expect(result.reason).toContain("*danger*");
      expect(result.results).toEqual([]);
    }
  });

  it.each(["pre", "perm"] as const)("invalid legacy %s matcher retains a denial guard", async (event) => {
    const manager = new ScriptHookManager();
    manager.setTrustedHooks([{ path: `/home/alice/.config/ave/hooks/${event}-guard.sh`, fileName: `${event}-guard.sh`, hookType: event, matcher: "*danger*", sha256: "hash", size: 1 }]);
    const result = await (event === "pre" ? manager.runPreToolUse(PAYLOAD) : manager.runPermissionRequest(PAYLOAD));
    expect(result.decision).toBe("deny");
    expect(result.reason).toContain(`${event}-guard.sh`);
    expect(result.reason).toContain("*danger*");
  });

  it.each([
    ["a file that is no JSON", "{", "off"],
    ["a wrong matcher of a tool event", { PreToolUse: [{ matcher: "[", hooks: [{ type: "command", command: "node x" }] }] }, "refuses"],
    ["a wrong matcher of another event", { SessionStart: [{ matcher: "[", hooks: [{ type: "command", command: "node x" }] }] }, "off"],
    ["a wrong handler", { PreToolUse: [{ hooks: [{ type: "shell" }] }] }, "off"],
    ["an unknown event", { Unknown: [] }, "part"],
  ] as const)("says what %s means for the person", async (_name, hooks, effect) => {
    const dir = mkdtempSync(join(tmpdir(), "hook-fault-"));
    try {
      const text = typeof hooks === "string" ? hooks : JSON.stringify({ hooks });
      const disabledDir = join(dir, ".disabled");
      mkdirSync(disabledDir);
      writeFileSync(join(dir, "hooks.json"), text);
      expect(collectHookMatcherDiagnostics(dir, disabledDir).faults).toEqual([{ fileName: "hooks.json", effect }]);
      // A copy that is switched off does not run in part, and beside a good hook of its name it matters only while it refuses calls.
      renameSync(join(dir, "hooks.json"), join(disabledDir, "hooks.json"));
      expect(collectHookMatcherDiagnostics(dir, disabledDir).faults).toEqual([{ fileName: "hooks.json", effect: effect === "part" ? "off" : effect }]);
      writeFileSync(join(dir, "hooks.json"), "{}");
      expect(collectHookMatcherDiagnostics(dir, disabledDir).faults).toEqual(effect === "refuses" ? [{ fileName: "hooks.json", effect }] : []);
    } finally {
      await cleanupTmpDir(dir);
    }
  });

  it("boot emits existing notifications for refused and ignored matchers, including quarantined guards on restart", async () => {
    const dir = mkdtempSync(join(tmpdir(), "hook-matcher-"));
    try {
      const hooksDir = join(dir, "hooks");
      mkdirSync(hooksDir);
      for (const prefix of ["pre", "perm", "post"]) writeFileSync(join(hooksDir, `${prefix}-guard.sh`), "#!/bin/sh\n# ave-hook-matcher: *danger*\nexit 0\n");
      writeFileSync(join(hooksDir, "hooks.json"), JSON.stringify({ hooks: {
        PreToolUse: [{ matcher: "[", hooks: [{ type: "command", command: ["node", COMMAND] }] }],
        SessionStart: [{ matcher: "[", hooks: [{ type: "command", command: ["node", COMMAND] }] }],
        UserPromptSubmit: [{ matcher: "[", hooks: [{ type: "command", command: ["node", COMMAND] }] }],
      } }));
      const notificationService = { deliver: vi.fn<NotificationService["deliver"]>(() => ({ accepted: true })) };
      const options = { hooksDir, disabledDir: join(hooksDir, ".disabled"), lockfilePath: join(hooksDir, ".lockfile.json"), notificationService };
      for (let boot = 0; boot < 2; boot += 1) {
        notificationService.deliver.mockClear();
        warn.mockClear();
        const result = await wireHookSystem(options);
        // One notice for each hook, with its name and what it does now, also at the start that switches it off. The exact fault is for the log.
        const notices = notificationService.deliver.mock.calls.map(([notice]) => notice);
        const refuses = t("be_hooks.faultyRefusesBody");
        expect(notices.map(({ title, body }) => [title, body]).sort()).toEqual([
          [t("be_hooks.faultyRefusesTitle", { name: "hooks.json" }), refuses],
          [t("be_hooks.faultyRefusesTitle", { name: "perm-guard.sh" }), refuses],
          [t("be_hooks.faultyRefusesTitle", { name: "pre-guard.sh" }), refuses],
          [t("be_hooks.faultyOffTitle", { name: "post-guard.sh" }), t("be_hooks.faultyBody")],
        ].sort());
        const logged = warn.mock.calls.flat().join("\n");
        for (const exact of ['matcher "*danger*"', "SessionStart[0]", "UserPromptSubmit[0]", "ignored"]) expect(logged).toContain(exact);
        expect(await result.manager.runPreToolUse(PAYLOAD)).toMatchObject({ decision: "deny" });
        expect(await result.manager.runPermissionRequest(PAYLOAD)).toMatchObject({ decision: "deny" });
        expect(await result.manager.runPostToolUse(PAYLOAD)).toMatchObject({ decision: "allow", results: [] });
      }
    } finally {
      await cleanupTmpDir(dir);
    }
  });

  it.each(["UserPromptSubmit", "Stop"] as const)("%s ignores even invalid matchers and always runs", async (event) => {
    const parsed = parseHookConfig({ hooks: { [event]: [{ matcher: "[", hooks: [{ type: "command", command: ["node", COMMAND, "silent"] }] }] } });
    expect(parsed.errors).toEqual([]);
    expect(parsed.warnings.join(" ")).toContain("ignored");
    const manager = new ScriptHookManager();
    bindHookConfigPaths(parsed.entries, dirname(COMMAND));
    manager.setTrustedRegistry([], parsed.entries);
    const result = event === "Stop"
      ? await manager.runLifecycleEvent(event, "session-example", "user-keyboard")
      : await manager.runUserPromptSubmit("session-example", "user-keyboard", { inputText: "a".repeat(100_000) });
    expect(result.decision).toBe("allow");
    expect(result.results).toHaveLength(1);
  });

  it("direct registry entries also ignore prompt and Stop matchers without evaluating free text", async () => {
    const manager = new ScriptHookManager();
    manager.setTrustedRegistry([], ["UserPromptSubmit", "Stop"].map((event) => ({ id: event, event: event as "Stop" | "UserPromptSubmit", source: "config" as const, configDir: dirname(COMMAND), matcher: "nomatch", command: ["node", COMMAND, "silent"], timeoutMs: 5000 })));
    expect((await manager.runUserPromptSubmit("session-example", "user-keyboard", { inputText: "a".repeat(100_000) })).results).toHaveLength(1);
    expect((await manager.runLifecycleEvent("Stop", "session-example", "user-keyboard")).results).toHaveLength(1);
  });

  it("uses source and notification category, preserves agent-type SubagentStop matching, and serializes them", () => {
    expect(lifecycleMatcherSubject("SessionStart", "wrong", { sessionSource: "resume" })).toBe("resume");
    expect(lifecycleMatcherSubject("SessionStart", "wrong", {})).toBe("startup");
    expect(lifecycleMatcherSubject("Notification", "wrong", { notificationType: "agent_completed" })).toBe("agent_completed");
    expect(lifecycleMatcherSubject("Notification", "wrong", {})).toBe("agent_completed");
    expect(lifecycleMatcherSubject("SubagentStop", "wrong", { agentType: "reviewer" })).toBe("reviewer");
    expect(hookJsonInput({ hookType: "SessionStart", event: "SessionStart", sessionId: "example", trustOrigin: "unknown", sessionSource: "resume" }, "/workspace")).toMatchObject({ source: "resume" });
    expect(hookJsonInput({ hookType: "Notification", event: "Notification", sessionId: "example", trustOrigin: "unknown", notificationType: "agent_completed" }, "/workspace")).toMatchObject({ notification_type: "agent_completed" });
  });

  it("caps patterns and subjects on the real compiled predicate path", () => {
    expect(hookMatcherError("a".repeat(257))).toContain("256");
    expect(compileHookMatcher("a".repeat(256))("a".repeat(256))).toBe(true);
    for (const matcher of [undefined, "*", "read_file", "mcp__.*"]) {
      expect(() => compileHookMatcher(matcher)("a".repeat(257))).toThrow("256");
    }
  });

  it.each(["pre", "perm"] as const)("oversized tool subjects fail closed for %s", async (event) => {
    const manager = new ScriptHookManager();
    manager.setTrustedRegistry([], [{ id: "guard", event, matcher: "^write", source: "config", configDir: dirname(COMMAND), command: ["node", COMMAND], timeoutMs: 5000 }]);
    const result = await (event === "pre" ? manager.runPreToolUse({ ...PAYLOAD, toolName: "a".repeat(257) }) : manager.runPermissionRequest({ ...PAYLOAD, toolName: "a".repeat(257) }));
    expect(result).toMatchObject({ decision: "deny", results: [] });
    expect(result.reason).toContain("hooks.json");
    expect(result.reason).toContain("256");
  });

  it.each(["post", "Notification"] as const)("oversized subjects refuse observation hook %s", async (event) => {
    const manager = new ScriptHookManager();
    manager.setTrustedRegistry([], [{ id: "observe", event, matcher: "a.*", source: "config", configDir: dirname(COMMAND), command: ["node", COMMAND], timeoutMs: 5000 }]);
    const result = event === "post" ? await manager.runPostToolUse({ ...PAYLOAD, toolName: "a".repeat(257) }) : await manager.runLifecycleEvent("Notification", "example", "unknown", { notificationType: "a".repeat(257) });
    expect(result).toMatchObject({ decision: "allow", results: [] });
  });

  it("rejects catastrophic shapes at the caps before evaluation", () => {
    const pattern = "(\\w+)+-".padEnd(256, "x");
    // Fail before evaluation on an implementation without the load-time guard.
    expect(hookMatcherError(pattern)).toBeDefined();
    const registry = buildHookRegistry([], [{ id: "bounded", event: "pre", matcher: pattern, source: "config", configDir: dirname(COMMAND), command: ["node", COMMAND], timeoutMs: 5000 }]);
    expect(registry[0].matcherError).toBeDefined();
    expect(registry[0].matchesSubject("a".repeat(256))).toBe(false);
    for (const unsafe of ["(a|aa)+$", "a*a*a*", "(a+)+$", "a{999999}", "(a)\\1+"]) expect(hookMatcherError(unsafe), unsafe).toBeDefined();
  });

  it("valid reference matchers and bounded MCP names remain usable", async () => {
    for (const matcher of ["Edit|Write", "Edit, Write", "code-reviewer", "^Notebook", "Notebook.*", "mcp__.*", "mcp__memory__.*", "mcp__.*__write.*", "^(manual|auto)$"]) expect(hookMatcherError(matcher), matcher).toBeUndefined();
    expect(compileHookMatcher("mcp__.*__write.*")("mcp__" + "s".repeat(120) + "__write" + "t".repeat(124))).toBe(true);
    const manager = new ScriptHookManager();
    const parsed = parseHookConfig({ hooks: { PreToolUse: [{ matcher: "write_file", hooks: [{ type: "command", command: ["node", COMMAND, "echo"] }] }] } });
    bindHookConfigPaths(parsed.entries, dirname(COMMAND));
    manager.setTrustedRegistry([], parsed.entries);
    expect(await manager.runPreToolUse(PAYLOAD)).toMatchObject({ decision: "allow", results: [] });
    expect((await manager.runPreToolUse({ ...PAYLOAD, toolName: "write_file" })).results).toHaveLength(1);
  });

  it.each([
    "a{0,256}a{0,256}b",
    "a{0,256}a{0,256}\\x62" + "(?:)".repeat(59),
    "^a{0,256}a{0,256}a{0,256}b",
    "^a{0,256}a{0,256}a{0,256}b" + "(?:)".repeat(57) + "()",
    "(?:a|aa)a{0,256}b",
    "^(?:a|aa)a{0,256}a{0,256}b",
    "(?:a|aa)(?:a|aa)!",
    "^(?:a|aa)(?:a|aa)(?:a|aa)!",
  ])("accepts shapes within the structural budget: %s", (pattern) => {
    expect(hookMatcherError(pattern)).toBeUndefined();
  });

  it("counts empty negated classes as atoms and refuses named backreferences", () => {
    expect(compileHookMatcher("[^]")("\n")).toBe(true);
    expect(compileHookMatcher("[^]*[^]*!")("aaa")).toBe(false);
    expect(hookMatcherError("[^]*[^]*[^]*!")).toBeDefined();
    expect(hookMatcherError("(?<n>a)\\k<n>")).toContain("backreferences");
  });

  it("registry and validation rethrow unexpected matcher construction failures", () => {
    const error = new Error("unexpected construction failure");
    const constructor = vi.spyOn(globalThis, "RegExp").mockImplementation(function () { throw error; });
    try {
      expect(() => buildHookRegistry([], [{ id: "config", event: "pre", matcher: "mcp__.*", source: "config", configDir: dirname(COMMAND), command: ["node", COMMAND], timeoutMs: 5000 }])).toThrow(error);
      expect(() => buildHookRegistry([{ path: "/home/alice/pre-guard.sh", fileName: "pre-guard.sh", hookType: "pre", matcher: "mcp__.*", sha256: "hash", size: 1 }], [])).toThrow(error);
      expect(() => hookMatcherError("mcp__.*")).toThrow(error);
    } finally {
      constructor.mockRestore();
    }
  });
});
