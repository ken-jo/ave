import { afterAll, afterEach, beforeAll, expect, it, vi } from "vitest";
import { join } from "node:path";
import { mkdtempSync, readFileSync, readdirSync } from "node:fs";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import AdmZip from "adm-zip";
import { buildDiagnosticsBundle } from "../../audit/diagnostics-bundle.js";
import { DEFAULT_SETTINGS } from "../../data/settings-defaults.js";
import { tmpdir } from "node:os";
import { cleanupTmpDir } from "../../__tests__/support/tmp-dir-teardown.js";
import { watchPermissionEvents } from "../../__tests__/support/permission-events.js";
import { PermissionManager } from "../../permissions/permission-manager.js";
import { RULE_PROVENANCE } from "../../permissions/decision-provenance.js";
import { admitToolInvocation } from "../invocation-ledger.js";
import { AuditWriter } from "../pipeline/audit-writer.js";
import { ToolExecutor } from "../executor.js";
import { ToolRegistry } from "../registry.js";
import { createDynamicTool } from "../base.js";

const CANARY = "NESTED_SECRET_CANARY_ba5c1a";
const OPAQUE_PROVIDER_ID = "w2PF7wccx74scqBRnkT4aDzj7Gm-fV_e";
const roots: string[] = [];
let childTempDir: string;

afterEach(async () => {
  vi.restoreAllMocks();
  for (const root of roots.splice(0)) await cleanupTmpDir(root);
});

function fixture() {
  const root = mkdtempSync(join(tmpdir(), "ave-permission-log-"));
  roots.push(root);
  const registry = new ToolRegistry();
  const execute = vi.fn(async () => ({ output: CANARY, isError: false }));
  for (const name of ["allowed_tool", "denied_tool"]) {
    registry.register(createDynamicTool({
      name, description: "fixture", category: "read", source: "builtin",
      isReadOnly: () => true, jsonSchema: { type: "object" }, execute,
    }));
  }
  const manager = new PermissionManager(join(root, "permissions.json"));
  manager.checkDetailed = (name) => name === "denied_tool"
    ? { decision: "deny", provenance: RULE_PROVENANCE, reason: CANARY, reasonCode: "rule-deny", denyReasons: [{ source: "rule", reason: CANARY }] }
    : { decision: "allow", provenance: RULE_PROVENANCE, reason: CANARY, reasonCode: "rule-allow" };
  return { executor: new ToolExecutor(registry, undefined, manager), execute };
}

const opts = { sessionId: "permission-session", permissionContext: { trustOrigin: "user-keyboard" } } as const;

it("logs one decision per attempt without recording nested arguments, output, or reasons", async () => {
  const { executor, execute } = fixture();
  const records: Record<string, unknown>[] = [];
  watchPermissionEvents((entry) => {
    if (entry.event === "permission_decision") records.push(entry);
  });
  const result = await executor.executeAll([
    { id: "allow-1", name: "allowed_tool", input: { nested: { authorization: CANARY } } },
    { id: "deny-1", name: "denied_tool", input: { nested: { command: CANARY } } },
  ], opts);
  expect(result.map((row) => row.is_error ?? false)).toEqual([false, true]);
  expect(execute).toHaveBeenCalledOnce();
  expect(records).toHaveLength(2);
  expect(records).toEqual(expect.arrayContaining([
    expect.objectContaining({ decision: "allow", category: "read", reasonCode: "rule-allow", sessionId: "permission-session", attempt: 1 }),
    expect.objectContaining({ decision: "deny", terminalKind: "denied", reasonCode: "rule-deny", denialSource: "rule", sessionId: "permission-session", attempt: 1 }),
  ]));
  expect(JSON.stringify(records)).not.toContain(CANARY);
});

