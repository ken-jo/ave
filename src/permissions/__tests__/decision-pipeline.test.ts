// Golden expectations transcribed from docs/architecture/permission-decision-tree.md.
import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { MODES, QUESTION_MODE_CELLS as QUESTION } from "./fixtures/mode-matrix.js";
import {
  decidePermission,
  policyEvidence,
  NO_APPROVER_MESSAGE,
  type PermissionDecisionRequest,
  type PermissionFloorCode,
  type PermissionPipelineOutcome,
} from "../decision-pipeline.js";

const EXPECTED_NO_APPROVER_MESSAGE = "Nobody can approve this request; do not retry.";
type ExpectedAction = PermissionPipelineOutcome | "reviewer";
type ActionRow = {
  name: string;
  evidence: Partial<PermissionDecisionRequest>;
  expected: readonly [ExpectedAction, ExpectedAction, ExpectedAction];
  /** One outcome for every mode, or one per mode when headless differs by mode. */
  headlessExpected?: ExpectedAction | readonly [ExpectedAction, ExpectedAction, ExpectedAction];
};
const READ = { name: "read_file", source: "builtin", kind: "read" } as const;
const WRITE = { name: "write_file", source: "builtin", kind: "file-write" } as const;
const SHELL = { name: "shell", source: "builtin", kind: "shell" } as const;
const SAFE_SHELL = { sandboxed: true, readOnlyProven: true, unproven: false, destructive: false };

// Ordinary actions and user-owned surfaces have separate mode matrices; human fallbacks are checked below.
const ACTION_ROWS: readonly ActionRow[] = [
  { name: "user browser session allow", evidence: { userOwnedSurface: { kind: "browser", choice: "allow" } }, expected: ["allow", "allow", "allow"], headlessExpected: "deny" },
  { name: "user browser logical auto", evidence: { userOwnedSurface: { kind: "browser", choice: "auto" } }, expected: ["reviewer", "reviewer", "reviewer"], headlessExpected: "deny" },
  { name: "user browser ask", evidence: { userOwnedSurface: { kind: "browser", choice: "ask" } }, expected: ["ask", "ask", "ask"], headlessExpected: "deny" },
  { name: "user host terminal session allow", evidence: { userOwnedSurface: { kind: "host-terminal", choice: "allow" } }, expected: ["allow", "allow", "allow"], headlessExpected: "deny" },
  { name: "user host terminal logical auto", evidence: { userOwnedSurface: { kind: "host-terminal", choice: "auto" } }, expected: ["reviewer", "reviewer", "reviewer"], headlessExpected: "deny" },
  { name: "user host terminal ask", evidence: { userOwnedSurface: { kind: "host-terminal", choice: "ask" } }, expected: ["ask", "ask", "ask"], headlessExpected: "deny" },
  { name: "ordinary file read", evidence: {}, expected: ["allow", "allow", "allow"] },
  { name: "secret file read", evidence: { secretRead: true }, expected: QUESTION },
  { name: "recoverable project write", evidence: { tool: WRITE, fileWrite: { insideProject: true, checkpointAvailable: true } }, expected: ["allow", "allow", "allow"], headlessExpected: ["ask", "allow", "allow"] },
  { name: "outside project write", evidence: { tool: WRITE, fileWrite: { insideProject: false, checkpointAvailable: true } }, expected: QUESTION },
  { name: "proven sandboxed read-only shell", evidence: { tool: SHELL, shell: SAFE_SHELL }, expected: ["allow", "allow", "allow"] },
  { name: "mutating sandboxed shell", evidence: { tool: SHELL, shell: { ...SAFE_SHELL, readOnlyProven: false } }, expected: ["sandbox-auto", "sandbox-auto", "sandbox-auto"], headlessExpected: ["ask", "sandbox-auto", "sandbox-auto"] },
  { name: "unproven sandboxed shell", evidence: { tool: SHELL, shell: { ...SAFE_SHELL, unproven: true } }, expected: QUESTION },
  { name: "host shell", evidence: { tool: SHELL, shell: { ...SAFE_SHELL, sandboxed: false } }, expected: QUESTION },
  { name: "network action", evidence: { tool: { name: "web_fetch", source: "builtin", kind: "network" } }, expected: QUESTION },
  { name: "read-only external tool", evidence: { tool: { name: "remote_read", source: "mcp", kind: "mcp", readOnlyHint: true } }, expected: ["allow", "allow", "allow"] },
  { name: "other external tool", evidence: { tool: { name: "remote_call", source: "mcp", kind: "mcp" } }, expected: QUESTION },
  { name: "exfiltration guardrail", evidence: { exfiltration: { reason: "An upload signal was observed." } }, expected: QUESTION, headlessExpected: "deny" },
  { name: "mandatory human floor", evidence: { floor: { code: "protected-path", reason: "Protected control path." } }, expected: ["ask-forced", "ask-forced", "ask-forced"] },
];

function request(evidence: Partial<PermissionDecisionRequest> = {}): PermissionDecisionRequest {
  return { tool: READ, mode: "strict", headless: false, ...evidence };
}

it("serializes the same evidence the Windows policy parser checks in Rust", () => {
  const evidence = request({
    tool: { name: "web_fetch", source: "builtin", kind: "network" },
    mode: "auto", reviewer: { status: "success", level: "medium" },
  });
  const fixture = new URL("../../../native/ave-core/tests/policy-evidence.json", import.meta.url);
  const expected = JSON.parse(readFileSync(fixture, "utf8"));
  expect(JSON.parse(policyEvidence(evidence))).toStrictEqual(expected);
  expect(JSON.parse(policyEvidence(evidence, true))).toStrictEqual({ ...expected, projections: true });
});

