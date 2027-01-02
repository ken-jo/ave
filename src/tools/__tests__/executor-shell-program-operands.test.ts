import { RULE_PROVENANCE } from "../../permissions/decision-provenance.js";
import { mkdtempSync, realpathSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { beforeAll, describe, expect, it, vi } from "vitest";
import { configureHostResources } from "../../main/host-resources.js";
import { cleanupTmpDir } from "../../__tests__/support/tmp-dir-teardown.js";
import { shellQuote } from "../../lib/shell-resolver.js";
import { BashAstValidator } from "../../main/bash-ast-validator.js";
import { PermissionManager } from "../../permissions/permission-manager.js";
import { createDynamicTool } from "../base.js";
import { ToolExecutor } from "../executor.js";
import { ToolRegistry } from "../registry.js";

async function invoke(command: string, decision: "allow" | "deny" = "allow") {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "executor-program-operands-")));
  try {
    const execute = vi.fn(async () => ({ output: "executed", isError: false }));
    const registry = new ToolRegistry();
    registry.register(createDynamicTool({
      name: "shell_program_probe", source: "plugin", pluginId: "program-probe",
      description: "Command-bearing execution probe", category: "write",
      jsonSchema: { type: "object", properties: { command: { type: "string" } } },
      execute,
    }));
    const permissions = new PermissionManager(join(root, "permissions.json"));
    permissions.checkDetailed = () => ({ decision, reason: "program probe permission", provenance: RULE_PROVENANCE });
    const executor = new ToolExecutor(registry, undefined, permissions, new BashAstValidator({ mode: "deny" }));
    const results = await executor.executeAll(
      [{ id: "program-probe", name: "shell_program_probe", input: { command } }],
      { executionCwd: root, sessionId: "program-probe", permissionContext: { trustOrigin: "user-keyboard" } },
    );
    return { result: results[0]!, execute };
  } finally { await cleanupTmpDir(root); }
}

// Windows path admission pins through the shipped path-kind helper; boot configures its resources first.
beforeAll(() => configureHostResources({ resourcePath: join(process.cwd(), "resources"), isPackaged: false }));

describe("executor program operand gates", () => {
  const sql = `SELECT 1 AS "${"x".repeat(300)}";`;
  const command = `sqlite3 sample.db ${shellQuote(sql)}`;

  it("admits literal program text through the actual path and structural gates", async () => {
    const { result, execute } = await invoke(command);
    expect(result.is_error).toBeFalsy();
    expect(execute).toHaveBeenCalledExactlyOnceWith({ command }, expect.anything());
  });

  it("retains the permission decision after program classification", async () => {
    const { result, execute } = await invoke(command, "deny");
    expect(result.is_error).toBe(true);
    expect(execute).not.toHaveBeenCalled();
  });

  it.each([
    "sqlite3 /etc/shadow 'SELECT 1;'",
    "sqlite3 -init /etc/shadow sample.db 'SELECT 1;'",
    `sqlite3 sample.db ${shellQuote("SELECT readfile('/etc/shadow');")}`,
    `sqlite3 :memory: ${shellQuote("SELECT CAST(data AS TEXT) FROM 'fsdir'('../outside/input.txt');")}`,
    `sqlite3 :memory: ${shellQuote("SELECT data FROM (VALUES(1)), main.'fsdir' WHERE path='../outside/input.txt';")}`,
    // The words that the line gives `$DATA` are judged as written out; words nobody can read stay refused.
    `DATA=${shellQuote("x -cmd SELECT(readfile('/etc/shadow'));")}; sqlite3 -nullvalue $DATA :memory: 'SELECT 1;'`,
    `DATA=${shellQuote("x -cmd .shell")}; sqlite3 -nullvalue $DATA :memory: 'SELECT 1;'`,
    "DATA=$(cat input.txt); sqlite3 -nullvalue $DATA :memory: 'SELECT 1;'",
    'sqlite3 -nullvalue "${DATA[@]}" :memory: "SELECT 1;"',
    'sqlite3 -separator * :memory: "SELECT 1;"',
    "sqlite3 sample.db '.shell sudo printf blocked'",
    "sqlite3 -unknown operand sample.db 'SELECT 1;'",
  ])("refuses an unauthorized effect before reaching the handler: %s", async (blocked) => {
    const { result, execute } = await invoke(blocked);
    expect(result.is_error).toBe(true);
    expect(execute).not.toHaveBeenCalled();
  });

  it("retains an explicit invocation grant for an outside output target", async () => {
    const { result, execute } = await invoke("sqlite3 sample.db 'SELECT 1;' > ../outside/report");
    expect(result.is_error).toBeFalsy();
    expect(execute).toHaveBeenCalledOnce();
  });

  it("admits real string data resembling a quoted table-valued source", async () => {
    const literal = "SELECT 'fsdir' IS DISTINCT FROM 'csv', 'fsdir' IN ('fsdir');";
    const { result, execute } = await invoke(`sqlite3 :memory: ${shellQuote(literal)}`);
    expect(result.is_error).toBeFalsy();
    expect(execute).toHaveBeenCalledOnce();
  });

  it("admits unknown quoted scalar data with a fixed field count", async () => {
    const { result, execute } = await invoke('sqlite3 -nullvalue "$DATA" :memory: "SELECT 1;"');
    expect(result.is_error).toBeFalsy();
    expect(execute).toHaveBeenCalledOnce();
  });
});
