import { describe, expect, it } from "vitest";
import { readRepoFile } from "../../__tests__/test-helpers.js";

const shellTools = readRepoFile("src/tools/shell-tools.ts");
const powershellSectionStart = shellTools.indexOf(" * Native PowerShell tool.");
const bashSection = shellTools.slice(0, powershellSectionStart);
const powershellSection = shellTools.slice(powershellSectionStart);

it("uses the Windows Git Bash host predicate for both routing and model guidance", () => {
  const planner = readRepoFile("src/permissions/host-shell-execution-plan.ts");
  expect(planner).toMatch(/if \(usesWindowsGitBashHost\(input\)\) \{\s*const fallbackReason = "git-bash-host"/);
  expect(shellTools).toMatch(/function hasWindowsGitBashHostGuidance\(\)[\s\S]*?usesWindowsGitBashHost\(/);
  expect(bashSection).toContain("hasWindowsGitBashHostGuidance() ?");
  expect(powershellSection).toContain("hasWindowsGitBashHostGuidance() ?");
});

function metadataObjects(source: string): string[] {
  return [...source.matchAll(/\bmetadata\s*:\s*\{([^{}]*)\}/g)].map((match) => match[1]);
}

function propertyName(property: string): string | undefined {
  return /^([A-Za-z_][A-Za-z0-9_]*)\s*:/.exec(property)?.[1];
}

function isUnavailableMetadata(metadata: string): boolean {
  const properties = metadata.split(",").map((property) => property.trim()).filter(Boolean);
  // Spreads and computed keys can overwrite any preceding verdict field.
  const lastUnknownWrite = properties.findLastIndex((property) => propertyName(property) === undefined);
  const expected = {
    sandboxed: /^sandboxed\s*:\s*false$/,
    sandboxAttempted: /^sandboxAttempted\s*:\s*true$/,
    isolation: /^isolation\s*:\s*(?:"unavailable"|'unavailable')$/,
  };
  return Object.entries(expected).every(([name, value]) => {
    const index = properties.findLastIndex((property) => propertyName(property) === name);
    return index > lastUnknownWrite && value.test(properties[index]);
  });
}

describe("stage workspace session contract", () => {
  it("every sandboxed shell composes its boundary snapshot for the calling session", () => {
    expect(shellTools.match(/createAveHomeBoundarySnapshot\(/gu)).toHaveLength(3);
    const posixRunner = shellTools.slice(shellTools.indexOf("async function runPosixContainerShell("), shellTools.indexOf("export async function spawnWithSandbox("));
    expect(posixRunner.match(/createAveHomeBoundarySnapshot\(/gu)).toEqual(["createAveHomeBoundarySnapshot("]);
    expect(posixRunner).toContain("const boundary = createAveHomeBoundarySnapshot(input.sessionId);");
    expect(posixRunner).toContain("const launch = await boundary.run(() => prepareMxcPosixShellLaunch({");
    // An over-cap profile is named to the user with its remedy, not as a raw builder error.
    expect(posixRunner).toContain('isSeatbeltProfileTooLarge(error) ? { output: t("sandboxPolicy.containerShellProfileTooLarge")');
    for (const [start, end] of [["export async function spawnWithSandbox(", "async function spawnWithTimeout("], ["async function spawnPowerShellWithSandbox(", "async function spawnPowerShellInMxc("]] as const) {
      const route = shellTools.slice(shellTools.indexOf(start), shellTools.indexOf(end));
      const call = route.indexOf("return await runPosixContainerShell({");
      expect(call).toBeGreaterThan(-1);
      expect(route.slice(call, route.indexOf("});", call))).toMatch(/\bsessionId\b/u);
      expect(route).not.toContain("createAveHomeBoundarySnapshot(");
    }
    // Once for the start, and once for what an isolated command of the session may have written before Ave runs git outside.
    expect(bashSection.match(/boundarySessionOf\(ctx\)/gu)).toHaveLength(2);
    // The parser and the workload each capture the session once and use it for both policies.
    expect(powershellSection.match(/const sessionId = boundarySessionOf\(ctx\);/gu)).toHaveLength(2);
    // The workload also checks that its prepared read and its running parse belong to the calling session, and whether that session is held to its folder.
    expect(powershellSection.match(/boundarySessionOf\(ctx\)/gu)).toHaveLength(5);
    expect(shellTools.match(/deriveSandboxWritePaths\(\{[\s\S]*?\}, sessionId\)/gu)).toHaveLength(3);
    const windowsRunner = powershellSection.slice(powershellSection.indexOf("async function spawnPowerShellInMxc("), powershellSection.indexOf("async function spawnPowerShell("));
    expect(windowsRunner.match(/createAveHomeBoundarySnapshot\(/gu)).toEqual(["createAveHomeBoundarySnapshot("]);
    expect(windowsRunner).toContain("const boundarySnapshot = protectedRead?.boundary ?? createAveHomeBoundarySnapshot(sessionId);");
    expect(windowsRunner).toContain("launch = await boundarySnapshot.run(() => prepareMxcShellLaunch({");
  });

  it("qualifies a contained PowerShell variable read with the calling session and reuses its prepared policy at launch", () => {
    const prepareRead = powershellSection.slice(powershellSection.indexOf("export async function prepareContainedPowerShellVariableRead("), powershellSection.indexOf("export async function parsePowerShellAstBeforeCard("));
    expect(prepareRead.match(/createAveHomeBoundarySnapshot\(/gu)).toEqual(["createAveHomeBoundarySnapshot("]);
    expect(prepareRead).toContain("const boundary = createAveHomeBoundarySnapshot(pinned.sessionId);");
    expect(prepareRead).toContain("const policy = withWindowsRuntimePathFacts(() => boundary.run(() => observeMxcShellFilesystem(asked)));");
    expect(prepareRead).toContain("cwdIdentity, filesystem, scan, boundary, policy, savedFileDenies, refusal,");
    expect(powershellSection).toContain("pinnedContainerParses.set(parsed, { parse: parsed, capability, sessionId });");
    expect(powershellSection).toContain("protectedRead.sessionId !== boundarySessionOf(ctx)");
    const windowsRunner = powershellSection.slice(powershellSection.indexOf("async function spawnPowerShellInMxc("), powershellSection.indexOf("async function spawnPowerShell("));
    expect(windowsRunner).toContain("protectedReadScan: protectedRead.scan, preparedReadPolicy: protectedRead.policy");
    // The scan covers a fixed list of roots, so the installed runtimes' folders are not added to it.
    expect(windowsRunner).toContain("const runtimeFolders = protectedRead === undefined ? pathRuntimes?.folders ?? [] : [];");
  });
});

describe("macOS container spawn directory contract", () => {
  it("checks the approved directory just before the supervisor starts and spends the permit at the workload's grant, for both callers", () => {
    const posixRunner = shellTools.slice(shellTools.indexOf("async function runPosixContainerShell("), shellTools.indexOf("export async function spawnWithSandbox("));
    const check = posixRunner.indexOf("if (launch.spendsPermitAtGrant) assertHostShellSpawnDirectoryCurrent(input.spawnAuthorization);");
    const start = posixRunner.indexOf("launch.start(label, async grant =>");
    expect(posixRunner.slice(check, start)).toContain("hostShellGrantAuthorizer(input.spawnAuthorization, input.plan)");
    expect(check).toBeGreaterThan(-1);
    expect(start).toBeGreaterThan(check);
    expect(posixRunner.slice(check, start)).not.toMatch(/\bawait\b/u);
    expect(posixRunner.match(/assertHostShellSpawnDirectoryCurrent\(/gu)).toHaveLength(1);
    // Only the route without a grant (Linux) spends the permit before the start; macOS would leave nothing for its handoff.
    expect(posixRunner).toContain("else assertHostShellSpawnDirectory(input.spawnAuthorization);");
    expect(posixRunner.match(/assertHostShellSpawnDirectory\(/gu)).toHaveLength(1);
    for (const [start, end] of [["export async function spawnWithSandbox(", "async function spawnWithTimeout("], ["async function spawnPowerShellWithSandbox(", "async function spawnPowerShellInMxc("]] as const) {
      const route = shellTools.slice(shellTools.indexOf(start), shellTools.indexOf(end));
      const call = route.indexOf("return await runPosixContainerShell({");
      expect(call).toBeGreaterThan(-1);
      expect(route.slice(call, route.indexOf("});", call))).toMatch(/\bspawnAuthorization\b/u);
    }
  });

  it("rechecks prepared Bash inside both POSIX workload release boundaries", () => {
    const posixRunner = shellTools.slice(shellTools.indexOf("async function runPosixContainerShell("), shellTools.indexOf("export async function spawnWithSandbox("));
    expect(posixRunner).toContain("const assertLaunchAvailable = (): void => {");
    expect(posixRunner).toMatch(/authorize\(\(\) => \{\s*assertLaunchAvailable\(\);\s*return grant\(\);\s*\}\)/u);
    expect(posixRunner).toMatch(/routeChanged = authorizeShellStart\(input\.plan\) === "route-changed";\s*if \(routeChanged\) return false;\s*assertLaunchAvailable\(\);\s*startLimit\(\);\s*return true;/u);
    const bashRoute = shellTools.slice(shellTools.indexOf("export async function spawnWithSandbox("), shellTools.indexOf("async function spawnWithTimeout("));
    expect(bashRoute).toContain("assertLaunchAvailable: () => assertPreparedShellAvailable(prepared)");
  });
});

describe("background shell lifetime contract", () => {
  it("registers the background child with the managed-child registry", () => {
    expect(bashSection).toMatch(/trackManagedChildProcess\(child,\s*\{\s*label:\s*"tool:bash:background",\s*killProcessGroup,?\s*\}\)/);
    expect(bashSection).toContain('spawnWindowsJobProcess(shell.cmd, [...argv], { cwd, env }, hold)');
    expect(bashSection).toContain("detached: true");
    expect(bashSection).toContain("killProcessGroup: hostPlatform.spawn.killGroup");
  });

  it("states the lifetime in the parameter the model chooses from", () => {
    expect(bashSection).toContain("session-bound shellId");
    expect(bashSection).toContain("attended conversation has no fixed deadline");
    expect(bashSection).toContain("conversation close, app exit");
    expect(bashSection).toContain("Headless isolated starts default to 30 minutes and cap timeoutSeconds at 7200 seconds");
  });

  it("states the lifetime again in the result the model reads back", () => {
    expect(bashSection).toContain("This shell is managed by the session and is stopped when the session ends.");
    expect(bashSection).toContain("Descendants that leave the owned process group may survive its cleanup.");
  });
});

describe("shell unavailable metadata", () => {
  it("does not claim isolation before a command starts in its container", () => {
    const helperStart = shellTools.indexOf("function mxcSpawnFailure(");
    expect(helperStart).toBeGreaterThanOrEqual(0);
    const helper = metadataObjects(shellTools.slice(helperStart, shellTools.indexOf("\n}\n", helperStart)));
    expect(helper.map(isUnavailableMetadata)).toEqual([true]);
    const start = shellTools.indexOf("async function spawnPowerShellInMxc(");
    const end = shellTools.indexOf("async function spawnPowerShell(", start);
    expect(start).toBeGreaterThanOrEqual(0);
    expect(end).toBeGreaterThan(start);
    const implementation = shellTools.slice(start, end);
    expect(metadataObjects(implementation).filter((metadata) => /\bsandboxAttempted\s*:/.test(metadata))).toEqual([]);
  });

  it("lets failure verdicts override preceding artifact metadata, but rejects later overrides", () => {
    const verdict = 'sandboxed: false, sandboxAttempted: true, isolation: "unavailable"';
    for (const prefix of ["", "...artifactMetadata, ", "...cleanupMetadata, "]) {
      expect(isUnavailableMetadata(prefix + verdict)).toBe(true);
    }
    for (const suffix of ["...artifactMetadata", "...cleanupMetadata", "sandboxed: true", "sandboxAttempted: false", 'isolation: "os-sandbox"', "[unknownKey]: true"]) {
      expect(isUnavailableMetadata(`${verdict}, ${suffix}`)).toBe(false);
    }
  });
});
