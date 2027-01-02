import { strict as assert } from "node:assert";
import { join } from "node:path";
import {
  decidePermission, policyDecision, policyEvidence, type PermissionDecisionRequest as Request,
} from "../../src/permissions/decision-pipeline.js";

/** Compare the same wire decisions against the host pipeline on every platform. */
export async function checkSessionPolicies(workspaceRoot: string, decide: (evidence: string) => Promise<string>) {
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
    const codes = (await decide(facts)).split(",");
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
      // These are the actual built-in shell identities. A generic shell alone
      // cannot exercise native unattended checks or the host read exceptions.
      for (const name of ["powershell", "bash"] as const) {
        const tool = { ...command, name };
        const host = { ...shell, ordinaryHost: true } as const;
        const isolated = { ...shell, sandboxed: true, ...(headless && { headlessExecution: true as const }) };
        for (const condition of [{}, { ruleAnalysisAsk: "unresolved text" }, { secretRead: true },
          { rules: { deny: "denied" } }, { reviewer: { status: "success", level: "medium" } }] as const) {
          const native = { ...base, tool, ...condition };
          await compare({ ...native, shell: { ...host, readOnlyProven: true, verifiedHostRead: true } });
          await compare({ ...native, shell: { ...host, gitWorkOnly: true } });
          await compare({ ...native, shell: { ...isolated, readOnlyProven: true }, inProjectReadOnly: true });
          await compare({ ...native, shell: { ...isolated, unproven: true, unresolvedPath: true } });
          await compare({ ...native, shell: { ...isolated, projectWork: true }, routineTurn: true });
          await compare({ ...native, shell: { ...isolated, getsOwnAddress: "written" } });
          if (headless) await compare({ ...native, shell: { ...isolated, unproven: true, transfersByMode: true } });
        }
        if (headless) {
          const unattended: Request["unattended"] = {
            runKey: "test", stageId: "test", workspaceRoot, isolation: { proven: true },
            envelope: {
              tools: [name], writePaths: [], readRoots: [], network: [], commands: ["probe"],
              mcpReadOnlyTools: [], mcpGenerationTools: [], pluginGenerationTools: [],
              outputs: [], budget: { rounds: 1, minutes: 1, costUsd: 0 },
            },
          };
          for (const condition of [{}, { reviewer: { status: "success", level: "medium" } },
            { reviewer: { status: "success", level: "high" } }] as const) {
            await compare({ ...base, tool, unattended, unattendedCommand: ["probe"], unattendedEffect: "safe",
              shell: { ...isolated, transfersByMode: true, unproven: true }, ...condition });
          }
        }
      }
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
    assert.equal(await decide(invalid), "invalid-evidence");
  }
  await compare(probe);
  return { policies: checked * 5, probe: facts };
}
