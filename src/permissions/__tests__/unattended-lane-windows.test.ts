import { win32 } from "node:path";
import { expect, it, vi } from "vitest";
import type { PermissionDecisionRequest } from "../decision-pipeline.js";
import { decideUnattended } from "../unattended-lane.js";

vi.mock("node:path", async original => {
  const actual = await original<typeof import("node:path")>();
  return { ...actual, ...actual.win32 };
});

const { workspaceRoot } = vi.hoisted(() => ({ workspaceRoot: "C:\\stage-workspace" }));
vi.mock("../../shared/shell-filesystem-path.js", async original => ({
  ...await original<typeof import("../../shared/shell-filesystem-path.js")>(),
  tryNativeRealpath: (path: string) => path === workspaceRoot ? workspaceRoot : undefined,
}));

const request: PermissionDecisionRequest = {
  mode: "default", headless: true, tool: { name: "write_file", kind: "file-write", source: "builtin" },
  unattendedEffect: "safe", fileWrite: { insideProject: true, checkpointAvailable: true },
  unattended: {
    runKey: "run", stageId: "stage", workspaceRoot, isolation: { proven: true },
    envelope: {
      tools: ["write_file"], readRoots: [], writePaths: ["output/**"],
      commands: [], network: [], mcpReadOnlyTools: [], mcpGenerationTools: [], pluginGenerationTools: [],
      outputs: [], budget: { rounds: 1, minutes: 1, costUsd: 0 },
    },
  },
};

function decideWrite(runtimePath: string) {
  return decideUnattended({
    ...request,
    paths: [{
      lexical: win32.join(workspaceRoot, "OUTPUT", "b.txt"),
      canonical: runtimePath.toLowerCase(), runtimePath, effect: "write",
    }],
  });
}

it.each(["output", "Output"])("allows a Windows case alias of the granted segment resolved as %s", segment => {
  expect(decideWrite(win32.join(workspaceRoot, segment, "b.txt")))
    .toMatchObject({ outcome: "allow", requiresCodeCheckpoint: true });
});

it("refuses a Windows case alias whose resolved target is outside the grant", () => {
  expect(decideWrite(win32.join(workspaceRoot, "private", "b.txt")))
    .toMatchObject({ outcome: "deny", reasonCode: "outside-envelope" });
});

it("refuses a Windows case alias whose resolved target is outside the workspace", () => {
  expect(decideWrite(win32.join(`${workspaceRoot}-sibling`, "output", "b.txt")))
    .toMatchObject({ outcome: "deny", reasonCode: "outside-envelope" });
});