it("assigns distinct correlation IDs to separate admissions with the same provider ID", async () => {
  const { executor } = fixture();
  const records: Record<string, unknown>[] = [];
  watchPermissionEvents((event) => {
    if (event.event === "permission_decision") records.push(event);
  });
  const toolUse = { id: OPAQUE_PROVIDER_ID, name: "allowed_tool", input: {} };
  for (let i = 0; i < 2; i += 1) {
    const [result] = await executor.executeAll([toolUse], opts);
    expect(result.tool_use_id).toBe(OPAQUE_PROVIDER_ID);
  }

  expect(records).toHaveLength(2);
  expect(records[0].correlationId).toBeTruthy();
  expect(records[1].correlationId).toBeTruthy();
  expect(records[0].correlationId).not.toBe(records[1].correlationId);
  expect(JSON.stringify(records)).not.toContain(OPAQUE_PROVIDER_ID);
});

it("correlates an ask without recording its rule pattern", async () => {
  const observed = vi.fn();
  watchPermissionEvents(observed);
  const admission = admitToolInvocation("allowed_tool");
  await new AuditWriter(undefined).auditPermissionAsk(
    "allowed_tool", "builtin", "read", {},
    { decision: "ask", reasonCode: "rule-ask", reason: CANARY, provenance: RULE_PROVENANCE },
    "", opts.permissionContext, undefined, { toolUseId: "ask-1", correlationId: admission.terminal.correlationId, attempt: 2 }, opts.sessionId,
  );
  admission.settle();
  expect(observed).toHaveBeenCalledWith(expect.objectContaining({
    decision: "ask", reasonCode: "rule-ask", sessionId: "permission-session", correlationId: admission.terminal.correlationId, attempt: 2,
  }));
  expect(JSON.stringify(observed.mock.calls)).not.toContain(CANARY);
});

it("does not change execution or repeat an effect when the logger throws", async () => {
  const { executor, execute } = fixture();
  const failing = vi.fn(() => { throw new Error("sink unavailable"); });
  watchPermissionEvents(failing);
  const result = await executor.executeAll([{ id: "allow-1", name: "allowed_tool", input: {} }], opts);
  expect(result[0]).toMatchObject({ tool_use_id: "allow-1", content: CANARY });
  expect(result[0]?.is_error).not.toBe(true);
  expect(execute).toHaveBeenCalledOnce();
  expect(failing).toHaveBeenCalledWith(expect.objectContaining({ event: "permission_decision", decision: "allow" }));
});

