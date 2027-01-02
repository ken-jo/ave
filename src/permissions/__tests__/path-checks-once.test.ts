import { mkdirSync, mkdtempSync, realpathSync, symlinkSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { configureHostResources } from "../../main/host-resources.js";
import type { PermissionCheckResult } from "../permission-manager.js";
import { cleanupTmpDir, removeLinkOnly } from "../../__tests__/support/tmp-dir-teardown.js";

const lookups = vi.hoisted(() => ({ made: [] as string[], after: undefined as ((path: string) => void) | undefined, unread: "" }));
vi.mock("node:fs", async (importOriginal) => {
  const real = await importOriginal<typeof import("node:fs")>();
  const made = <T>(name: string, path: unknown, read: () => T): T => {
    if (name === "realpath" && path === lookups.unread) {
      lookups.unread = "";
      throw Object.assign(new Error("EIO"), { code: "EIO" });
    }
    const answer = read();
    lookups.made.push(`${name} ${String(path)}`);
    lookups.after?.(String(path));
    return answer;
  };
  const native = Object.assign((path: string) => made("realpath", path, () => real.realpathSync.native(path)), real.realpathSync.native);
  return {
    ...real,
    lstatSync: (...args: Parameters<typeof real.lstatSync>) => made("lstat", args[0], () => real.lstatSync(...args)),
    realpathSync: Object.assign((path: string) => real.realpathSync(path), real.realpathSync, { native }),
  };
});

const { withLocalityDecision, withSharedLookups } = await import("../../shared/local-path-io.js");
const { isSensitivePath } = await import("../sensitive-paths.js");
const { decidePermission } = await import("../decision-pipeline.js");
const { buildHostShellExecutionPlan } = await import("../host-shell-execution-plan.js");
const { PermissionManager } = await import("../permission-manager.js");
const { ProjectRuleScopes } = await import("../rules/rule-scopes.js");
const { captureShellWorkingDirectoryIdentity, matchesShellWorkingDirectoryIdentity } = await import("../shell-working-directory-identity.js");
const { __issueHostShellExecutionPlanForTest } = await import("../sandbox-capability.js");

describe.runIf(process.platform === "win32")("one evaluation reads each path once", () => {
  let root: string;
  let project: string;
  let home: string;
  const lead = (link: string, target: string) => {
    removeLinkOnly(link);
    symlinkSync(target, link, "junction");
  };
  // A folder is pinned through the shipped path helper.
  beforeAll(() => configureHostResources({ resourcePath: resolve("resources"), isPackaged: false }));
  beforeEach(() => {
    root = realpathSync.native(mkdtempSync(join(tmpdir(), "ave-path-checks-once-")));
    project = join(root, "project");
    home = join(root, "home");
    for (const folder of [join(project, "sub"), join(root, "elsewhere"), home]) mkdirSync(folder, { recursive: true });
    vi.stubEnv("AVE_HOME", home);
  });
  afterEach(async () => {
    Object.assign(lookups, { made: [], after: undefined, unread: "" });
    vi.unstubAllEnvs();
    await cleanupTmpDir(root);
  });

  const evaluator = () => {
    const plan = __issueHostShellExecutionPlanForTest(buildHostShellExecutionPlan({ platform: "win32", requestedSandbox: true, shellSubstrate: "mxc",
      activeCapability: { kind: "os-sandbox", confidence: "verified", platform: "win32", reason: "fixture", confines: { filesystem: true, process: true, network: true } } }));
    const manager = new PermissionManager(join(root, "permissions.json"));
    return (command: string, recheck?: PermissionCheckResult) => {
      const result = manager.checkDetailed("powershell", "builtin", "shell", null, {
        ruleSubject: { kind: "shell", dialect: "powershell", command, cwd: project },
        hostShellExecutionPlan: plan,
        shellExecution: { runsSandboxed: plan.sandboxed, environmentSnapshot: {} },
      }, { recheck });
      return { result, outcome: result.pipelineRequest && decidePermission(result.pipelineRequest).outcome };
    };
  };

  it("looks no path up twice for all rules and paths of a command", () => {
    const evaluate = evaluator();
    lookups.made = [];
    evaluate("Set-Content -Path sub/a.txt -Value y; Set-Content -Path sub/b.txt -Value y");
    const made = lookups.made.filter((lookup) => lookup.includes(root));
    expect(made).toContain(`realpath ${home}`);
    expect(made.filter((lookup, index) => made.indexOf(lookup) !== index)).toEqual([]);
  });

  it("notices at the check before the run that a folder was swapped while the first check ran", () => {
    const evaluate = evaluator();
    const command = "Set-Content -Path lane/x.txt -Value y";
    const lane = join(project, "lane");
    lead(lane, join(project, "sub"));
    // Swapped right after the first check last read it. The evaluation still runs then.
    let left = 0;
    lookups.after = (path) => { if (path === lane) left++; };
    evaluate(command);
    lookups.after = (path) => { if (path === lane && --left === 0) lead(lane, join(root, "elsewhere")); };
    const first = evaluate(command);
    expect(left).toBe(0);
    expect(first.outcome).toBe("sandbox-auto");
    expect(evaluate(command, first.result).outcome).toBe("ask-forced");
  });

  it("reads again for a check before the run that shares the first check's locality decision", () => {
    const evaluate = evaluator();
    const command = "Set-Content -Path lane/x.txt -Value y";
    const lane = join(project, "lane");
    lead(lane, join(project, "sub"));
    withLocalityDecision(() => {
      const first = evaluate(command);
      expect(first.outcome).toBe("sandbox-auto");
      lead(lane, join(root, "elsewhere"));
      expect(evaluate(command, first.result).outcome).toBe("ask-forced");
    });
  });

  it("compares a working folder's identity with a fresh reading inside shared lookups", () => {
    const lane = join(project, "lane");
    lead(lane, join(project, "sub"));
    withSharedLookups(() => {
      const identity = captureShellWorkingDirectoryIdentity(lane);
      if (identity === undefined) throw new Error("The fixture folder has no identity");
      expect(matchesShellWorkingDirectoryIdentity(lane, identity)).toBe(true);
      lead(lane, join(root, "elsewhere"));
      expect(matchesShellWorkingDirectoryIdentity(lane, identity)).toBe(false);
    });
  });

  it("judges by a place of the Ave home that changed between two evaluations", () => {
    const file = join(root, "elsewhere", "x.txt");
    expect(withSharedLookups(() => isSensitivePath(file))).toBeNull();
    lead(join(home, "secrets"), join(root, "elsewhere"));
    expect(withSharedLookups(() => isSensitivePath(file))).toBe("ave-home:secrets");
  });

  it("finds the project of a rule file once while it loads the rules", async () => {
    const scopes = new ProjectRuleScopes(home);
    lookups.made = [];
    await scopes.ensureLoaded(project);
    const made = lookups.made.filter((lookup) => lookup.endsWith(project));
    expect(made).not.toEqual([]);
    expect(made.filter((lookup, index) => made.indexOf(lookup) !== index)).toEqual([]);
  });

  it("decides nothing by the rules of a project whose folder was swapped while they loaded", async () => {
    const scopes = new ProjectRuleScopes(home);
    const lane = join(project, "lane");
    lead(lane, join(project, "sub"));
    const loading = scopes.ensureLoaded(lane);
    lead(lane, join(root, "elsewhere"));
    await loading;
    expect(() => scopes.stateFor(lane)).toThrow("were not loaded before the decision");
  });

  it("keeps no places when one of them could not be read", () => {
    const file = join(root, "elsewhere", "x.txt");
    const secrets = join(home, "secrets");
    lead(secrets, join(root, "elsewhere"));
    withSharedLookups(() => {
      lookups.unread = secrets;
      expect(isSensitivePath(file)).toBeNull();
      expect(isSensitivePath(file)).toBe("ave-home:secrets");
    });
  });
});