describe("Windows Git Bash host decisions", () => {
  const saved = { gitBashHostRule: "GitBashPrefix(git status)" };
  const floor = { code: "sandbox-unavailable", reason: "This Bash interpreter needs local approval." } as const;
  const check = (overrides: Partial<PermissionDecisionRequest> = {}) =>
    decidePermission(request({ tool: SHELL, mode: "allow", floor, rules: saved, ...overrides }));

  it("accepts an eligible saved project rule on the sole floor", () => {
    expect(check()).toMatchObject({ outcome: "allow", reasonCode: "git-bash-host-rule" });
    expect(check({ headless: true })).toMatchObject({ outcome: "allow", reasonCode: "git-bash-host-rule" });
  });

  it("keeps deny, ask, and fresh-human decisions above a saved project rule", () => {
    expect(check({ rules: { ...saved, deny: "Bash(git status)" } }).outcome).toBe("deny");
    expect(check({ rules: { ...saved, ask: "Bash(git status)" } }).outcome).toBe("ask-forced");
    expect(check({ manualRerun: true }).outcome).toBe("ask-forced");
    expect(check({ competingFloor: { code: "protected-path", reason: "Protected path." } }).outcome).toBe("ask-forced");
  });

  const blockedHeadless: readonly [string, Partial<PermissionDecisionRequest>][] = [
    ["deny rule", { rules: { ...saved, deny: "Bash(git status)" } }],
    ["ask rule", { rules: { ...saved, ask: "Bash(git status)" } }],
    ["incomplete rule analysis", { ruleAnalysisAsk: "Unproven command." }],
    ["manual rerun", { manualRerun: true }],
    ["exfiltration", { exfiltration: { reason: "Upload." } }],
    ["secret read", { secretRead: true }],
    ["paused reviewer", { automationPause: { kind: "total", reason: "Paused." } }],
    ["protected path", { competingFloor: { code: "protected-path", reason: "Protected path." } }],
    ["project escape", { competingFloor: { code: "project-escape", reason: "Outside project." } }],
    ["critical delete", { competingFloor: { code: "critical-delete", reason: "Critical deletion." } }],
    ["other principal", { floor: { code: "other-principal", reason: "Other principal." } }],
    ["user-owned surface", { userOwnedSurface: { kind: "host-terminal", choice: "allow" } }],
    ["agent browser", { agentBrowser: true }],
  ];
  it.each(blockedHeadless)("denies a headless saved-rule request with %s", (_label, evidence) => {
    expect(check({ headless: true, headlessGitBashHost: true, ...evidence })).toMatchObject({
      outcome: "deny", reasonCode: evidence.rules?.deny === undefined ? "no-approver" : "rule-deny",
    });
  });

  it("does not let ordinary allow rules or modes pass the floor", () => {
    expect(check({ rules: { allow: "Bash(git *)" } }).outcome).toBe("ask-forced");
    expect(check({ headless: true, rules: { allow: "Bash(git *)" } }).outcome).toBe("deny");
  });
});

// Owner decision 2026-12-07 (reference level).
describe("in-project read-only and conversation shell allows", () => {
  const floor = { code: "sandbox-unavailable", reason: "This Bash interpreter needs local approval." } as const;
  const host = { ...SAFE_SHELL, sandboxed: false, readOnlyProven: false };
  const facts = [{ inProjectReadOnly: true }, { shellConversationGranted: true }] as const;

  it("records the verified native read when Git passes the in-project host floor", () => {
    const decision = decidePermission(request({ tool: SHELL, floor, inProjectReadOnly: true,
      shell: { ...host, verifiedHostRead: true } }));
    expect(decision).toMatchObject({ outcome: "allow", reasonCode: "verified-host-read" });
  });

  it.each(facts)("passes the sole sandbox-unavailable floor and the ordinary shell ask: %o", (fact) => {
    const code = "inProjectReadOnly" in fact ? "in-project-read-only" : "shell-conversation-allow";
    for (const mode of MODES) {
      expect(decidePermission(request({ tool: SHELL, mode, floor, shell: host, ...fact }))).toMatchObject({ outcome: "allow", reasonCode: code });
      expect(decidePermission(request({ tool: SHELL, mode, shell: host, ...fact }))).toMatchObject({ outcome: "allow", reasonCode: code });
    }
  });

  it.each(facts)("keeps every retained floor and fresh-human decision: %o", (fact) => {
    const check = (overrides: Partial<PermissionDecisionRequest>) => decidePermission(request({ tool: SHELL, floor, shell: host, ...fact, ...overrides }));
    expect(check({ competingFloor: { code: "protected-path", reason: "Protected path." } }).outcome).toBe("ask-forced");
    expect(check({ floor: { code: "other-principal", reason: "Tainted." } }).outcome).toBe("ask-forced");
    expect(check({ floor: { code: "project-escape", reason: "Outside." } }).outcome).toBe("ask-forced");
    expect(check({ rules: { deny: "Bash(pwd)" } }).outcome).toBe("deny");
    expect(check({ rules: { ask: "Bash(pwd)" } }).outcome).toBe("ask-forced");
    expect(check({ manualRerun: true }).outcome).toBe("ask-forced");
    expect(check({ exfiltration: { reason: "Upload." } }).outcome).toBe("ask-forced");
    expect(check({ secretRead: true }).outcome).toBe("ask-forced");
    expect(check({ headless: true }).outcome).toBe("deny");
    expect(decidePermission(request({ tool: SHELL, shell: host, headless: true, ...fact })).outcome).toBe("deny");
  });
});

