import { beforeAll, afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { configureHostResources } from "../../main/host-resources.js";
import { mkdirSync, mkdtempSync, realpathSync, symlinkSync, unlinkSync, writeFileSync } from "node:fs";
import { tmpdir, homedir } from "node:os";
import { join } from "node:path";
import { canCreateSymlinks } from "../../__tests__/support/symlink-capability.js";
import { quotePowerShell } from "../../__tests__/support/powershell-literal.js";
import { cleanupTmpDir } from "../../__tests__/support/tmp-dir-teardown.js";
import { canonicalizePathForMatch, createPermissionPathEvidence, criticalDeleteTargetFor, isAdmissionDeniedPath, isSensitivePath, protectedControlEntryFor } from "../sensitive-paths.js";
import { evaluateScopedRules } from "../rules/scoped-rule-matcher.js";
import { inspectPowerShellPermissionPaths } from "../rules/powershell-exfiltration.js";
import { inspectShellPermissionPaths } from "../rules/literal-shell-inspection.js";
import { SHELL_ANALYSIS_LIMITS } from "../../shared/shell-parser.js";
import { MAX_SHELL_ANALYSIS_TOKENS } from "../../shared/shell-analysis-limits.js";
import { PermissionManager } from "../permission-manager.js";

// Windows path admission pins through the shipped path-kind helper; boot configures its resources first.
beforeAll(() => configureHostResources({ resourcePath: join(process.cwd(), "resources"), isPackaged: false }));

let root: string;
let project: string;
beforeEach(() => {
  root = realpathSync.native(mkdtempSync(join(tmpdir(), "permission-evidence-")));
  project = join(root, "project");
  mkdirSync(project);
  vi.stubEnv("AVE_HOME", join(root, "profile"));
});
afterEach(async () => { vi.unstubAllEnvs(); await cleanupTmpDir(root); });

describe("permission path facts", () => {
  it.each([".ave", "profile"])("exempts only ordinary managed workspace paths under %s from the application home floor", (name) => {
    const home = join(root, name);
    vi.stubEnv("AVE_HOME", home);
    const workspace = join(home, "workspace");
    mkdirSync(workspace, { recursive: true });
    const target = join(workspace, "notes.txt");
    expect(protectedControlEntryFor(target)).toBeUndefined();
    expect(protectedControlEntryFor(workspace)).toBeUndefined();
    const caseInsensitive = process.platform === "win32" || process.platform === "darwin";
    expect(protectedControlEntryFor(join(home, "WORKSPACE", "notes.txt"))).toBe(caseInsensitive ? undefined : "application-home");
    if (process.platform === "win32") expect(protectedControlEntryFor(target.toUpperCase().replaceAll("/", "\\"))).toBeUndefined();
    // A lone lexical call must not collapse `..` into the exception.
    expect(protectedControlEntryFor(`${workspace}/../config/settings.json`)).toBe("application-home");
    const manager = new PermissionManager(join(root, "permissions.json"));
    manager.setMode("strict");
    expect(manager.checkDetailed("write_file", "builtin", "write", null, {
      paths: [{ lexical: target, canonical: target, effect: "write" }],
      fileWritePolicy: { insideProject: true, checkpointAvailable: true, directoryApproved: false },
    })).toMatchObject({ decision: "allow", reasonCode: "project-write" });
    for (const name of ["permissions.json", "config/settings.json", "sessions/chat.json", "sandbox/state", "workspace-other/file"]) {
      expect(protectedControlEntryFor(join(home, name))).toBe("application-home");
    }
    expect(protectedControlEntryFor(home)).toBe("application-home");
    const shell = manager.checkDetailed("powershell", "builtin", "shell", null, {
      ruleSubject: { kind: "shell", dialect: "powershell", command: "Set-Content -Path notes.txt -Value y", cwd: workspace },
      shellExecution: { runsSandboxed: true, environmentSnapshot: {} },
    });
    // Only the application-home floor is under test; whether this sandboxed write then asks (row 148) or runs (row 147) is the PowerShell startup lane's call.
    expect(shell.pipelineRequest?.floor).toBeUndefined();
    expect(shell.reasonCode).not.toBe("application-home");
    expect(protectedControlEntryFor(join(workspace, ".git/config"))).toBe(".git");
    expect(protectedControlEntryFor(join(workspace, ".ave/permissions.json"))).toBe("application-home");
    expect(isAdmissionDeniedPath(join(workspace, ".ave/keys/key"))).not.toBeNull();
    const escaped = join(home, "config", "settings.json");
    expect(createPermissionPathEvidence(workspace)({ lexical: target, canonical: escaped, effect: "write" }))
      .toMatchObject({ protectedControl: "application-home", projectEscape: true });
    expect(createPermissionPathEvidence(workspace)({ lexical: escaped, canonical: target, effect: "write" }).protectedControl)
      .toBe("application-home");
  });

  it.each([".env", ".env.production", ".ssh/id_rsa", ".aws/credentials", ".kube/config"])("separates an ordinary secret from host admission for %s", (name) => {
    const path = join(project, name);
    expect(isSensitivePath(path, "read")).not.toBeNull();
    expect(isAdmissionDeniedPath(path, "read")).toBeNull();
    expect(createPermissionPathEvidence(project)({ lexical: path, canonical: path, effect: "read" })).toMatchObject({
      secret: expect.any(String), admissionDenial: null, protectedControl: undefined, projectEscape: false,
    });
  });

  it.for(["notes.txt", "id_rsa"])("asks before reading an ordinary secret through a workspace link: %s", async (name, testContext) => {
    const linkType = process.platform === "win32" ? "junction" : "dir";
    if (!canCreateSymlinks(linkType)) testContext.skip("Directory links cannot be created");
    const home = join(project, "fixture-home");
    const ssh = join(home, ".ssh");
    mkdirSync(ssh, { recursive: true });
    writeFileSync(join(ssh, name), "synthetic secret");
    const linked = join(project, "linked");
    symlinkSync(ssh, linked, linkType);
    try {
      const lexical = join(linked, name);
      const canonical = canonicalizePathForMatch(lexical);
      expect(canonical).toBe(canonicalizePathForMatch(join(ssh, name)));
      const path = { lexical, canonical, effect: "read" as const };
      expect(createPermissionPathEvidence(project)(path)).toMatchObject({
        secret: expect.any(String), admissionDenial: null, protectedControl: undefined, projectEscape: false,
      });
      const manager = new PermissionManager(join(root, "permissions.json"));
      manager.setMode("strict");
      await manager.ensureProjectRulesLoaded(project);
      const result = manager.checkDetailed("read_file", "builtin", "read", null, {
        paths: [path], projectRulesCwd: project,
      });
      const shell = manager.checkDetailed("powershell", "builtin", "shell", null, {
        ruleSubject: { kind: "shell", dialect: "powershell", command: `Get-Content -LiteralPath ${quotePowerShell(lexical)}`, cwd: project },
        shellExecution: { runsSandboxed: true, environmentSnapshot: {} }, projectRulesCwd: project,
      });
      for (const outcome of [result, shell]) {
        expect(outcome).toMatchObject({ decision: "ask", reasonCode: "secret-read", pipelineRequest: { secretRead: true } });
        expect(outcome.pipelineRequest?.admissionDenial).toBeUndefined();
        expect(outcome.pipelineRequest?.floor).toBeUndefined();
        expect(outcome.forceModal).toBeUndefined();
      }
    } finally {
      unlinkSync(linked);
    }
  });

  it("keeps read and write facts separate while sharing each decision's policy roots", () => {
    const collect = createPermissionPathEvidence(project);
    const cases = ["ordinary", ".env", ".env.example", ".git/config", "../profile/keys/secret"];
    for (const effect of ["read", "write", "read"] as const) {
      for (const name of cases) {
        const target = join(project, name);
        const path = { lexical: target, canonical: target, effect };
        expect(collect(path)).toEqual({
          ...path,
          secret: isSensitivePath(target, effect),
          admissionDenial: isAdmissionDeniedPath(target, effect),
          protectedControl: effect === "write" ? protectedControlEntryFor(target) : undefined,
          projectEscape: false,
        });
      }
    }
    const secret = join(project, ".env");
    const redirected = join(root, "profile", "keys", "secret");
    expect(collect({ lexical: secret, canonical: redirected, effect: "read" })).toMatchObject({ secret: expect.any(String), admissionDenial: expect.any(String) });
    expect(collect({ lexical: secret, canonical: secret, effect: "read" }).admissionDenial).toBeNull();
  });

  it("refreshes relocated policy roots between decisions without reinterpreting frozen targets", () => {
    const firstHome = join(root, "first-host");
    const nextHome = join(root, "next-host");
    mkdirSync(firstHome);
    mkdirSync(nextHome);
    const homeLink = join(root, "host-state");
    symlinkSync(firstHome, homeLink, "junction");
    vi.stubEnv("AVE_HOME", homeLink);
    const collectFirst = createPermissionPathEvidence(project);
    const firstKey = join(firstHome, "keys", "secret");
    const nextKey = join(nextHome, "keys", "secret");
    const path = (target: string) => ({ lexical: target, canonical: target, effect: "read" as const });
    expect(collectFirst(path(firstKey)).admissionDenial).not.toBeNull();
    expect(collectFirst(path(nextKey)).admissionDenial).toBeNull();
    unlinkSync(homeLink);
    symlinkSync(nextHome, homeLink, "junction");
    const collectNext = createPermissionPathEvidence(project);
    expect(collectNext(path(nextKey)).admissionDenial).not.toBeNull();
    expect(collectNext(path(firstKey)).admissionDenial).toBeNull();
    if (process.platform === "win32") {
      expect(collectFirst(path(firstKey))).toMatchObject({ ...path(firstKey), admissionDenial: null });
      expect(collectFirst(path(nextKey))).toMatchObject({ ...path(nextKey), admissionDenial: expect.any(String) });
    } else {
      expect(collectFirst(path(firstKey)).admissionDenial).not.toBeNull();
    }
  });

  it.each([".env.example", ".env.sample", ".env.template", ".env.dist"])("retains the environment template exclusion for %s", (name) => {
    expect(isSensitivePath(join(project, name), "read")).toBeNull();
  });

  it.each([".git", ".vscode", ".idea", ".husky", ".cargo", ".devcontainer", ".yarn", ".mvn", ".config/git", ".bashrc", ".zshrc", ".zprofile", ".profile", ".envrc", ".gitconfig", ".npmrc", ".mcp.json", ".agents"])("reports protected paths across case and separators for %s", (name) => {
    const target = `${project}/${name}/child`;
    expect(protectedControlEntryFor(target)).toBe(name);
    expect(createPermissionPathEvidence(project)({ lexical: target, canonical: target, effect: "read" }).protectedControl).toBeUndefined();
    expect(createPermissionPathEvidence(project)({ lexical: target, canonical: target, effect: "write" }).protectedControl).toBe(name);
    expect(protectedControlEntryFor(`C:\\workspace\\${name.toUpperCase().replaceAll("/", "\\")}\\child`)).toBe(name);
  });

  // Other agents' config folders are theirs to protect (owner decision 2026-11-25).
  it.each([".githooks", ".pre-commit-config.yaml", "lefthook.yml", ".bash_profile", ".claude/settings.json", ".claude.json", ".codex/config.toml"])("does not extend the protected set with %s", (name) => {
    expect(protectedControlEntryFor(join(project, name))).toBeUndefined();
  });

  it.each([".ave/secrets/token", ".ave/keys/key", ".ave/subscription-runtimes/profile/auth.json", "Library/Keychains/login.keychain-db", "AppData/Roaming/Microsoft/Protect/key", ".config/chromium/Default/Cookies"])("keeps host credential admission for %s", (name) => {
    expect(isAdmissionDeniedPath(join(root, name), "read")).not.toBeNull();
    expect(isAdmissionDeniedPath(join(root, name), "write")).not.toBeNull();
  });

  it("protects relocated application control state without credential admission", () => {
    const path = join(root, "profile", "permissions.json");
    expect(protectedControlEntryFor(path)).toBe("application-home");
    expect(isAdmissionDeniedPath(path)).toBeNull();
  });

  it("retains lexical and canonical protection across a link", () => {
    mkdirSync(join(project, ".git"));
    symlinkSync(join(project, ".git"), join(project, "alias"), process.platform === "win32" ? "junction" : "dir");
    const lexical = join(project, "alias", "config");
    writeFileSync(join(project, ".git", "config"), "synthetic");
    expect(createPermissionPathEvidence(project)({ lexical, canonical: realpathSync.native(lexical), effect: "write" }).protectedControl).toBe(".git");
  });

  it("reports link and parent escape without flooring ordinary absolute external writes", () => {
    const outside = join(root, "outside");
    mkdirSync(outside);
    symlinkSync(outside, join(project, "link"), process.platform === "win32" ? "junction" : "dir");
    expect(createPermissionPathEvidence(project)({ lexical: join(project, "link", "new"), canonical: join(outside, "new"), effect: "write" }).projectEscape).toBe(true);
    expect(createPermissionPathEvidence(project)({ lexical: `${project}/../outside/new`, canonical: join(outside, "new"), effect: "write" }).projectEscape).toBe(true);
    expect(createPermissionPathEvidence(project)({ lexical: join(outside, "new"), canonical: join(outside, "new"), effect: "write" }).projectEscape).toBe(false);
  });

  it("does not turn ordinary secret edits into a forced floor", () => {
    expect(evaluateScopedRules({ kind: "edit", paths: [".env"], cwd: project }, project, [{ pattern: "Edit(**)", action: "allow" }])).toMatchObject({ decision: "allow" });
  });

  it("retains a protected target among multiple edits", () => {
    expect(evaluateScopedRules({ kind: "edit", paths: ["ordinary", ".GIT/config"], cwd: project }, project, [{ pattern: "Edit(**)", action: "allow" }])).toMatchObject({ floor: "Protected control path: .git" });
  });

  it("distinguishes critical delete intent from ordinary recursive deletion", () => {
    for (const command of ["rm -rf /", "rm -rf .", "rm -rf .."]) {
      const result = inspectShellPermissionPaths(command, project);
      if (process.platform === "win32" && command === "rm -rf /") {
        // win32 cannot resolve a drive-less POSIX root, so it fails closed as an unresolved protected write (protected-path) instead.
        expect(result.unknownProtectedWrite, command).toBeDefined();
        expect(result.unproven, command).toBeTruthy();
        continue;
      }
      expect(result.paths.some((path) => path.deleteIntent && criticalDeleteTargetFor(path, [project]) !== undefined), command).toBe(true);
    }
    const ordinary = inspectShellPermissionPaths("rm -rf src", project);
    expect(ordinary.paths.some((path) => path.deleteIntent)).toBe(true);
    expect(ordinary.paths.some((path) => path.deleteIntent && criticalDeleteTargetFor(path, [project]) !== undefined)).toBe(false);
    const home = { lexical: join(project, "alias"), canonical: homedir() };
    expect(criticalDeleteTargetFor(home, [project])).toBe(homedir());
    const removed = inspectPowerShellPermissionPaths("Remove-Item -LiteralPath . -Recurse -Force", project);
    expect(removed.paths.some((path) => path.deleteIntent && criticalDeleteTargetFor(path, [project]) !== undefined)).toBe(true);
    const removedHome = inspectPowerShellPermissionPaths("Remove-Item $HOME -Recurse", project);
    expect(removedHome.paths.some((path) => path.deleteIntent && criticalDeleteTargetFor(path, [project]) !== undefined)).toBe(true);
    expect(inspectShellPermissionPaths("mkdir ordinary", project).paths.some((path) => path.deleteIntent)).toBe(false);
  });

  it("binds every element of a PowerShell comma list to its operand", () => {
    const removed = inspectPowerShellPermissionPaths("Remove-Item 'a', '.git'", project);
    expect(removed.paths.some((path) => path.protectedControl === ".git" && path.deleteIntent)).toBe(true);
    const whole = inspectPowerShellPermissionPaths("Remove-Item -Path a,.", project);
    expect(whole.paths.some((path) => path.deleteIntent && criticalDeleteTargetFor(path, [project]) !== undefined)).toBe(true);
    const created = inspectPowerShellPermissionPaths("New-Item -ItemType Directory '이미지', '../outside'", project);
    expect(created.paths.map((path) => path.projectEscape)).toEqual([false, true]);
    const dynamic = inspectPowerShellPermissionPaths("Remove-Item 'a', $b", project);
    expect(dynamic.unproven).toBe(true);
    expect(dynamic.unknownProtectedWrite).toBeDefined();
  });

  it("keeps a PowerShell comma list bound across the line breaks after its commas", () => {
    for (const command of ["Remove-Item 'a',\n'.git'", "Remove-Item 'a',\r\n\r\n'.git'", "Remove-Item -Path 'a',\n'.git' -Recurse",
      "Remove-Item a, # note\n.git"]) {
      const removed = inspectPowerShellPermissionPaths(command, project);
      expect(removed.paths.filter((path) => path.protectedControl === ".git" && path.deleteIntent), JSON.stringify(command)).toHaveLength(1);
      expect(removed.paths.filter((path) => path.deleteIntent), JSON.stringify(command)).toHaveLength(2);
      expect(removed.paths, JSON.stringify(command)).toHaveLength(2);
    }
    const written = inspectPowerShellPermissionPaths("Set-Content 'a',\n'.git/config' 'x'", project);
    expect(written.paths.filter((path) => path.protectedControl === ".git").map((path) => path.effect)).toEqual(["write"]);
    const copied = inspectPowerShellPermissionPaths("Copy-Item 'x' 'a',\n'.git/hooks'", project);
    expect(copied.paths.filter((path) => path.protectedControl === ".git").map((path) => path.effect)).toEqual(["write"]);
  });

  it("binds New-Item's -Name under its -Path, or under the working directory without one", () => {
    const written = (command: string) => inspectPowerShellPermissionPaths(command, project).paths.filter((path) => path.effect === "write");
    expect(written("New-Item -ItemType Directory -Name '.git'").map((path) => path.protectedControl)).toEqual([".git"]);
    expect(written("New-Item -Path 'sub' -Name '.git'").some((path) => path.protectedControl === ".git" && path.lexical.endsWith(join("sub", ".git")))).toBe(true);
    expect(written("New-Item -Path 'sub' -Name '../notes.txt'").map((path) => path.projectEscape)).toEqual([false, false]);
    expect(written("New-Item -Name '../notes.txt'").map((path) => path.projectEscape)).toEqual([true]);
    expect(inspectPowerShellPermissionPaths("New-Item -Name $n", project).unproven).toBe(true);
    for (const command of ["New-Item -Path 'a', 'sub' -Name '.git'", "New-Item 'a', 'sub' -Name '.git'"]) {
      expect(written(command).filter((path) => path.protectedControl === ".git").map((path) => path.lexical.endsWith(join("sub", ".git"))), command)
        .toEqual([false, true]);
    }
  });

  it("binds a New-Item link's -Value or -Target as a write target", () => {
    const outside = join(root, "outside");
    for (const form of ["-Name j", "-Path j", "j"]) {
      for (const type of ["-ItemType SymbolicLink", "-ItemType Junction", "-ItemType HardLink", "-Type SymbolicLink", "-It Junction"]) {
        for (const value of ["-Value", "-Target"]) {
          const command = `New-Item ${form} ${type} ${value} '../outside'`;
          const facts = inspectPowerShellPermissionPaths(command, project);
          expect(facts.paths.some((path) => path.effect === "write" && path.projectEscape), command).toBe(true);
          const absolute = inspectPowerShellPermissionPaths(`New-Item ${form} ${type} ${value} '${outside}'`, project);
          expect(absolute.paths.some((path) => path.effect === "write" && path.lexical === outside), command).toBe(true);
        }
      }
    }
    const dynamicType = inspectPowerShellPermissionPaths("New-Item -Name j -ItemType $t -Value '../outside'", project);
    expect(dynamicType.paths.some((path) => path.projectEscape)).toBe(true);
    expect(inspectPowerShellPermissionPaths("New-Item -Name j -ItemType Junction -Value $t", project).unproven).toBe(true);
    const content = inspectPowerShellPermissionPaths(`New-Item -Name notes.txt -ItemType File -Value '${outside}'`, project);
    expect(content.paths.map((path) => path.lexical.endsWith("notes.txt"))).toEqual([true]);
  });

  it("binds New-Item's parent past the values of its other parameters", () => {
    const written = inspectPowerShellPermissionPaths("New-Item -Name 'hooks/pre-commit' -Type File -Value x", project).paths.filter((path) => path.effect === "write");
    expect(written.map((path) => path.lexical.replaceAll("\\", "/"))).toEqual([`${project.replaceAll("\\", "/")}/hooks/pre-commit`]);
  });

  it.each([
    "-InformationVariable v", "-iv v", "-InformationAction Continue", "-infa 0", "-OutVariable o", "-ov o", "-ErrorAction Stop", "-ea 0",
    "-ErrorVariable e", "-ev e", "-WarningAction Ignore", "-wa 0", "-WarningVariable w", "-wv w", "-OutBuffer 2", "-ob 2",
    "-PipelineVariable p", "-pv p", "-Verbose", "-vb", "-Debug", "-db", "-Verbose:$false",
  ])("binds New-Item's parent past the common parameter %s", (common) => {
    const written = (command: string) => inspectPowerShellPermissionPaths(command, project).paths.filter((path) => path.effect === "write").map((path) => path.lexical);
    expect(written(`New-Item -Name .git ${common} sub`)).toEqual(written("New-Item -Name .git sub"));
    expect(written("New-Item -Name .git sub").map((path) => path.replaceAll("\\", "/"))).toContain(`${project.replaceAll("\\", "/")}/sub/.git`);
  });

  it.each(["-ErrorAction SilentlyContinue", "-ea 0", "-OutVariable o"])("keeps New-Item's bare -Name when %s may take the parent's place", (extra) => {
    const written = inspectPowerShellPermissionPaths(`New-Item -Name '../outside' ${extra}`, project).paths.filter((path) => path.effect === "write");
    expect(written.some((path) => path.projectEscape)).toBe(true);
  });

  it.each([
    "Import-Csv p.csv | New-Item -Name z1 -ItemType File",
    "[pscustomobject]@{Path='../outside'} | New-Item -Name z2 -ItemType File -Value x",
    "Import-Csv t.csv | New-Item -Name j10 -Value '../../outside'",
    "Get-Item sub | New-Item -Name z3 -ItemType File",
    "Import-Csv p.csv | New-Item -Name .git",
    "[pscustomobject]@{Name='../../outside/n2'} | New-Item sub -ItemType File -Value x",
    "Import-Csv n.csv | New-Item -Path sub -ItemType File -Value x",
    "Import-Csv n.csv | New-Item -Path sub -ItemType Directory",
    "Import-Csv n.csv | New-Item -Path . -ItemType File -Value x",
  ])("marks a New-Item write pipeline input may redirect: %s", (command) => {
    expect(inspectPowerShellPermissionPaths(command, project).unknownProtectedWrite).toEqual(expect.any(String));
  });

  it.each(["New-Item -Name j -Ty Junction -Value '../outside'", "New-Item -Name j -ItemType Junction -Ta '../outside'"])("binds a link target given through a shortened alias: %s", (command) => {
    expect(inspectPowerShellPermissionPaths(command, project).paths.some((path) => path.effect === "write" && path.projectEscape)).toBe(true);
  });

  it("binds a piped New-Item's -Value as a link target when the type is not given", () => {
    const written = inspectPowerShellPermissionPaths("Import-Csv t.csv | New-Item -Path . -Name j -Value '../outside'", project).paths.filter((path) => path.effect === "write");
    expect(written.some((path) => path.projectEscape)).toBe(true);
  });

  it("reads an in-project comma-list mkdir as plain writes with no protected-path floor", () => {
    const created = inspectPowerShellPermissionPaths("New-Item -ItemType Directory -Force -Path '이미지','문서','기타' | Select-Object Name", project);
    expect(created.unknownProtectedWrite).toBeUndefined();
    expect(created.paths.filter((path) => path.effect === "write")).toHaveLength(3);
    expect(created.paths.some((path) => path.projectEscape || path.protectedControl !== undefined || path.deleteIntent === true)).toBe(false);
  });

  it("reports secret reads and protected endpoints from parsed shell bindings", () => {
    const copied = inspectShellPermissionPaths("cp .env ordinary", project);
    expect(copied.paths.find((path) => path.secret !== null)?.effect).toBe("read");
    const command = inspectPowerShellPermissionPaths("Get-Content .env; Copy-Item -LiteralPath .env -Destination .GIT/config", project);
    expect(command.paths.some((path) => path.secret !== null && path.effect === "read")).toBe(true);
    expect(command.paths.some((path) => path.protectedControl === ".git")).toBe(true);
    expect(inspectPowerShellPermissionPaths("Get-Secret token", project).credentialStore).not.toBeNull();
    expect(inspectPowerShellPermissionPaths("Write-Output '.git/config'", project).paths).toEqual([]);
  });

  it("retains proven read-only status commands", () => {
    expect(inspectShellPermissionPaths("git status", project)).toMatchObject({ unproven: null });
  });

  it("collects both endpoints and later protected targets without a policy short circuit", () => {
    const evidence = inspectShellPermissionPaths(`cp .env ../outside; mv ordinary .GIT/config`, project);
    expect(evidence.unproven).toBeNull();
    expect(evidence.paths.some((path) => path.secret !== null && path.admissionDenial === null)).toBe(true);
    expect(evidence.paths.some((path) => path.projectEscape)).toBe(true);
    expect(evidence.paths.some((path) => path.protectedControl === ".git")).toBe(true);
    expect(evidence.paths).toHaveLength(4);
  });
});

describe("implicit and unresolved shell mutation targets", () => {
  it.each([
    "git config core.hooksPath /tmp", "git config --global core.hooksPath /tmp",
    "git config -- core.hooksPath --get", "git config -- core.hooksPath --help",
    "git remote add origin https://example.test/repo", "git remote -v add origin https://example.test/repo",
    "git remote --verbose set-url origin https://example.test/repo", "git remote -- remove origin",
    "git update-ref refs/heads/topic HEAD", "git symbolic-ref HEAD refs/heads/topic",
    "git branch topic", "git tag release", "git stash push", "git update-index --refresh",
    "git read-tree HEAD", "git pack-refs --all", "git reflog expire --all", "git worktree add ../worktree",
    "git submodule update", "git notes add -m note", "git --git-dir=../metadata config key value",
  ])("retains a protected metadata mutation fact for %s", (command) => {
    const facts = inspectShellPermissionPaths(command, project);
    expect(facts.unknownProtectedWrite).toMatch(/protected.*(?:repository|configuration)|repository.*protected/u);
    expect(facts.paths.some((path) => path.effect === "write")).toBe(true);
  });

  it.each([
    "git config --get remote.origin.url", "git config --list", "git config core.hooksPath",
    "git config --file .git/config remote.origin.url", "git config --type path remote.origin.url",
    "git remote -v", "git symbolic-ref HEAD", "git branch --list", "git tag --list",
    "git stash list", "git reflog --date=iso", "git notes --ref=commits show HEAD", "git submodule --quiet status",
  ])("does not invent a protected mutation for %s", (command) => {
    const facts = inspectShellPermissionPaths(command, project);
    expect(facts.unknownProtectedWrite).toBeUndefined();
    expect(facts.paths.filter((path) => path.protectedControl !== undefined)).toEqual([]);
  });

  it.each([
    'echo x > $AVE_HOME/config/settings.json', 'echo x > "$UNKNOWN"', 'echo x > "$(printf out.txt)"',
    'echo x > *.txt', 'tee "$UNKNOWN"', 'cp "$SOURCE" "$DESTINATION"', 'mv source "$DESTINATION"',
    'cp "-t$DESTINATION" source', 'gcc "-o$OUTPUT" source.c', 'gcc "--output=$OUTPUT" source.c',
    'curl -o "$OUTPUT" https://example.test/resource', 'OUT=out.txt; tee "$OUT"',
    'DEST=out.txt; cp -- source "$DEST"', 'cat "$READ"; echo x > "$WRITE"',
  ])("retains an unresolved protected-write possibility for %s", (command) => {
    expect(inspectShellPermissionPaths(command, project).unknownProtectedWrite).toBeDefined();
  });

  it.each(['cat "$READ"', 'python -c "$CODE"', 'echo "$TEXT"', 'cp -- "$SOURCE" out.txt'])
  ("does not turn ordinary read/program uncertainty into a protected write: %s", (command) => {
    expect(inspectShellPermissionPaths(command, project).unknownProtectedWrite).toBeUndefined();
  });

  it("binds a simple write target only to the actual initial host environment", () => {
    const environment = { OUTPUT: join(project, "out.txt"), PWD: project };
    const facts = inspectShellPermissionPaths('echo x > "$OUTPUT"', project, { dialect: "bash", environment });
    expect(facts.unknownProtectedWrite).toBeUndefined();
    expect(facts.resolvedWriteTargetsOnly).toBe(true);
    expect(facts.paths).toContainEqual(expect.objectContaining({ canonical: join(project, "out.txt"), effect: "write" }));
    expect(inspectShellPermissionPaths('OUTPUT=out.txt; echo x > "$OUTPUT"', project).unknownProtectedWrite).toBeDefined();
    expect(inspectShellPermissionPaths('echo "$TEXT" > "$OUTPUT"', project, { dialect: "bash", environment: { ...environment, TEXT: "x" } }).resolvedWriteTargetsOnly).toBeUndefined();
  });
});

describe("shell target operand roles", () => {
  for (const mode of ["strict", "auto", "allow"] as const) {
    it.each(["output_document", "logfile", "dir_prefix", "save_cookies", "hsts_file", "rejected_log", "warc_file", "warc_tempdir", "default_page"])(`keeps structured transfer output protected in ${mode}: %s`, setting => {
      const manager = new PermissionManager(join(root, "permissions.json"));
      manager.setMode(mode);
      for (const headless of [false, true]) {
        const result = manager.checkDetailed("bash", "builtin", "shell", null, {
          ruleSubject: { kind: "shell", dialect: "bash", command: `wget -e '${setting}=.git/config' https://example.test`, cwd: project },
          shellExecution: { runsSandboxed: true }, headless,
        });
        expect(result).toMatchObject(headless ? { decision: "deny", reasonCode: "no-approver" }
          : { decision: "ask", forceModal: true, reasonCode: "protected-path" });
        expect(result.reviewer).toBeUndefined();
      }
    });

    it.each(["curl --stderr .git/config https://example.test", "curl --ssl-sessions .git/config https://example.test",
      "wget --warc-tempdir .git/config https://example.test", "wget --default-page .git/config https://example.test"])(`keeps typed transfer output protected in ${mode}: %s`, command => {
      const manager = new PermissionManager(join(root, "permissions.json"));
      manager.setMode(mode);
      for (const headless of [false, true]) {
        const result = manager.checkDetailed("bash", "builtin", "shell", null, {
          ruleSubject: { kind: "shell", dialect: "bash", command, cwd: project }, shellExecution: { runsSandboxed: true }, headless,
        });
        expect(result).toMatchObject(headless ? { decision: "deny", reasonCode: "no-approver" }
          : { decision: "ask", forceModal: true, reasonCode: "protected-path" });
      }
    });
  }

  for (const mode of ["strict", "auto", "allow"] as const) {
    it(`retains a computed database writer floor in ${mode}`, () => {
      const manager = new PermissionManager(join(root, "permissions.json"));
      manager.setMode(mode);
      for (const headless of [false, true]) {
        const result = manager.checkDetailed("bash", "builtin", "shell", null, {
          ruleSubject: { kind: "shell", dialect: "bash", command: "sqlite3 :memory: \"SELECT writefile(filename, 'bytes') FROM files;\"", cwd: project },
          shellExecution: { runsSandboxed: true }, headless,
        });
        expect(result).toMatchObject(headless ? { decision: "deny", reasonCode: "no-approver" }
          : { decision: "ask", forceModal: true, reasonCode: "protected-path" });
      }
    });
  }

  it.each(["post_file", "body_file", "private_key", "choose_config", "input", "load_cookies"])("retains structured transfer input as a read: %s", setting => {
    const facts = inspectShellPermissionPaths(`wget --execute '${setting}=.git/config' https://example.test`, project);
    expect(facts.paths).toContainEqual(expect.objectContaining({ canonical: join(project, ".git", "config"), effect: "read", protectedControl: undefined }));
    expect(facts.unknownProtectedWrite).toBeUndefined();
  });

  it.each(["gcc -MF.git/config source.c", "clang -MJ.git/config source.c", "clang --dependency-file=.git/config source.c",
    "clang --serialize-diagnostics=.git/config source.c", "find . -fprint .git/config", "find . -fprint0 .git/config",
    "find . -fls .git/config", "find . -fprintf .git/config '%p'", "sort -T.git input.txt", "sort --temporary-directory=.git input.txt",
    "patch .git/config patch.txt", "patch -o .git/config original.txt", "gzip .git/config", "gzip -d .git/config",
    "openssl req -keyout .git/config", "ssh-keygen -f .git/config", "ssh-keygen -l -p -f .git/config",
    "gzip -- '-x/../.git/config'", "uv run -- gcc -MF.git/config source.c"])("retains known writer operand effects: %s", command => {
    const facts = inspectShellPermissionPaths(command, project);
    expect(facts.paths).toContainEqual(expect.objectContaining({ effect: "write", protectedControl: ".git" }));
  });

  it.each(["gcc -I.git source.c", "find . -newer .git/config", "find . -samefile .git/config", "find . -files0-from .git/config",
    "find . -name '-delete' -print", "patch -o out.txt .git/config", "patch -i .git/config original.txt",
    "patch --dry-run .git/config patch.txt", "patch --check .git/config patch.txt",
    "gzip -c .git/config", "gzip -t .git/config", "gzip -l .git/config", "ssh-keygen -lf .git/config"])("does not turn a known input into a protected mutation: %s", command => {
    const facts = inspectShellPermissionPaths(command, project);
    expect(facts.paths.filter(path => path.protectedControl !== undefined)).toEqual([]);
    expect(facts.unknownProtectedWrite).toBeUndefined();
  });

  it("keeps a deletion-looking search pattern outside the delete floor", () => {
    const command = "find . -name '-delete' -print";
    const facts = inspectShellPermissionPaths(command, project);
    expect(facts.paths.every(path => path.deleteIntent === undefined)).toBe(true);
    for (const mode of ["strict", "auto", "allow"] as const) {
      const manager = new PermissionManager(join(root, "permissions.json"));
      manager.setMode(mode);
      const result = manager.checkDetailed("bash", "builtin", "shell", null, {
        ruleSubject: { kind: "shell", dialect: "bash", command, cwd: project }, shellExecution: { runsSandboxed: true },
      });
      expect(result.forceModal).not.toBe(true);
      expect(result.reasonCode).not.toBe("critical-delete");
    }
  });

  it("retains parsed deletion intent on filesystem search roots", () => {
    const facts = inspectShellPermissionPaths("find . -delete", project);
    expect(facts.paths).toContainEqual(expect.objectContaining({ canonical: project, effect: "write", deleteIntent: true }));
  });

  it.each(["xcopy /E source .git/hooks", "copy.exe /b source .git/config", "robocopy /E source .git/hooks", "xcopy /E source out .git/hooks", "copy.exe /b source out .git/config"])("retains native copy destinations after slash options and excess operands: %s", command => {
    const facts = inspectShellPermissionPaths(command, project);
    expect(facts.paths).toContainEqual(expect.objectContaining({ effect: "write", protectedControl: ".git" }));
  });

  it.each(["xcopy /E .git/hooks out", "copy.exe /b .git/config out", "robocopy /E .git/hooks out"])("keeps native copy source-only protected paths as reads: %s", command => {
    const facts = inspectShellPermissionPaths(command, project);
    expect(facts.paths).toContainEqual(expect.objectContaining({ effect: "read" }));
    expect(facts.paths.filter(path => path.protectedControl !== undefined)).toEqual([]);
  });

  it("retains an explicit native log output separately from the ordinary destination", () => {
    const facts = inspectShellPermissionPaths("robocopy source out /LOG:.git/config", project);
    expect(facts.paths).toContainEqual(expect.objectContaining({ canonical: join(project, ".git", "config"), effect: "write", protectedControl: ".git" }));
  });

  it.each(['xcopy "$SOURCE" out', 'copy.exe "$SOURCE" out', 'robocopy "$SOURCE" out'])("retains possible output-option injection in an unknown native source: %s", command => {
    expect(inspectShellPermissionPaths(command, project).unknownProtectedWrite).toBeDefined();
  });

  it.each(["Set-Content .npmrc x", "Add-Content .npmrc x", "Out-File -FilePath .npmrc -InputObject x", "Set-Content -Path .npmrc -Value x"])("retains declared writer bindings across native argument inspection: %s", command => {
    const facts = inspectShellPermissionPaths(command, project);
    expect(facts.paths).toContainEqual(expect.objectContaining({ canonical: join(project, ".npmrc"), effect: "write", protectedControl: ".npmrc" }));
  });

  it.each(["unknown-tool .npmrc x", "Set-Content out.txt .npmrc", "Set-Content -Path out.txt -Value .npmrc"])("does not turn writer data or unknown-tool data into destinations: %s", command => {
    const facts = inspectShellPermissionPaths(command, project);
    expect(facts.unknownProtectedWrite).toBeUndefined();
    expect(facts.paths.filter(path => path.protectedControl !== undefined)).toEqual([]);
  });

  it("keeps a declared copy source read-only while preserving moved-source mutation", () => {
    const copied = inspectShellPermissionPaths("Copy-Item ~/.ssh/id_rsa out.txt", project);
    expect(copied.unknownProtectedWrite).toBeUndefined();
    expect(copied.paths).toContainEqual(expect.objectContaining({ effect: "read", secret: expect.any(String) }));
    expect(copied.paths).toContainEqual(expect.objectContaining({ canonical: join(project, "out.txt"), effect: "write" }));
    const moved = inspectShellPermissionPaths("Move-Item .git/config out.txt", project);
    expect(moved.paths).toContainEqual(expect.objectContaining({ canonical: join(project, ".git", "config"), effect: "write", protectedControl: ".git" }));
  });


  it("retains the actual output effect of a read-like repository command", () => {
    const facts = inspectShellPermissionPaths("git diff --output=.git/config", project);
    expect(facts.paths).toContainEqual(expect.objectContaining({ canonical: join(project, ".git", "config"), effect: "write", protectedControl: ".git" }));
  });

  const gitOutputs = [
    "git -C .git/hooks diff --output=x", "git -C .git/hooks log --output x", "git -C .git -C hooks diff --output=x",
    "git -c a.b=c -C .git diff --output=hooks/x", "git -C sub diff --output=../.git/hooks/x",
  ];
  it.each([
    ...gitOutputs.map((command) => ["bash", command]), ["bash", "cd .git && git -C hooks diff --output=x"],
    ...gitOutputs.map((command) => ["powershell", command]), ["powershell", "Set-Location .git; git -C hooks diff --output=x"],
  ])("judges git's output file in the folder git works in (%s): %s", (shell, command) => {
    mkdirSync(join(project, ".git", "hooks"), { recursive: true });
    mkdirSync(join(project, "sub"));
    const facts = shell === "bash" ? inspectShellPermissionPaths(command, project) : inspectPowerShellPermissionPaths(command, project);
    expect(facts.paths).toContainEqual(expect.objectContaining({ canonical: join(project, ".git", "hooks", "x"), effect: "write", protectedControl: ".git" }));
  });

  it("leaves git's output file unresolved when the folder git works in is unknown", () => {
    expect(inspectShellPermissionPaths('git -C "$FOLDER" diff --output=x', project).unknownProtectedWrite).toBeDefined();
  });

  const url = "https://example.invalid/x";
  it.each([
    `cd .vscode && curl -O ${url}`, `cd .vscode && curl -sSLO ${url}`, `cd .vscode && curl --remote-name ${url}`,
    `cd .vscode && curl --remote-name-all ${url}`, `cd .vscode && curl -OJ ${url}`, `curl --output-dir .vscode -O ${url}`,
    `cd .vscode && curl --output-dir ../sub -O ${url} --next -O ${url}`,
  ])("judges the folder curl writes its own file name into: %s", (command) => {
    for (const folder of ["sub", ".vscode"]) mkdirSync(join(project, folder));
    const facts = inspectShellPermissionPaths(command, project);
    expect(facts.paths).toContainEqual(expect.objectContaining({ canonical: expect.stringContaining(join(project, ".vscode")), effect: "write", protectedControl: ".vscode" }));
  });

  it.each([
    [`curl -O https://example.invalid/a/.mcp.json`, ".mcp.json"], [`curl -sSLO 'https://example.invalid/.mcp.json?raw=a/b#c'`, ".mcp.json"],
    [`curl --remote-name-all ${url} https://example.invalid/.mcp.json`, ".mcp.json"], [`curl -O --url https://example.invalid/.mcp.json`, ".mcp.json"],
    [`curl -O ${url} --next -O https://example.invalid/.mcp.json`, ".mcp.json"], [`curl --output-dir sub -O https://example.invalid/.mcp.json`, "sub/.mcp.json"],
    ["curl -O https://example.invalid/a/.mcp.json/", ".mcp.json"], ["curl -O 'https://example.invalid/.mcp.json/./?q=1'", ".mcp.json"],
    ["curl -OJ https://example.invalid/.mcp.json", ".mcp.json"],
  ])("judges the file curl names after its URL as a direct write: %s", (command, file) => {
    mkdirSync(join(project, "sub"));
    const direct = inspectShellPermissionPaths(`echo x > ${file}`, project).paths.find((path) => path.effect === "write");
    expect(direct?.protectedControl).toBeDefined();
    expect(inspectShellPermissionPaths(command, project).paths).toContainEqual(expect.objectContaining({
      canonical: direct?.canonical, effect: "write", protectedControl: direct?.protectedControl,
    }));
  });

  it.each(['curl -O "$URL"', "curl -O https://example.invalid/", `curl -OJ ${url}`])("judges the folder when no file name can be read: %s", (command) => {
    expect(inspectShellPermissionPaths(command, project).paths).toContainEqual(expect.objectContaining({ canonical: project, effect: "write" }));
  });

  it.runIf(process.platform === "win32")("treats a drive's own folder as an unknown git folder", () => {
    expect(inspectShellPermissionPaths("git -C C:sub diff --output=x", project).unknownProtectedWrite).toBeDefined();
    expect(inspectShellPermissionPaths("git -C C:sub diff", project).unknownProtectedWrite).toBeUndefined();
  });

  it.runIf(process.platform === "win32")("judges the folder curl.exe writes its own file name into from PowerShell", () => {
    mkdirSync(join(project, ".vscode"));
    const facts = inspectPowerShellPermissionPaths(`Set-Location .vscode; curl.exe -sSLO ${url}`, project);
    expect(facts.paths).toContainEqual(expect.objectContaining({ canonical: expect.stringContaining(join(project, ".vscode")), effect: "write", protectedControl: ".vscode" }));
  });

  it("judges only the output folder when curl is given one", () => {
    for (const folder of ["sub", ".vscode"]) mkdirSync(join(project, folder));
    const facts = inspectShellPermissionPaths(`cd .vscode && curl --output-dir '${join(project, "sub")}' -O ${url}`, project);
    expect(facts.paths.filter((path) => path.effect === "write").map((path) => path.canonical)).toEqual([join(project, "sub"), join(project, "sub", "x")]);
  });

  it.each([
    "git -C sub diff", "git -C sub log", "git -C sub diff --output=x.patch", `curl -O ${url}`, `curl -sSLO ${url}`,
    "curl -O https://example.invalid/a/", `curl -OJ ${url}`, `cd .vscode && curl ${url}`, "tar -xf a.tar",
  ])("finds no protected write in %s", (command) => {
    for (const folder of ["sub", ".vscode"]) mkdirSync(join(project, folder));
    const facts = inspectShellPermissionPaths(command, project);
    expect(facts.paths.filter((path) => path.effect === "write" && path.protectedControl !== undefined)).toEqual([]);
  });

  it.each(["python3 opaque.py .git/config", "unknown-tool .git/config", "python3 -c 'print(1)' .git/config", "./.git/helper"])("does not infer a mutation from opaque program data or loading: %s", command => {
    const facts = inspectShellPermissionPaths(command, project);
    expect(facts.unknownProtectedWrite).toBeUndefined();
    expect(facts.paths.filter(path => path.protectedControl !== undefined)).toEqual([]);
    expect(facts.paths).toContainEqual(expect.objectContaining({ effect: "read" }));
  });

  it.each(["echo x > .git/config", "cp source .git/config", "git config core.hooksPath /tmp", 'cp source "$OUTPUT"'])("retains actual mutation roles despite ordinary program-data treatment: %s", command => {
    const facts = inspectShellPermissionPaths(command, project);
    expect(facts.unknownProtectedWrite !== undefined || facts.paths.some(path => path.protectedControl !== undefined)).toBe(true);
  });

  it("distinguishes a moved protected source from a copied read source", () => {
    const moved = inspectShellPermissionPaths("mv .git/config out", project);
    expect(moved.paths).toContainEqual(expect.objectContaining({ canonical: join(project, ".git", "config"), effect: "write", protectedControl: ".git" }));
    const copied = inspectShellPermissionPaths("cp .git/config out", project);
    expect(copied.paths).toContainEqual(expect.objectContaining({ canonical: join(project, ".git", "config"), effect: "read", protectedControl: undefined }));
    expect(copied.paths.filter(path => path.protectedControl !== undefined)).toEqual([]);
  });

  it("retains opaque execution proof when its path argument has no mutation role", () => {
    const manager = new PermissionManager(join(root, "permissions.json"));
    manager.setMode("allow");
    const result = manager.checkDetailed("bash", "builtin", "shell", null, {
      ruleSubject: { kind: "shell", dialect: "bash", command: 'python3 -c "$CODE" .git/config', cwd: project },
      shellExecution: { runsSandboxed: true },
    });
    expect(result.pipelineRequest?.shell?.unproven).toBe(true);
    expect(result.pipelineRequest?.floor).toBeUndefined();
    expect(result).toMatchObject({ decision: "allow", reasonCode: "allow-mode" });
  });

  it("keeps archive creation sources separate from extraction destinations", () => {
    const archive = join(project, "x.tgz");
    const create = inspectShellPermissionPaths(`tar -C ~ -czf ${JSON.stringify(archive)} .`, project);
    expect(create.unknownProtectedWrite).toBeUndefined();
    expect(create.paths).toContainEqual(expect.objectContaining({ canonical: archive, effect: "write" }));
    expect(create.paths.some(path => path.effect === "read")).toBe(true);
    expect(inspectShellPermissionPaths(`tar -C ~ -xzf ${JSON.stringify(archive)}`, project).unknownProtectedWrite).toBeDefined();
  });

  // A path-valued short option takes the rest of its word: the `r` of `-xfbar.tar` names the archive, not -r (append).
  it("reads a glued tar archive name as extraction, not creation", () => {
    const outside = join(root, "out");
    // Quoted: bash drops the backslashes of an unquoted Windows path.
    const extract = inspectShellPermissionPaths(`tar -xfbar.tar -C'${outside}'`, project);
    expect(extract.paths).toContainEqual(expect.objectContaining({ canonical: outside, effect: "write" }));
    expect(extract.paths).toContainEqual(expect.objectContaining({ canonical: join(project, "bar.tar"), effect: "read" }));
  });

  it("retains secret-read evidence for an unresolved home-relative reader operand", () => {
    const facts = inspectShellPermissionPaths("cat ~/.ssh/id_rsa", project);
    expect(facts.unknownProtectedWrite).toBeUndefined();
    expect(facts.paths).toContainEqual(expect.objectContaining({ effect: "read", secret: expect.any(String) }));
  });

  it.each(['pwsh -enc $env:PAYLOAD > out.txt', '$COMMAND > out.txt'])("keeps a literal current-command redirect outside callee opacity: %s", command => {
    const facts = inspectShellPermissionPaths(command, project);
    expect(facts.unknownProtectedWrite).toBeUndefined();
    expect(facts.paths).toContainEqual(expect.objectContaining({ canonical: join(project, "out.txt"), effect: "write" }));
  });

  it("retains prefix-assignment state for an unknown callee's redirect", () => {
    const facts = inspectShellPermissionPaths('OUTPUT=.git/config $COMMAND > "$OUTPUT"', project,
      { dialect: "bash", environment: { OUTPUT: join(project, "out.txt") } });
    expect(facts.paths).toContainEqual(expect.objectContaining({ canonical: join(project, ".git", "config"), effect: "write", protectedControl: ".git" }));
    expect(facts.unknownProtectedWrite).toBeDefined();
  });

  it("retains a host-bound redirect before an unknown callee but invalidates later write state", () => {
    const environment = { OUTPUT: join(project, "out.txt") };
    expect(inspectShellPermissionPaths('$COMMAND > "$OUTPUT"', project, { dialect: "bash", environment }).unknownProtectedWrite).toBeUndefined();
    expect(inspectShellPermissionPaths('$COMMAND > "$OUTPUT"; echo x > later.txt', project, { dialect: "bash", environment }).unknownProtectedWrite).toBeDefined();
  });

  it.each(["strict", "auto", "allow"] as const)("refuses a root deletion from inherited group stdin in %s", mode => {
    const manager = new PermissionManager(join(root, "permissions.json"));
    manager.setMode(mode);
    manager.setRules([{ pattern: "bash", action: "allow" }]);
    for (const headless of [false, true]) {
      const result = manager.checkDetailed("bash", "builtin", "shell", null, {
        ruleSubject: { kind: "shell", dialect: "bash", command: "( bash ) <<'EOF'\nrm -rf /\nEOF", cwd: project },
        shellExecution: { runsSandboxed: true }, headless,
      });
      expect(result).toMatchObject({ decision: "deny", reasonCode: "drive-root-delete" });
      expect(result.reviewer).toBeUndefined();
    }
  });

  it.each(["( bash </dev/null )", "( bash 0</dev/null )", "( echo ready | bash )", "( bash ) 3<<'OTHER'\nrm -rf /\nOTHER"])("keeps inherited input out of an overridden descriptor: %s", body => {
    const command = body.includes("OTHER") ? body : `${body} <<'EOF'\nrm -rf /\nEOF`;
    const facts = inspectShellPermissionPaths(command, project);
    expect(facts.paths.some(path => path.deleteIntent)).toBe(false);
    expect(facts.unknownProtectedWrite).toBeUndefined();
  });

  it("retains repeated operand facts while observing one physical identity per decision", () => {
    const target = join(project, "notes.txt");
    writeFileSync(target, "ordinary");
    const physicalReads = vi.spyOn(realpathSync, "native");
    try {
      const facts = inspectShellPermissionPaths("cat notes.txt notes.txt notes.txt", project);
      expect(facts.paths.filter(path => path.canonical === target)).toHaveLength(3);
      // Once per decision on posix; win32 resolves both the lexical and the physical-parent reading (link-ambiguity check), so twice.
      expect(physicalReads.mock.calls.filter(([path]) => path === target)).toHaveLength(process.platform === "win32" ? 2 : 1);
    } finally { physicalReads.mockRestore(); }
  });

  it("refreshes physical aliases between separate permission decisions", () => {
    const first = join(project, "first");
    const second = join(project, "second");
    mkdirSync(first); mkdirSync(second);
    writeFileSync(join(first, "notes.txt"), "first");
    writeFileSync(join(second, "notes.txt"), "second");
    const alias = join(project, "current");
    symlinkSync(first, alias, "junction");
    expect(inspectShellPermissionPaths("cat current/notes.txt", project).paths).toContainEqual(expect.objectContaining({ canonical: join(first, "notes.txt") }));
    unlinkSync(alias); symlinkSync(second, alias, "junction");
    expect(inspectShellPermissionPaths("cat current/notes.txt", project).paths).toContainEqual(expect.objectContaining({ canonical: join(second, "notes.txt") }));
  });

  it("keeps distinct read and delete evidence for the same protected spelling", () => {
    mkdirSync(join(project, ".git"));
    writeFileSync(join(project, ".git", "config"), "ordinary");
    const paths = inspectShellPermissionPaths("cat .git/config; rm .git/config", project).paths;
    expect(paths).toContainEqual(expect.objectContaining({ effect: "read", protectedControl: undefined }));
    expect(paths).toContainEqual(expect.objectContaining({ effect: "write", protectedControl: ".git", deleteIntent: true }));
  });

  it.each(["strict", "auto", "allow"] as const)("retains later mutation evidence after opaque state in %s", mode => {
    const manager = new PermissionManager(join(root, "permissions.json"));
    manager.setMode(mode);
    manager.setRules([{ pattern: "bash", action: "allow" }]);
    symlinkSync(join(project, "missing"), join(project, "dangling"), "file");
    const check = (command: string, headless: boolean) => manager.checkDetailed("bash", "builtin", "shell", null, {
      ruleSubject: { kind: "shell", dialect: "bash", command, cwd: project },
      shellExecution: { runsSandboxed: true }, headless,
    });
    for (const before of ["eval true", "source missing", "cat dangling"]) {
      for (const target of [".git/config", '"$OUTPUT"']) {
        const command = `${before}; echo x > ${target}`;
        expect(check(command, false)).toMatchObject({ decision: "ask", forceModal: true, reasonCode: "protected-path" });
        expect(check(command, true)).toMatchObject({ decision: "deny", reasonCode: "no-approver" });
      }
      const opaque = check(before, false);
      expect(opaque).toMatchObject({ decision: "allow", reasonCode: "rule-allow" });
      expect(opaque.pipelineRequest?.floor).toBeUndefined();
    }
  });

  it.each([
    ["git init", () => `Creates a git repository (.git) at ${project}`],
    ["git init nested", () => `Creates a git repository (.git) at ${join(project, "nested")}`],
    ["git clone https://example.test/repository.git target", () => `Clones https://example.test/repository.git into ${join(project, "target")} (creates its .git)`],
    ["git clone https://example.test/repository.git", () => `Clones https://example.test/repository.git into ${join(project, "repository")} (creates its .git)`],
    ["git clone --bare https://example.test/repository.git target", () => `Clones https://example.test/repository.git into ${join(project, "target")} (creates its .git)`],
  ] as const)("names the repository %s creates and keeps its write evidence", (command, reason) => {
    const facts = inspectShellPermissionPaths(command, project);
    expect(facts.unknownProtectedWrite).toBe(reason());
    expect(facts.createsRepository).toBe(true);
    expect(facts.paths.some((path) => path.effect === "write")).toBe(true);
  });

  it.each(["cat r.txt | xargs -n1 git clone", "cat r.txt | xargs -I{} git clone {}", "find . -name '*.git' -exec git clone {} ';'", "cat r.txt | xargs git init"])("marks repository creation for %s, where a runner completes the command", (command) => {
    expect(inspectShellPermissionPaths(command, project).createsRepository).toBe(true);
  });

  it("names every write that a command behind a runner leaves open", () => {
    const open = (command: string) => inspectShellPermissionPaths(command, project);
    for (const command of ['cp a "$D"; cp b "$E"', "git clone x y; cp a \"$D\""]) {
      const [bare, behind] = [open(command), open(`flock f bash -c '${command}'`)];
      expect([...behind.openWrites ?? [behind.unknownProtectedWrite]], command).toEqual([...bare.openWrites ?? [bare.unknownProtectedWrite]]);
      expect(bare.unknownProtectedWrite, command).toBeDefined();
    }
  });

  it("names the working folder when a runner clones into it", () => {
    expect(inspectShellPermissionPaths("cat r.txt | xargs -I{} git clone {} .", project).clonedInto).toEqual(inspectShellPermissionPaths("git clone x .", project).clonedInto);
  });

  it.each(["git init \"$d\"", "git -C \"$d\" init", "bash -c 'git init'", "sh -c 'git clone https://example.test/repository.git'",
    "pwsh -Command 'git init'", "git clone --re x https://example.test/repository.git y"])("marks repository creation for %s even when its target is unresolved", (command) => {
    const facts = inspectShellPermissionPaths(command, project);
    expect(facts.createsRepository).toBe(true);
    expect(facts.unknownProtectedWrite).toBeDefined();
  });

  it("keeps repository clone help outside mutation evidence", () => {
    expect(inspectShellPermissionPaths("git clone --help", project).unknownProtectedWrite).toBeUndefined();
  });

  it.each(["eval '.git/config'", "source .git/config", "alias 'x=cat .git/config'", "shopt -s expand_aliases; alias 'x=curl -T notes.txt'; x https://example.test", "eval true; cd .git", "eval true; cat .git/config"])("does not mistake opaque code or directory navigation for mutation: %s", command => {
    const facts = inspectShellPermissionPaths(command, project);
    expect(facts.unknownProtectedWrite).toBeUndefined();
    expect(facts.paths.filter(path => path.effect === "write" && path.protectedControl !== undefined)).toEqual([]);
  });

  it("keeps URL data distinct from a known filesystem output slot after opaque state", () => {
    expect(inspectShellPermissionPaths("eval true; helper https://example.test/resource", project).unknownProtectedWrite).toBeUndefined();
    expect(inspectShellPermissionPaths("eval true; cp source https://example.test/.git/config", project).unknownProtectedWrite).toBeDefined();
  });

  it.each([
    'for x in "$UNKNOWN"; do echo x > "$OUTPUT"; done',
    'while eval true; do echo x > .git/config; break; done',
  ])("retains possible loop-body mutation after uncertain execution: %s", command => {
    expect(inspectShellPermissionPaths(command, project).unknownProtectedWrite).toBeDefined();
  });

  it("keeps a literal protected mutation visible in a loop with unknown data values", () => {
    const facts = inspectShellPermissionPaths('for x in "$UNKNOWN"; do echo x > .git/config; done', project);
    expect(facts.paths).toContainEqual(expect.objectContaining({ effect: "write", protectedControl: ".git" }));
  });

  it("preserves the known project directory for an unknown data-only iterator", () => {
    const facts = inspectShellPermissionPaths('for x in "$UNKNOWN"; do echo x > out.txt; done', project);
    expect(facts.unknownProtectedWrite).toBeUndefined();
    expect(facts.paths).toContainEqual(expect.objectContaining({ canonical: join(project, "out.txt"), effect: "write" }));
  });

  it.each(['for x in "$UNKNOWN"; do echo "$x"; done', 'f() { echo x > .git/config; }; eval true'])("does not turn loop data or a dormant function into mutation: %s", command => {
    const facts = inspectShellPermissionPaths(command, project);
    expect(facts.unknownProtectedWrite).toBeUndefined();
    expect(facts.paths.filter(path => path.effect === "write" && path.protectedControl !== undefined)).toEqual([]);
  });

  it.each(['cp source "${TARGET:?}"', 'tee "${TARGET:?}"', 'cp "$SOURCE" out.txt'])
  ("keeps a write possibility when argument resolution cannot establish its role: %s", (command) => {
    expect(inspectShellPermissionPaths(command, project).unknownProtectedWrite).toBeDefined();
  });

  it("keeps configuration query paths read-only after repository cwd changes", () => {
    const outside = join(root, "outside");
    mkdirSync(outside);
    const facts = inspectShellPermissionPaths(`git -C '${outside}' config --file relative --get key`, project);
    expect(facts.unknownProtectedWrite).toBeUndefined();
    expect(facts.paths).toContainEqual(expect.objectContaining({ canonical: join(outside, "relative"), effect: "read" }));
    expect(facts.paths.some((path) => path.canonical === join(project, "relative"))).toBe(false);
  });

  it("does not treat a directory change as a protected file mutation", () => {
    mkdirSync(join(project, ".git"));
    const facts = inspectShellPermissionPaths("cd .git", project);
    expect(facts.unknownProtectedWrite).toBeUndefined();
    expect(facts.paths.every((path) => path.protectedControl === undefined)).toBe(true);
  });
});

describe("non-output option roles", () => {
  it.each(['grep -o "$PATTERN" file', 'ls -o "$READ"', 'ssh -o "$OPTION" host', 'python -c "-o$CODE"'])
  ("does not infer a filesystem write from a non-output option: %s", (command) => {
    expect(inspectShellPermissionPaths(command, project).unknownProtectedWrite).toBeUndefined();
  });
});

describe("nested evidence limits", () => {
  it("retains a real nested parser limit through the nested-command error wrapper", () => {
    const nested = ":;".repeat(MAX_SHELL_ANALYSIS_TOKENS + 1);
    const command = `bash -c '${nested}'`;
    expect(Buffer.byteLength(command)).toBeLessThan(SHELL_ANALYSIS_LIMITS.sourceBytes);
    expect(inspectShellPermissionPaths(command, project).unproven?.kind).toBe("analysis-limit");
  });
});

describe("repository push metadata targets", () => {
  it.each(["git push origin topic", "git push -u https://example.test/repo topic", "git push --force https://example.test/repo topic", "git push https://example.test/repo :topic"])("retains a local metadata mutation for %s", (command) => {
    expect(inspectShellPermissionPaths(command, project).unknownProtectedWrite).toBeDefined();
  });
  it.each(["git push http://example.test/repo", "git push --dry-run origin topic"])("does not invent a local metadata target for %s", (command) => {
    expect(inspectShellPermissionPaths(command, project).unknownProtectedWrite).toBeUndefined();
  });
});
