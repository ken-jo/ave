import { mkdirSync, realpathSync } from "node:fs";
import { join } from "node:path";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { withSourceHostResources } from "../../__tests__/support/source-host-resources.js";
import * as locality from "../../shared/local-path-io.js";
import { PermissionManager, type PermissionRule } from "../permission-manager.js";
import { createAdmissionDeniedPathMatcher, foldCanonicalPathSeparators, isAdmissionDeniedPath, isSensitivePath } from "../sensitive-paths.js";
import { __resetSessionStoreForTest, listSessionApprovals, lookupUserDecision, recordApproval } from "../user-approval-store.js";
import { PermissionTestResources } from "./test-resources.js";

withSourceHostResources();
const resources = new PermissionTestResources();
let root: string;
let home: string;

beforeEach(() => {
  root = realpathSync(resources.makeTmpDir("admission-"));
  home = join(root, "profile");
  mkdirSync(home);
  vi.stubEnv("AVE_HOME", home);
});

afterEach(async () => {
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
  __resetSessionStoreForTest();
  await resources.cleanup();
});

it("uses one matcher owner per effect and audience until the synchronous decision returns", () => {
  const states = vi.spyOn(locality, "matcherMemo");
  const check = () => locality.withLocalityDecision(() => {
    for (const file of ["a", "b", "c"]) {
      const path = join(root, file);
      for (const effect of ["read", "write"] as const) {
        isAdmissionDeniedPath(path, effect);
        isSensitivePath(path, effect, "agent");
        isSensitivePath(path, effect, "person");
      }
    }
  });
  check();
  expect(new Set(states.mock.calls.map(([owner]) => owner)).size).toBe(6);
  check();
  expect(new Set(states.mock.calls.map(([owner]) => owner)).size).toBe(12);
});

it("keeps distinct canonicalizers isolated and resolves each one's roots once", () => {
  const keys = join(home, "keys");
  const vault = join(root, "vault");
  const relocate = vi.fn((path: string) => foldCanonicalPathSeparators(path === keys ? vault : path));
  locality.withLocalityDecision(() => {
    for (const name of ["one", "two"]) {
      const path = join(vault, name);
      expect(isAdmissionDeniedPath(path, "read", relocate)).toBe("ave-home:keys");
      expect(isAdmissionDeniedPath(path, "read")).toBeNull();
    }
  });
  expect(relocate.mock.calls.filter(([path]) => path === keys)).toHaveLength(1);
});

it.skipIf(process.platform === "win32")("refreshes a relocated home even when an explicit decision handle is reused after an await", async () => {
  const decision = locality.openLocalityDecision();
  const path = join(home, "keys", "item");
  const check = () => locality.withLocalityDecision(() => isAdmissionDeniedPath(path), decision);
  expect(check()).toBe("ave-home:keys");
  await Promise.resolve();
  vi.stubEnv("AVE_HOME", join(root, "next"));
  expect(check()).toBeNull();
});

it("applies a changed rule on the next decision for the same target", () => {
  const manager = new PermissionManager(join(home, "permissions.json"));
  const path = join(root, "ordinary");
  const check = () => locality.withLocalityDecision(() => {
    expect(isAdmissionDeniedPath(path, "read")).toBeNull();
    return manager.checkDetailed("read_file", "builtin", "read", null, {
      paths: [{ lexical: path, canonical: path, effect: "read" }],
    });
  });
  manager.setRules([{ pattern: "read_file", action: "allow" }]);
  expect(check()).toMatchObject({ decision: "allow", reasonCode: "rule-allow" });
  manager.setRules([{ pattern: "read_file", action: "deny" }]);
  expect(check()).toMatchObject({ decision: "deny", reasonCode: "rule-deny" });
});

it("matches fresh admission results and ordered permission verdicts as rules change", async () => {
  const sessionId = "admission";
  const rules: PermissionRule[] = [];
  for (let index = 0; index < 200; index++) {
    rules.push({ pattern: `tool_${index}`, action: "allow" });
    await recordApproval("read_file", JSON.stringify({ index }), "builtin", {
      scope: "session", sessionId, verdictAtApproval: "low", nlJustification: null,
    });
  }
  expect(listSessionApprovals()).toHaveLength(200);

  const replay = async (match: typeof isAdmissionDeniedPath) => {
    const manager = new PermissionManager(join(home, "permissions.json"));
    const admissions: (string | null)[] = [];
    const verdicts = [];
    for (let index = 0; index < 51; index++) {
      const action = index % 3 === 0 ? "allow" : index % 3 === 1 ? "ask" : "deny";
      manager.setRules([...rules.slice(1), { pattern: "read_file", action }]);
      const paths = Array.from({ length: 18 }, (_, offset) => {
        const name = `file-${index}-${offset}`;
        if (offset === 7 && index % 4 === 0) return join(home, "keys", name);
        if (offset === 15 && index % 5 === 0) return join(root, ".config", name, "Cookies");
        return join(root, name);
      });
      const results = locality.withLocalityDecision(() => paths.map((path, i) => match(path, i % 2 ? "read" : "write")));
      admissions.push(...results);
      const reason = results.find(pattern => pattern !== null);
      const verdict = manager.checkDetailed("read_file", "builtin", "read", null, {
        sessionId, admissionDenial: reason ? { code: "credential-store", reason } : undefined,
      });
      const approval = await lookupUserDecision("read_file", JSON.stringify({ index }), "builtin", undefined, undefined, undefined, sessionId);
      expect(approval?.decision).toBe("allow");
      verdicts.push(manager.resolveRememberedPermission(verdict, "Session approval"));
    }
    return { admissions, verdicts };
  };
  const expected = await replay((path, effect) => createAdmissionDeniedPathMatcher(effect)(path));
  const actual = await replay(isAdmissionDeniedPath);
  expect(actual.admissions).toHaveLength(918);
  expect(actual.verdicts).toHaveLength(51);
  expect(new Set(actual.verdicts.map(v => v.reasonCode))).toEqual(new Set(["credential-store", "rule-allow", "rule-deny", "rule-ask"]));
  expect(actual).toStrictEqual(expected);
});