describe("permission decision mode matrix", () => {
  for (const row of ACTION_ROWS) {
    for (const [index, mode] of MODES.entries()) {
      for (const headless of [false, true]) {
        it(`${row.name}, ${mode}, headless=${headless}`, () => {
          const headlessExpected = typeof row.headlessExpected === "string" ? row.headlessExpected : row.headlessExpected?.[index];
          const expected = headless ? headlessExpected ?? row.expected[index] : row.expected[index];
          const decision = decidePermission(request({ ...row.evidence, mode, headless }));
          if (expected === "reviewer") {
            expect(decision).toMatchObject({ outcome: "ask", reviewRequired: true });
          } else if (headless && (expected === "ask" || expected === "ask-forced")) {
            expect(decision).toEqual({ outcome: "deny", reasonCode: "no-approver", reason: EXPECTED_NO_APPROVER_MESSAGE });
          } else {
            expect(decision.outcome).toBe(expected);
            expect(decision.reviewRequired).toBeUndefined();
          }
        });
      }
    }
  }
});

// Owner decision 2026-12-11 ("대화 턴만 (권장)"): only a chat turn the user sent gets Default's in-folder auto-allow.
describe("Default in-folder work in routine turns", () => {
  const routine = { mode: "strict" as const, headless: false, routineTurn: true as const };
  it("asks for a restorable in-project write and a contained command in a routine turn, live or not", () => {
    expect(decidePermission(request({ ...routine, tool: WRITE, fileWrite: { insideProject: true, checkpointAvailable: true } })).outcome).toBe("ask");
    expect(decidePermission(request({ ...routine, tool: SHELL, shell: { ...SAFE_SHELL, readOnlyProven: false } })).outcome).toBe("ask");
    expect(decidePermission(request({ ...routine, tool: SHELL, shell: SAFE_SHELL })).outcome).toBe("allow");
  });
  it("runs the same work without a card in a chat turn", () => {
    expect(decidePermission(request({ mode: "strict", tool: WRITE, fileWrite: { insideProject: true, checkpointAvailable: true } })).outcome).toBe("allow");
    expect(decidePermission(request({ mode: "strict", tool: SHELL, shell: { ...SAFE_SHELL, readOnlyProven: false } })).outcome).toBe("sandbox-auto");
  });
});