function runProductionLogChild(root: string, storage: string, timeout: number) {
  const { VITEST: _vitest, ...inherited } = process.env;
  const script = [
    "import { initFileLogSink, closeFileLogSink, flushLogDestinations } from \"./src/lib/logger.ts\";",
    "import { PermissionManager } from \"./src/permissions/permission-manager.ts\";",
    "import { ToolExecutor } from \"./src/tools/executor.ts\";",
    "import { ToolRegistry } from \"./src/tools/registry.ts\";",
    "import { createDynamicTool } from \"./src/tools/base.ts\";",
    "import { RULE_PROVENANCE } from \"./src/permissions/decision-provenance.ts\";",
    "import { join } from \"node:path\";",
    "import fs from \"node:fs\";",
    "import crypto from \"node:crypto\";",
    "import { syncBuiltinESMExports } from \"node:module\";",
    "import { setImmediate } from \"node:timers/promises\";",
    "import { desktopApprovalCardPresenters } from \"./src/main/desktop-approval-presentation.ts\";",
    "import { installApprovalCardPresenters } from \"./src/permissions/approval-presentation.ts\";",
    "import { attachApprovalSurface } from \"./src/main/approval-surfaces.ts\";",
    "import { ApprovalGate, IPC_APPROVAL_REQUEST } from \"./src/permissions/approval-gate.ts\";",
    "import { logPermissionEvent } from \"./src/lib/permission-log.ts\";",
    "import { drainToolInvocationsForExit } from \"./src/tools/invocation-ledger.ts\";",
    "import { configureHostResources } from \"./src/main/host-resources.ts\";",
    "const [root, logs, canary, toolUseId, storage] = process.argv.slice(1);",
    'if (storage !== "warmup") {',
    "configureHostResources({ resourcePath: join(process.cwd(), \"resources\"), isPackaged: false });",
    'if (storage === "unavailable") fs.writeFileSync(logs, "blocked path");',
    'if (storage === "open-error") fs.mkdirSync(join(logs, "ave-" + new Date().toISOString().slice(0, 10) + ".log"), { recursive: true });',
    'let writeAttempts = 0, liveLoss = false;',
    'if (storage === "open-error" || storage === "write-error") {',
    '  const write = fs.write;',
    '  fs.write = (...args) => {',
    '    if (args[0] === 1 && String(args[1]).includes(\'"event":"app_log_loss"\')) liveLoss = true;',
    '    if (args[0] <= 2 || storage !== "write-error") return write(...args);',
    '    writeAttempts++;',
    '    const code = writeAttempts <= 6 ? "EAGAIN" : "EIO";',
    '    queueMicrotask(() => args.at(-1)(Object.assign(new Error(code), { code })));',
    '  };',
    '}',
    'const sink = initFileLogSink({ dir: logs, ...(storage === "slow" ? { maxBytes: 1 } : {}) });',
    'if (Boolean(sink) === (storage === "unavailable")) throw new Error("Unexpected file sink state");',
    "let asyncReads = 0, syncReads = 0, release;",
    "const held = new Promise((resolve) => { release = resolve; });",
    "const syncRead = fs.readdirSync, asyncRead = fs.promises.readdir;",
    "if (storage === \"slow\") {",
    "  fs.readdirSync = (dir, ...args) => { if (dir === logs) syncReads++; return syncRead(dir, ...args); };",
    "  fs.promises.readdir = async (dir, ...args) => { if (dir === logs) { asyncReads++; await held; } return asyncRead(dir, ...args); };",
    "  syncBuiltinESMExports();",
    "}",
    "const manager = new PermissionManager(join(root, \"permissions.json\"));",
    "manager.checkDetailed = () => ({ decision: \"allow\", reason: canary, provenance: RULE_PROVENANCE });",
    "const registry = new ToolRegistry();",
    "registry.register(createDynamicTool({ name: \"allow_probe\", description: \"probe\", category: \"read\", source: \"builtin\", isReadOnly: () => true, jsonSchema: { type: \"object\" }, execute: async () => ({ output: canary, isError: false }) }));",
    // This UUID contains a Korean mobile number after removing the hyphens.
    "const randomUUID = crypto.randomUUID;",
    'if (storage === "blocked") {',
    '  crypto.randomUUID = () => "a0101234-5678-4abc-8def-abcdefabcdef";',
    "  syncBuiltinESMExports();",
    "}",
    "const [result] = await new ToolExecutor(registry, undefined, manager).executeAll([{ id: toolUseId, name: \"allow_probe\", input: { nested: { command: canary } } }], { sessionId: \"permission-session\", permissionContext: { trustOrigin: \"user-keyboard\" } });",
    'if (storage === "blocked") {',
    "  crypto.randomUUID = randomUUID;",
    "  syncBuiltinESMExports();",
    "}",
    "if (result.is_error || result.content !== canary || result.tool_use_id !== toolUseId) throw new Error(\"Unexpected effect result\");",
    "await setImmediate();",
    "if (storage === \"slow\") {",
    "  for (let i = 0; i < 50 && !asyncReads; i++) await new Promise((resolve) => setTimeout(resolve, 10));",
    "  if (syncReads || !asyncReads) throw new Error(\"Permission event used a synchronous roll scan\");",
    "  const uninstall = installApprovalCardPresenters(desktopApprovalCardPresenters);",
    "  let deliverCard;",
    "  const sent = new Promise((resolve) => { deliverCard = resolve; });",
    "  const gate = new ApprovalGate(attachApprovalSurface({ isDestroyed: () => false, send: (channel, payload) => { if (channel === IPC_APPROVAL_REQUEST) deliverCard(payload); } }, 1).surface);",
    "  const pending = gate.requestAndWait({ id: \"sink-approval\", category: \"tool\", toolName: \"allow_probe\", source: \"builtin\", reason: \"fixture\", args: {}, createdAt: Date.now() });",
    "  const card = await Promise.race([sent, pending]);",
    "  if (!card?.id) throw new Error(\"No approval card was delivered: \" + card?.choice);",
    "  gate.resolve(card.id, { requestId: card.id, nonce: card.nonce, hmac: card.hmac, choice: \"allow-once\" });",
    "  if ((await pending).choice !== \"allow-once\") throw new Error(\"Approval did not settle while storage was slow\");",
    "  uninstall();",
    "  if (await drainToolInvocationsForExit(25) !== \"committed\") throw new Error(\"Forced drain waited on storage\");",
    "  logPermissionEvent(\"drop_probe\", { marker: canary, padding: \"x\".repeat(10 * 1024 * 1024) });",
    "  logPermissionEvent(\"resumed_probe\", {});",
    "  const reported = () => fs.readdirSync(logs).some((name) => fs.readFileSync(join(logs, name), \"utf8\").includes('\"event\":\"app_log_loss\"'));",
    "  for (let i = 0; i < 50 && !reported(); i++) await new Promise((resolve) => setTimeout(resolve, 10));",
    "  if (!reported()) throw new Error(\"Missing loss diagnostic after delivery resumed\");",
    "}",
    "if (storage === \"blocked\") {",
    "  await flushLogDestinations();",
    "  const write = fs.write;",
    "  fs.write = (...args) => {",
    "    if (args[0] > 2 && String(args[1]).includes('\"event\":\"shutdown_probe\"')) return;",
    "    return write(...args);",
    "  };",
    "}",
    "let syncStarted, finishSync;",
    "const syncing = new Promise((resolve) => { syncStarted = resolve; });",
    "if (storage === \"sync-race\") {",
    "  await flushLogDestinations();",
    "  const sync = fs.fsync, write = fs.write;",
    "  fs.fsync = (fd, callback) => {",
    "    if (fd > 2 && !finishSync) { finishSync = callback; syncStarted(); return; }",
    "    return sync(fd, callback);",
    "  };",
    "  fs.write = (...args) => {",
    "    if (args[0] > 2 && String(args[1]).includes('\"event\":\"late_probe\"')) return;",
    "    return write(...args);",
    "  };",
    "}",
    'if (storage === "open-error" || storage === "write-error") {',
    '  for (let i = 0; i < 50 && !liveLoss; i++) await new Promise((resolve) => setTimeout(resolve, 10));',
    '  if (storage === "write-error" && !(writeAttempts > 1 && writeAttempts <= 6)) throw new Error("Unexpected retry count: " + writeAttempts);',
    '  if (!liveLoss) throw new Error("No live loss report reached the console");',
    '}',
    "logPermissionEvent(\"shutdown_probe\", {});",
    "const started = performance.now();",
    "const shutdownFlush = flushLogDestinations();",
    "if (storage === \"sync-race\") {",
    "  await syncing;",
    "  logPermissionEvent(\"late_probe\", {});",
    "  finishSync(null);",
    "}",
    "await shutdownFlush;",
    "if ((storage === \"blocked\" || storage === \"sync-race\") && (performance.now() - started < 350 || performance.now() - started > 1500)) throw new Error(\"Flush missed the shutdown deadline\");",
    "closeFileLogSink();",
    "release();",
    "}",
  ].join("\n");
  return promisify(execFile)(process.execPath, [
    "--import", "tsx", "--input-type=module", "-e", script, "--", root, join(root, "logs"), CANARY, OPAQUE_PROVIDER_ID, storage,
  ], {
    env: { ...inherited, TMPDIR: childTempDir, TEMP: childTempDir, TMP: childTempDir, AVE_HOME: root, ELECTRON_RUN_AS_NODE: "1", NODE_ENV: "production", LOG_LEVEL: "info" },
    windowsHide: true,
    timeout,
  });
}

