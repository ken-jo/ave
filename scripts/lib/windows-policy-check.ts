import { strict as assert } from "node:assert";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { configureHostResources } from "../../src/main/host-resources.js";
import type { CoreProcess } from "../../src/main/core-process.js";
import {
  decidePermission, policyDecision, policyEvidence, type PermissionDecisionRequest as Request,
} from "../../src/permissions/decision-pipeline.js";

/** Compare actual wire decisions while the Windows service owns the profile. */
export async function checkWindowsPolicies(core: CoreProcess, workspaceRoot: string): Promise<number> {
  configureHostResources({ resourcePath: fileURLToPath(new URL("../../resources", import.meta.url)), isPackaged: false });
  const epoch = core.epoch;
  let checked = 0;
  const read = { name: "read_file", source: "builtin", kind: "read" } as const;
  const write = { name: "write_file", source: "builtin", kind: "file-write" } as const;
  const command = { name: "shell", source: "builtin", kind: "shell" } as const;
  const shell = { sandboxed: false, destructive: false, unproven: false, readOnlyProven: false };
  const network = { name: "web_fetch", source: "builtin", kind: "network" } as const;
  const constraints: Partial<Request>[] = [
    {}, { rules: { deny: "deny" } }, { rules: { ask: "ask" } },
    { manualRerun: true }, { secretRead: true }, { exfiltration: { reason: "test" } },
    { ruleAnalysisAsk: "check" }, { automationPause: { kind: "total", reason: "test" } },
    { reviewer: { status: "success", level: "medium" } },
    { reviewer: { status: "success", level: "high" } },
    { floor: { code: "protected-path", reason: "protected" } },
    { rules: { allow: "saved" } }, { rules: { remembered: "remembered" } },
  ];
  async function compare(request: Request) {
    const facts = policyEvidence(request, true);
    if (request.unattended) assert.equal(JSON.parse(facts).insideEnvelope, true);
    const codes = (await core.windowsPolicy(epoch, facts)).split(",");
    assert.equal(codes.length, 5);
    const { floor: _floor, floorSessionEligible: _eligible, ...ordinary } = request;
    const projections: Request[] = [
      request,
      { ...request, rules: { ...request.rules, remembered: "remembered" } },
      { ...request, manualRerun: true },
      request.unattended ? request : { ...ordinary, mode: request.mode === "auto" ? "strict" : request.mode },
      { ...request, headless: false },
    ];
    for (const [index, projected] of projections.entries()) {
      const actual = policyDecision(projected, codes[index]);
      const expected = decidePermission(projected);
      assert.deepEqual(actual, expected, `Case ${checked}, projection ${index}: ${codes[index]} vs ${expected.reasonCode}`);
    }
    checked++;
  }
  for (const mode of ["strict", "auto", "allow"] as const) {
    for (const headless of [false, true]) {
      const base = { mode, headless };
      for (const condition of constraints) {
        for (const tool of [read, network, command]) {
          await compare({ ...base, tool, ...(tool === command ? { shell } : {}), ...condition });
        }
        await compare({ ...base, tool: command, shell: { ...shell, sandboxed: true, readOnlyProven: true }, ...condition });
        await compare({ ...base, tool: { name: "remote", kind: "mcp", source: "mcp", readOnlyHint: true }, ...condition });
        if (headless) {
          await compare({ ...base, tool: write, fileWrite: { insideProject: true, checkpointAvailable: true,
            headlessEdit: { targetEligible: true, projectGrant: "grant", restorable: true } }, ...condition });
        }
        for (const insideProject of [false, true]) {
          for (const checkpointAvailable of [false, true]) {
            await compare({ ...base, tool: write, fileWrite: { insideProject, checkpointAvailable }, ...condition });
          }
        }
        const grant: Request = {
          ...base, tool: command, shell, floorSessionEligible: true,
          floor: { code: "sandbox-unavailable", reason: "test" },
          ...condition, rules: { floorSession: "session", ...condition.rules },
        };
        await compare(grant);
      }
      const grant: Request = {
        ...base, tool: command, floor: { code: "sandbox-unavailable", reason: "test" },
        floorSessionEligible: true, rules: { floorSession: "session" },
      };
      await compare(grant);
      await compare({ ...grant, shell: { ...shell, escalated: true } });
      await compare({ ...grant, shell: { ...shell, destructive: true } });
      await compare({ ...grant, shell, userOwnedSurface: { kind: "host-terminal", choice: "ask" } });
    }
  }
  const target = join(workspaceRoot, "output", "folder");
  for (const onlyMakesFolders of [false, true]) {
    for (const kind of ["write", "file-write"] as const) {
      await compare({
        mode: "allow", headless: true, tool: { name: "create_directory", source: "builtin", kind },
        paths: [{ lexical: target, canonical: target, runtimePath: target, effect: "write" }],
        ...(onlyMakesFolders ? { onlyMakesFolders: true } : {}), fileWrite: { insideProject: true, checkpointAvailable: true }, unattendedEffect: "safe",
        unattended: {
          runKey: "test", stageId: "test", workspaceRoot, isolation: { proven: true },
          envelope: {
            tools: ["create_directory"], writePaths: ["output/**"], readRoots: [], network: [], commands: [],
            mcpReadOnlyTools: [], mcpGenerationTools: [], pluginGenerationTools: [],
            outputs: [], budget: { rounds: 1, minutes: 1, costUsd: 0 },
          },
        },
      });
    }
  }
  const probe: Request = { mode: "auto", headless: false, tool: read };
  const facts = policyEvidence(probe, true);
  for (const invalid of [facts.replace('"deny":false,', ""), facts.replace("{", '{"unknown":true,')]) {
    assert.equal(await core.windowsPolicy(epoch, invalid), "invalid-evidence");
  }
  await compare(probe);
  assert.equal(core.epoch, epoch);
  return checked * 5;
}