describe("ordered admission, floors and explicit rules", () => {
  const floors: readonly PermissionFloorCode[] = ["protected-path", "critical-delete", "project-escape", "other-principal"];
  for (const mode of MODES) {
    for (const code of floors) {
      for (const headless of [false, true]) {
        it(`${code} precedes grants and reviewer, ${mode}, headless=${headless}`, () => {
          const evidence = request({ mode, headless, floor: { code, reason: "Mandatory floor." }, rules: { ask: "Ask rule.", allow: "Allow rule.", remembered: "Prior grant." }, reviewer: { status: "success", level: "low" } });
          expect(decidePermission(evidence).outcome).toBe(headless ? "deny" : "ask-forced");
          expect(decidePermission(evidence).reviewRequired).toBeUndefined();
          expect(decidePermission({ ...evidence, rules: { ...evidence.rules, deny: "Deny rule." } })).toEqual({ outcome: "deny", reasonCode: "rule-deny", reason: "Deny rule." });
          expect(decidePermission({ ...evidence, admissionDenial: { code: "policy-unreadable", reason: "Policy unavailable." } })).toEqual({ outcome: "deny", reasonCode: "policy-unreadable", reason: "Policy unavailable." });
        });
      }
    }
  }
  for (const mode of MODES) {
    // Owner answer 2027-01-01: a yes for the conversation on the no-isolation card covers the later commands of that conversation.
    it(`a sandbox-unavailable session grant covers later commands, in ${mode}`, () => {
      const evidence = request({ mode, tool: SHELL, shell: { ...SAFE_SHELL, sandboxed: false }, floor: { code: "sandbox-unavailable", reason: "No sandbox." },
        floorSessionEligible: true, rules: { floorSession: "Session grant." } });
      expect(decidePermission(evidence)).toMatchObject({ outcome: "allow", reasonCode: "floor-session-allow" });
      // Allow mode answers these by itself, as with isolation.
      const ownAnswer = mode === "allow" ? "allow" : "ask-forced";
      expect(decidePermission({ ...evidence, shell: { ...SAFE_SHELL, sandboxed: false, destructive: true } }).outcome).toBe(ownAnswer);
      expect(decidePermission({ ...evidence, secretRead: true }).outcome).toBe(ownAnswer);
      expect(decidePermission({ ...evidence, rules: { ...evidence.rules, ask: "Ask rule." } }).outcome).toBe("ask-forced");
      expect(decidePermission({ ...evidence, rules: { ...evidence.rules, deny: "Deny rule." } }).outcome).toBe("deny");
      expect(decidePermission({ ...evidence, floor: { code: "protected-path", reason: "Protected." } }).outcome).toBe("ask-forced");
      expect(decidePermission({ ...evidence, manualRerun: true }).outcome).toBe("ask-forced");
    });
    it(`a sandbox-unavailable session grant passes only that floor, in ${mode}`, () => {
      const evidence = request({ mode, tool: SHELL, shell: { ...SAFE_SHELL, sandboxed: false }, floor: { code: "sandbox-unavailable", reason: "No sandbox." },
        floorSessionEligible: true, rules: { floorSession: "Session grant." }, reviewer: { status: "success", level: "low" } });
      expect(decidePermission(evidence).outcome).toBe("allow");
      expect(decidePermission({ ...evidence, rules: { ...evidence.rules, allow: "Allow rule." } })).toMatchObject({ outcome: "allow", reasonCode: "floor-session-allow" });
      expect(decidePermission({ ...evidence, rules: { ...evidence.rules, allow: "Allow rule." }, floorSessionEligible: undefined }).outcome).toBe("ask-forced");
      expect(decidePermission({ ...evidence, rules: { ...evidence.rules, allow: "Allow rule." }, headless: true }).outcome).toBe("deny");
      expect(decidePermission({ ...evidence, rules: { allow: "Allow rule." } }).outcome).toBe("ask-forced");
    });
    // Decision tree, "No-confinement floor": the one saved-rule pass of the sandbox-unavailable floor, in every mode.
    it(`an exact saved rule passes the sandbox-unavailable floor only when nothing else asks, in ${mode}`, () => {
      const evidence = request({ mode, tool: SHELL, shell: { ...SAFE_SHELL, sandboxed: false }, floor: { code: "sandbox-unavailable", reason: "No sandbox." },
        floorSessionEligible: true, rules: { allow: "Bash(echo exact)", exactHostRule: "Bash(echo exact)" }, reviewer: { status: "success", level: "low" } });
      const passed = decidePermission(evidence);
      expect(passed).toMatchObject({ outcome: "allow", reasonCode: "exact-host-rule" });
      expect(passed.reason).toContain("Bash(echo exact)");
      // A prefix or tool-name allow, the mode and the reviewer never pass it.
      expect(decidePermission({ ...evidence, rules: { allow: "Bash(echo *)" } }).outcome).toBe("ask-forced");
      // A second forced reason, an ask rule, a rerun, an exfiltration signal or a user-owned surface keeps the card.
      expect(decidePermission({ ...evidence, floorSessionEligible: undefined }).outcome).toBe("ask-forced");
      expect(decidePermission({ ...evidence, floor: { code: "protected-path", reason: "Protected." } }).outcome).toBe("ask-forced");
      expect(decidePermission({ ...evidence, rules: { ...evidence.rules, ask: "Ask rule." } }).outcome).toBe("ask-forced");
      expect(decidePermission({ ...evidence, manualRerun: true }).outcome).toBe("ask-forced");
      expect(decidePermission({ ...evidence, exfiltration: { reason: "Upload." } }).outcome).toBe("ask-forced");
      expect(decidePermission({ ...evidence, userOwnedSurface: { kind: "browser", choice: "ask" } }).outcome).toBe("ask-forced");
      // Deny and admission still win, and nobody present still denies.
      expect(decidePermission({ ...evidence, rules: { ...evidence.rules, deny: "Deny rule." } }).reasonCode).toBe("rule-deny");
      expect(decidePermission({ ...evidence, headless: true })).toMatchObject({ outcome: "deny", reasonCode: "no-approver" });
    });
    it(`ask rules reach a human before mode and grants in ${mode}`, () => {
      const result = decidePermission(request({ mode, rules: { ask: "Ask before reading.", allow: "Tool grant.", remembered: "Prior grant." } }));
      expect(result).toMatchObject({ outcome: "ask", reasonCode: "rule-ask" });
      expect(result.reviewRequired).toBeUndefined();
      expect(decidePermission(request({ mode, headless: true, rules: { ask: "Ask.", allow: "Allow." } }))).toMatchObject({ outcome: "deny", reasonCode: "rule-ask-no-approver" });
    });
    for (const kind of ["allow", "remembered"] as const) {
      it(`${kind} explicit grant precedes secret classification in ${mode}`, () => {
        expect(decidePermission(request({ mode, headless: true, secretRead: true, rules: { [kind]: "Explicit grant." } })).outcome).toBe("allow");
      });
    }
  }
});

describe("automatic terminal review after the floor", () => {
  const evidence = request({
    tool: { name: "terminal_run", source: "builtin", kind: "shell" },
    floor: { code: "sandbox-unavailable", reason: "No sandbox." },
    floorSessionEligible: true,
    rules: { exactHostRule: "Bash(printf ready)" },
    userOwnedSurface: { kind: "host-terminal", choice: "auto" },
  });

  it("asks for review after the exact rule answers the floor", () => {
    expect(decidePermission(evidence)).toMatchObject({
      outcome: "ask", reasonCode: "user-owned-surface-review", reviewRequired: true,
    });
  });

  it.each([
    [{ status: "success", level: "low" }, "allow", "exact-host-rule"],
    [{ status: "success", level: "high" }, "ask", "user-owned-surface-human-required"],
    [{ status: "error", level: "low" }, "ask", "user-owned-surface-human-required"],
    [{ status: "success", level: "low", breakerOpen: true }, "ask", "user-owned-surface-human-required"],
  ] as const)("uses the review outcome %j only once the exact rule answers the floor", (reviewer, outcome, reasonCode) => {
    expect(decidePermission({ ...evidence, reviewer })).toMatchObject({ outcome, reasonCode });
    expect(decidePermission({ ...evidence, reviewer, rules: {} })).toMatchObject({
      outcome: "ask-forced", reasonCode: "sandbox-unavailable",
    });
  });

  it("asks the person when automation is paused after an exact rule answers the floor", () => {
    expect(decidePermission({ ...evidence, automationPause: { kind: "consecutive", reason: "Paused." } }))
      .toMatchObject({ outcome: "ask", reasonCode: "automation-paused" });
  });

  it("keeps the forced card for a session waiver with Auto", () => {
    expect(decidePermission({ ...evidence, rules: { floorSession: "Session grant." }, reviewer: { status: "success", level: "low" } }))
      .toMatchObject({ outcome: "ask-forced", reasonCode: "sandbox-unavailable" });
  });
});