beforeAll(async () => {
  // Load the child entry once and share its transform cache with the storage cases.
  childTempDir = mkdtempSync(join(tmpdir(), "ave-permission-log-warmup-"));
  await runProductionLogChild(childTempDir, "warmup", 30_000);
}, 35_000);

afterAll(async () => {
  if (childTempDir) await cleanupTmpDir(childTempDir);
});

it.each(["normal", "slow", "blocked", "sync-race", "unavailable", "open-error", "write-error"])("logs safely to production console, file and support bundle with %s storage", async (storage) => {
  const root = mkdtempSync(join(tmpdir(), "ave-permission-log-sink-"));
  roots.push(root);
  const logsDir = join(root, "logs");
  const { stdout, stderr } = await runProductionLogChild(root, storage, 10_000);
  if (storage === "unavailable" || storage === "open-error" || storage === "write-error") {
    expect(stdout).toContain('"event":"permission_decision"');
    expect(stdout).toContain('"event":"shutdown_probe"');
    const losses = stdout.split("\n").filter((line) => line.includes('"event":"app_log_loss"'));
    expect(losses.length).toBeGreaterThan(0);
    expect(losses.reduce((sum, line) => sum + JSON.parse(line).fileDropped, 0)).toBe(stdout.split("\n").filter((line) => line.startsWith("{") && !line.includes('"event":"app_log_loss"')).length);
    return;
  }
  const file = readdirSync(logsDir).map((name) => readFileSync(join(logsDir, name), "utf8")).join("\n");
  const bundle = new AdmZip(await buildDiagnosticsBundle({
    settings: DEFAULT_SETTINGS, appVersion: "test", crashDumpsDir: join(root, "crashes"), logsDir,
  }));
  const bundleLogs = bundle.getEntries().filter((entry) => entry.entryName.startsWith("logs/"))
    .map((entry) => entry.getData().toString("utf8")).join("\n");
  const correlationIds = [];
  for (const output of [stdout, file, bundleLogs]) {
    const decisions = output.split("\n").filter((line) => line.includes("\"event\":\"permission_decision\""));
    expect(decisions).toHaveLength(1);
    expect(output).not.toContain(OPAQUE_PROVIDER_ID);
    expect(output).not.toContain(CANARY);
    if (output === stdout || storage !== "blocked") expect(output).toContain('"event":"shutdown_probe"');
    correlationIds.push(decisions[0]?.match(/"correlationId":"([a-p]{32})"/)?.[1]);
  }
  expect(correlationIds[0]).toMatch(/^[a-p]{32}$/);
  expect(new Set(correlationIds).size).toBe(1);
  if (storage === "blocked") expect(correlationIds[0]).toBe("aghghijklmnokabcodefabcdefabcdef");
  if (storage === "slow") {
    const losses = stdout.split("\n").filter((line) => line.includes('"event":"app_log_loss"'));
    expect(losses).toHaveLength(1);
    expect(JSON.parse(losses[0] ?? "{}")).toMatchObject({ consoleDropped: 1, fileDropped: 1 });
  }
  if (storage === "blocked" || storage === "sync-race") {
    const loss = stdout.split("\n").find((line) => line.includes('"event":"app_log_loss"'));
    expect(JSON.parse(loss ?? "{}")).toMatchObject({
      fileUnconfirmed: 1,
      ...(storage === "blocked" ? { consoleUnconfirmed: 0 } : {}),
    });
    expect(file).not.toContain(storage === "blocked" ? '"event":"shutdown_probe"' : '"event":"late_probe"');
  }
  expect(stderr).not.toContain(CANARY);
  expect(stderr).not.toContain(OPAQUE_PROVIDER_ID);
});