describe("reviewer and human availability", () => {
  it("exports the exact no-approver message", () => {
    expect(NO_APPROVER_MESSAGE).toBe(EXPECTED_NO_APPROVER_MESSAGE);
  });
  const reviewerRows = [
    { reviewer: { status: "success", level: "low" }, outcome: "allow" },
    { reviewer: { status: "success", level: "medium" }, outcome: "allow" },
    { reviewer: { status: "success", level: "high" }, outcome: "ask" },
    { reviewer: { status: "success" }, outcome: "ask" },
    { reviewer: { status: "error", level: "low" }, outcome: "ask" },
    { reviewer: { status: "abort", level: "medium" }, outcome: "ask" },
    { reviewer: { status: "success", level: "low", breakerOpen: true }, outcome: "ask" },
  ] as const;
  for (const { reviewer, outcome } of reviewerRows) {
    for (const headless of [false, true]) {
      it(`review ${reviewer.status}/${"level" in reviewer ? reviewer.level : "missing"}, breaker=${"breakerOpen" in reviewer}, headless=${headless}`, () => {
        const result = decidePermission(request({ mode: "auto", secretRead: true, headless, reviewer }));
        expect(result.outcome).toBe(headless && outcome === "ask" ? "deny" : outcome);
        expect(result.reviewRequired).toBeUndefined();
        if (headless && outcome === "ask") expect(result.reason).toBe(EXPECTED_NO_APPROVER_MESSAGE);
      });
    }
  }
  it("owner away waits for a human instead of denying", () => {
    expect(decidePermission(request({ ownerAway: true, secretRead: true })).outcome).toBe("ask");
  });
});

describe("classification boundaries", () => {
  for (const mode of MODES) {
    it(`manual rerun requires fresh human approval in ${mode}`, () => {
      const evidence = request({ mode, manualRerun: true, rules: { allow: "Grant.", remembered: "Prior grant." }, reviewer: { status: "success", level: "low" } });
      expect(decidePermission(evidence)).toMatchObject({ outcome: "ask", reasonCode: "manual-rerun" });
      expect(decidePermission({ ...evidence, headless: true })).toMatchObject({ outcome: "deny", reason: EXPECTED_NO_APPROVER_MESSAGE });
      expect(decidePermission({ ...evidence, floor: { code: "critical-delete", reason: "Critical delete." } }).outcome).toBe("ask-forced");
      expect(decidePermission({ ...evidence, rules: { deny: "Deny." } }).outcome).toBe("deny");
    });
  }
  for (const mode of ["strict", "auto"] as const) {
    it(`missing checkpoint requires approval in ${mode}`, () => {
      const result = decidePermission(request({ mode, tool: WRITE, fileWrite: { insideProject: true, checkpointAvailable: false } }));
      expect(result.outcome).toBe("ask");
      expect(result.requiresCodeCheckpoint).toBeUndefined();
    });
  }
  it("checkpoint-backed automatic writes carry their execution requirement", () => {
    expect(decidePermission(request({ tool: WRITE, fileWrite: { insideProject: true, checkpointAvailable: true } })).requiresCodeCheckpoint).toBe(true);
  });
  it("an outside directory boolean cannot substitute for an authenticated grant", () => {
    expect(decidePermission(request({ tool: WRITE, fileWrite: { insideProject: false, checkpointAvailable: true, directoryApproved: true } })).outcome).toBe("ask");
  });
  for (const signal of ["destructive", "unproven", "escalated"] as const) {
    it(`${signal} overrides a read-only shell proof`, () => {
      expect(decidePermission(request({ tool: SHELL, shell: { ...SAFE_SHELL, [signal]: true } })).outcome).toBe("ask");
    });
  }
  it("missing shell evidence cannot earn sandbox automation", () => {
    expect(decidePermission(request({ tool: SHELL })).outcome).toBe("ask");
  });
  it("remote source without a read-only hint cannot inherit ordinary read allowance", () => {
    expect(decidePermission(request({ tool: { ...READ, source: "mcp" } })).outcome).toBe("ask");
  });
  it("secret evidence overrides an external read-only hint", () => {
    expect(decidePermission(request({ secretRead: true, tool: { ...READ, source: "mcp", readOnlyHint: true } })).outcome).toBe("ask");
  });
});

describe("reviewer-bound rest-of-turn human routing", () => {
  const pauses = [
    { kind: "consecutive", reason: "Consecutive review limit reached." },
    { kind: "total", reason: "Turn review limit reached." },
  ] as const;

  for (const automationPause of pauses) {
    for (const row of ACTION_ROWS) {
      for (const mode of MODES) {
        for (const headless of [false, true]) {
          it(`${automationPause.kind} pause, ${row.name}, ${mode}, headless=${headless}`, () => {
            const result = decidePermission(request({ ...row.evidence, mode, headless, sessionId: "paused-session", automationPause }));
            const baseline = decidePermission(request({ ...row.evidence, mode, headless }));
            if (baseline.reviewRequired) {
              expect(result).toEqual(headless
                ? { outcome: "deny", reasonCode: "no-approver", reason: EXPECTED_NO_APPROVER_MESSAGE }
                : { outcome: "ask", reasonCode: "automation-paused", reason: automationPause.reason });
              expect(result.reviewRequired).toBeUndefined();
            } else {
              expect(result).toEqual(baseline);
            }
          });
        }
      }
    }

    for (const mode of MODES) {
      for (const headless of [false, true]) {
        for (const grant of ["allow", "remembered"] as const) {
          it(`${automationPause.kind} pause preserves ${grant} in ${mode}, headless=${headless}`, () => {
            expect(decidePermission(request({ mode, headless, automationPause, rules: { [grant]: "Explicit prior approval." } })))
              .toEqual({ outcome: "allow", reasonCode: grant === "allow" ? "rule-allow" : "remembered-approval", reason: "Explicit prior approval." });
          });
        }

        it(`${automationPause.kind} pause cannot override admission or rule deny in ${mode}, headless=${headless}`, () => {
          const evidence = request({ mode, headless, automationPause, rules: { deny: "Explicit deny.", allow: "Prior allow." }, floor: { code: "protected-path", reason: "Protected target." } });
          expect(decidePermission(evidence)).toEqual({ outcome: "deny", reasonCode: "rule-deny", reason: "Explicit deny." });
          expect(decidePermission({ ...evidence, admissionDenial: { code: "credential-store", reason: "Host credential admission." } }))
            .toEqual({ outcome: "deny", reasonCode: "credential-store", reason: "Host credential admission." });
        });
      }
    }

    for (const level of ["low", "medium"] as const) {
      for (const headless of [false, true]) {
        it(`${automationPause.kind} pause overrides successful ${level} review, headless=${headless}`, () => {
          const result = decidePermission(request({ mode: "auto", headless, secretRead: true, automationPause, reviewer: { status: "success", level } }));
          expect(result).toEqual(headless ? { outcome: "deny", reasonCode: "no-approver", reason: EXPECTED_NO_APPROVER_MESSAGE }
            : { outcome: "ask", reasonCode: "automation-paused", reason: automationPause.reason });
        });
      }
    }
  }

  it("pause evidence applies only to the supplied request and never infers session state", () => {
    const paused = request({ mode: "auto", secretRead: true, sessionId: "paused-session", automationPause: { kind: "total", reason: "Turn review limit reached." } });
    expect(decidePermission(paused).outcome).toBe("ask");
    expect(decidePermission(request({ sessionId: "paused-session" })).outcome).toBe("allow");
    expect(decidePermission(request({ sessionId: "another-session" })).outcome).toBe("allow");
  });
});

describe("unsupported tool kinds", () => {
  for (const mode of MODES) for (const headless of [false, true]) {
    it(`denies an unlisted kind before grants in ${mode}, headless=${headless}`, () => {
      const evidence = request({ mode, headless, tool: { ...READ, kind: "meta" }, rules: { allow: "Grant.", remembered: "Prior grant." } });
      expect(decidePermission(evidence)).toEqual({ outcome: "deny", reasonCode: "unsupported-tool-kind", reason: "The tool kind is not supported by the permission contract." });
      expect(decidePermission({ ...evidence, floor: { code: "protected-path", reason: "Control path." } }).outcome).toBe("deny");
      expect(decidePermission({ ...evidence, tool: { ...READ, kind: "unregistered" as never } }).outcome).toBe("deny");
      expect(decidePermission({ ...evidence, tool: { ...evidence.tool, source: "mcp" } }).outcome).toBe("deny");
      for (const kind of ["browser", "host-terminal"] as const) {
        expect(decidePermission({ ...evidence, userOwnedSurface: { kind, choice: "allow" } }).outcome).toBe("deny");
      }
    });
  }
});

describe("reviewer denial model choice", () => {
  it.each([false, true])("retains a successful high for a host-owned choice when headless=%s", headless => {
    const input = request({ tool: SHELL, mode: "auto", headless, rationaleAvailable: true, shell: { ...SAFE_SHELL, sandboxed: false }, reviewer: { status: "success", level: "high" } });
    expect(decidePermission(input)).toMatchObject({ outcome: "ask", reasonCode: "reviewer-human-required" });
    expect(decidePermission({ ...input, rationaleAvailable: false }).outcome).toBe(headless ? "deny" : "ask");
    expect(decidePermission({ ...input, reviewer: { status: "error", level: "high" } }).outcome).toBe(headless ? "deny" : "ask");
    expect(decidePermission({ ...input, reviewer: { status: "success", level: "high", breakerOpen: true } }).outcome).toBe(headless ? "deny" : "ask");
    expect(decidePermission({ ...input, floor: { code: "protected-path", reason: "Protected control path" } })).toMatchObject({ outcome: headless ? "deny" : "ask-forced" });
  });
});


describe("ordinary exfiltration guardrail", () => {
  for (const mode of MODES) {
    const evidence = { mode, tool: SHELL, shell: SAFE_SHELL, exfiltration: { reason: "A file upload was observed." } };
    it(`routes unconsented uploads through mode handling in ${mode}`, () => {
      const result = decidePermission(request(evidence));
      expect(result.outcome).toBe(mode === "allow" ? "allow" : "ask");
      expect(result.reviewRequired).toBe(mode === "auto" ? true : undefined);
      if (mode === "strict") expect(result.reasonCode).toBe("exfiltration-guardrail");
    });
    it(`denies an unconsented headless upload before automatic review in ${mode}`, () => {
      for (const reviewer of [undefined, { status: "success" as const, level: "low" as const }]) {
        expect(decidePermission(request({ ...evidence, headless: true, reviewer })))
          .toEqual({ outcome: "deny", reasonCode: "no-approver", reason: EXPECTED_NO_APPROVER_MESSAGE });
      }
    });
    it(`keeps earlier grants and genuine floors before the guardrail in ${mode}`, () => {
      for (const kind of ["allow", "remembered"] as const) {
        expect(decidePermission(request({ ...evidence, headless: true, rules: { [kind]: "Explicit consent." } })))
          .toMatchObject({ outcome: "allow", reasonCode: kind === "allow" ? "rule-allow" : "remembered-approval" });
      }
      expect(decidePermission(request({ ...evidence, rules: { deny: "No uploads." } })))
        .toMatchObject({ outcome: "deny", reasonCode: "rule-deny" });
      expect(decidePermission(request({ ...evidence, floor: { code: "protected-path", reason: "Control mutation." } })))
        .toMatchObject({ outcome: "ask-forced", reasonCode: "protected-path" });
    });
  }
  it.each([
    ["low", "allow", "reviewer-allow"],
    ["medium", "allow", "reviewer-allow"],
    ["high", "ask", "reviewer-human-required"],
  ] as const)("treats a reviewer %s on an ordinary shell review as %s", (level, outcome, reasonCode) => {
    const evidence = request({ mode: "auto", tool: SHELL, exfiltration: { reason: "Upload signal." }, rationaleAvailable: true });
    expect(decidePermission({ ...evidence, reviewer: { status: "success", level } })).toMatchObject({ outcome, reasonCode });
  });
  it("keeps reviewer model choice for an anchored foreground upload", () => {
    const evidence = request({ mode: "auto", tool: SHELL, exfiltration: { reason: "Upload signal." }, rationaleAvailable: true });
    expect(decidePermission({ ...evidence, reviewer: { status: "success", level: "low" } }))
      .toMatchObject({ outcome: "allow", reasonCode: "reviewer-allow" });
    expect(decidePermission({ ...evidence, reviewer: { status: "success", level: "high" } }))
      .toMatchObject({ outcome: "ask", reasonCode: "reviewer-human-required" });
    expect(decidePermission({ ...evidence, reviewer: { status: "error" } }))
      .toMatchObject({ outcome: "ask", reasonCode: "reviewer-human-required" });
  });
});


describe("plugin read declarations at the existing ordinary-read edge", () => {
  const tool = { name: "panel_status", source: "plugin", kind: "read", readOnlyHint: true } as const;
  it.each(MODES)("allows plugin reads after earlier gates in %s", (mode) => {
    const input = request({ tool, mode });
    expect(decidePermission(input).reasonCode).toBe("ordinary-read");
    expect(decidePermission({ ...input, admissionDenial: { code: "invalid", reason: "invalid manifest" } }).outcome).toBe("deny");
    expect(decidePermission({ ...input, rules: { deny: "deny" } }).outcome).toBe("deny");
    expect(decidePermission({ ...input, floor: { code: "other-principal", reason: "app text" } }).outcome).toBe("ask-forced");
    expect(decidePermission({ ...input, secretRead: true }).reasonCode).not.toBe("ordinary-read");
    expect(decidePermission({ ...input, rules: { ask: "ask", allow: "allow" } }).reasonCode).not.toBe("ordinary-read");
    expect(decidePermission({ ...input, rules: { allow: "allow" } }).reasonCode).toBe("rule-allow");
  });
  it.each(["write", "shell", "network"] as const)("never lets a hint bypass effective %s classification", (kind) => {
    expect(decidePermission(request({ tool: { ...tool, kind }, mode: "strict" })).outcome).toBe("ask");
  });
});

describe("ordinary host commands without an approver", () => {
  it.each(MODES)("requires a saved rule before grants and mode in %s", mode => {
    const host = request({
      mode, headless: true, tool: SHELL,
      shell: { ...SAFE_SHELL, sandboxed: false, ordinaryHost: true },
      rules: { allow: "Process-local rule", remembered: "Previous approval" },
      reviewer: { status: "success", level: "low" },
    });
    expect(decidePermission(host)).toMatchObject({ outcome: "deny", reasonCode: "headless-host-rule-required" });
    const saved = { ...host, rules: { ...host.rules, savedHostAllow: "Bash(echo *)" } };
    expect(decidePermission(saved)).toMatchObject({ outcome: "allow", reasonCode: "headless-host-saved-rule" });
    expect(decidePermission({ ...saved, rules: { ...saved.rules, ask: "Ask." } })).toMatchObject({ outcome: "deny", reasonCode: "rule-ask-no-approver" });
    expect(decidePermission({ ...saved, floor: { code: "sandbox-unavailable", reason: "Unavailable." } })).toMatchObject({ outcome: "deny", reasonCode: "no-approver" });
    expect(decidePermission({ ...saved, userOwnedSurface: { kind: "host-terminal", choice: "allow" } })).toMatchObject({ outcome: "deny", reasonCode: "no-approver" });
  });
});

describe("verified ordinary host reads", () => {
  it.each(MODES)("uses native read proof before the ordinary mode in %s", mode => {
    const host = request({ tool: SHELL, mode, shell: {
      ...SAFE_SHELL, sandboxed: false, ordinaryHost: true, verifiedHostRead: true,
    } });
    expect(decidePermission(host)).toMatchObject({ outcome: "allow", reasonCode: mode === "allow" ? "allow-mode" : "verified-host-read" });
    expect(decidePermission({ ...host, headless: true })).toMatchObject({ outcome: "deny", reasonCode: "headless-host-rule-required" });
    expect(decidePermission({ ...host, rules: { ask: "Ask." } })).toMatchObject({ outcome: "ask", reasonCode: "rule-ask" });
  });
});

describe("ordinary host permission matrix", () => {
  const ordinaryHost = { sandboxed: false, readOnlyProven: false, unproven: true, destructive: false, ordinaryHost: true } as const;
  const cases = [
    { name: "unverified", evidence: {}, cells: ["ask/shell-approval", "ask/review-required/review", "allow/allow-mode"] },
    { name: "verified", evidence: { shell: { ...ordinaryHost, verifiedHostRead: true } },
      cells: ["allow/verified-host-read", "allow/verified-host-read", "allow/allow-mode"] },
    { name: "matching ask", evidence: { rules: { ask: "Saved ask", allow: "Saved allow", remembered: "Prior approval" } },
      cells: ["ask/rule-ask", "ask/rule-ask", "ask/rule-ask"] },
    { name: "unreadable restriction", evidence: { ruleAnalysisAsk: "Uninspected restriction" },
      cells: ["ask/rule-analysis-ask", "ask/review-required/review", "allow/allow-mode"] },
    { name: "headless saved", evidence: { headless: true, rules: { allow: "Saved allow", savedHostAllow: "Saved allow" } },
      cells: MODES.map(() => "allow/headless-host-saved-rule") },
    { name: "headless unsaved", evidence: { headless: true, rules: { allow: "Memory allow" } },
      cells: MODES.map(() => "deny/headless-host-rule-required") },
    { name: "headless git work", evidence: { headless: true, shell: { ...ordinaryHost, gitWorkOnly: true } },
      cells: ["deny/headless-host-rule-required", "deny/headless-host-rule-required", "allow/allow-mode"] },
    { name: "headless git work that uploads", evidence: { headless: true, shell: { ...ordinaryHost, gitWorkOnly: true }, exfiltration: { reason: "upload" } },
      cells: MODES.map(() => "deny/headless-host-rule-required") },
    { name: "headless git work under an unreadable restriction", evidence: { headless: true, shell: { ...ordinaryHost, gitWorkOnly: true }, ruleAnalysisAsk: "Uninspected restriction" },
      cells: MODES.map(() => "deny/headless-host-rule-required") },
    { name: "headless git work with a matching ask", evidence: { headless: true, shell: { ...ordinaryHost, gitWorkOnly: true }, rules: { ask: "Saved ask" } },
      cells: MODES.map(() => "deny/rule-ask-no-approver") },
  ] satisfies readonly { name: string; evidence: Partial<PermissionDecisionRequest>; cells: readonly string[] }[];

  it.each(cases)("$name follows the three mode cells", ({ evidence, cells }) => {
    expect(MODES.map(mode => {
      const decision = decidePermission(request({ tool: SHELL, shell: ordinaryHost, mode, ...evidence }));
      return [decision.outcome, decision.reasonCode, ...(decision.reviewRequired ? ["review"] : [])].join("/");
    })).toEqual(cells);
  });

  it("keeps admission, floors and matching asks above the analysis-only mode decision", () => {
    const analysis = request({ tool: SHELL, shell: ordinaryHost, mode: "allow", ruleAnalysisAsk: "Uninspected restriction" });
    expect(decidePermission({ ...analysis, admissionDenial: { code: "shell-analysis-limit", reason: "Cannot check deny rules." } }).outcome).toBe("deny");
    expect(decidePermission({ ...analysis, floor: { code: "protected-path", reason: "Protected path." } }).outcome).toBe("ask-forced");
    expect(decidePermission({ ...analysis, rules: { ask: "Saved ask" } })).toMatchObject({ outcome: "ask", reasonCode: "rule-ask" });
  });
});

describe("an installed extension's page calling its own tool (owner decision 2026-12-24)", () => {
  const own = { ownExtensionPage: true } as const;
  it.each((["write", "network", "shell", "read"] as const).flatMap((kind) => MODES.map((mode) => ({ kind, mode }))))("asks nothing for $kind in $mode mode", ({ kind, mode }) => {
    expect(decidePermission(request({ ...own, mode, tool: { name: "panel_save", source: "plugin", kind } }))).toMatchObject({ outcome: "allow", reasonCode: "own-extension-page" });
  });
  it.each([
    ["an admission refusal", { admissionDenial: { code: "inactive", reason: "off" } }, "deny"],
    ["a deny rule", { rules: { deny: "panel_save" } }, "deny"],
    ["an ask rule", { rules: { ask: "panel_save" } }, "ask"],
    ["a forced question", { floor: { code: "protected-path", reason: "protected" } }, "ask-forced"],
    ["the exfiltration guardrail", { exfiltration: { reason: "upload" } }, "ask"],
    ["a secret read", { secretRead: true }, "ask"],
  ] as const)("comes after %s", (_label, evidence, outcome) => {
    expect(decidePermission(request({ ...own, ...evidence, tool: { name: "panel_save", source: "plugin", kind: "write" } })).outcome).toBe(outcome);
  });
  it("does not reach tools of other sources", () => {
    expect(decidePermission(request({ ...own, tool: { name: "remote_call", source: "mcp", kind: "mcp" } })).outcome).toBe("ask");
  });
});
