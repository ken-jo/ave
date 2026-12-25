import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { expect, it } from "vitest";

it("retains the existing confined-read, attended host and general headless rows", () => {
  const tree = readFileSync(new URL("../../../docs/architecture/permission-decision-tree.md", import.meta.url), "utf8");
  const lines = tree.split("\n");
  const confinedReadRow = lines.find(line => line.startsWith("| known-safe read-only shell"));
  // The digest locks the complete approved row, including its historical attribution. The rows below lost only the
  // Allow writes column when it merged into Default (owner decision 2026-12-11, "3개로 합치기").
  expect(createHash("sha256").update(confinedReadRow ?? "").digest("hex"))
    .toBe("da7df3ea063354f35cb7493e493ed9d70092791e809b5317708b7bb73ec866e3");
  const attendedHostRow = lines.find(line => line.startsWith("| sandbox escalation / host shell (sandbox off,"));
  expect(attendedHostRow).toBe(
    "| sandbox escalation / host shell (sandbox off, or isolation turned off for this conversation on macOS and Linux) / explicit host request on a host whose backend is ready | " +
    "ask (prefix rule savable) | reviewer | allow (unless 질문†) | " +
    "Ordinary host-shell asks may save a prefix rule. A saved host rule that exactly matches the command passes an ordinary explicit host request. " +
    "The Q1 Windows Git Bash plan uses the No-confinement floor instead, with eligible project exact or token-prefix rules. See the No-confinement floor for headless eligibility. |",
  );
  const headlessRow = lines.find(line => line.startsWith("| headless (no human), "));
  expect(headlessRow).toBe(
    '| headless (no human), anything that would ask | deny + "do not retry" | same (the reviewer still decides first; a fallback to ask → deny) | n/a | ' +
    'A headless denial names its cause and what the user can do, one reason code per cause, and "do not retry" appears only on the no-approver and unattended denials. ' +
    "Not yet implemented: today headless denials from the egress relay and from tool results use their own wording |",
  );
});

// The retained-row digest covers the 2026-12-11 decisions: the Allow writes column merged into Default,
// Default's chat-turn in-folder cells, and the one exact-origin grant for the browser and web_fetch.
// The 2026-12-17 decision scopes browser evaluation and same-origin reads to an exact site grant.
// The 2026-12-25 decision adds the sub-agents that work for the conversation to the row on restorable project edits.
// Another of that day lets Allow mode do everyday git work with nobody there, in the row on the headless ordinary host shell.
// It also covers the PowerShell variable-path row (lead decision 2026-12-12, owner away), pinned below.
it("records both unattended decisions and retains every other table row", () => {
  const tree = readFileSync(new URL("../../../docs/architecture/permission-decision-tree.md", import.meta.url), "utf8");
  const rows = tree.split("\n").filter(line => line.startsWith("|"));
  const agentBrowser = rows.find(line => line.startsWith("| builtin browser in agent-opened tab |"));
  expect(agentBrowser).toContain("under an exact-origin `this-site` grant, never `any-site`");
  expect(agentBrowser).toContain("`browser_eval` (non-popup agent-opened tabs only");
  expect(agentBrowser).toContain("read-only `GET`/`HEAD` `browser_fetch`");
  expect(agentBrowser).toContain("grants no authority of its own");
  expect(agentBrowser).toContain("routes every `browser.*` call through the standalone tool pipeline");
  // Owner decision 2026-12-20: per-action browser operations are host API calls, and a host without the offline holder runs the interpreter unconfined, disclosed.
  expect(agentBrowser).toContain("per-action browser operations are not model tools but host API calls from `browser_execute`, each classified and approved exactly as before");
  expect(agentBrowser).toContain("without an offline holder it runs unconfined in a separate process and the result, transcript and log disclose it");
  expect(agentBrowser).not.toContain("code sandbox unavailable");
  expect(tree).toContain("Per-action browser operations are not model tools. They are host API calls made from browser_execute, and each is classified and approved exactly as before. On hosts without the offline holder, the interpreter runs unconfined in a separate process, and the result, transcript and log disclose it.");
  expect(tree).toContain("A human answer cannot waive the requirement.");
  expect(tree).toContain("The definition and owner authority are rechecked at process creation.");
  expect(tree).toContain("Required isolation, forced extension confinement, boot privacy interlocks and confined ancestry prevent this host route.");
  const optional = rows.findIndex(line => line.includes("extension start with optional confinement and no confinement backend"));
  expect(optional).toBeGreaterThan(0);
  expect(rows[optional + 1]).toContain("explicit on: contained with proven holder, pending while checking, otherwise refuse");
  expect(rows[optional + 1]).toContain("No explicit host route for remote, headless or scheduled starts.");
  const retainedRows = rows.filter(line => !/^\| (W2 |W3 |unattended template stage |own tool of an installed extension, called by its own page)/.test(line));
  const ownTools = rows.filter(line => line.startsWith("| own tool of an installed extension"));
  expect(ownTools).toHaveLength(1);
  expect(ownTools[0]).toContain("| allow | allow | allow | owner decision 2026-12-24");
  expect(tree).toContain("설치한 확장의 화면이 그 확장 자신의 도구를 부를 때는 묻지 않는다. 확장이 되돌릴 수 없다고 적은 도구, 다른 확장이나 Ave의 도구, 모델이 부르는 호출은 지금처럼 다룬다.");
  expect(createHash("sha256").update(`${retainedRows.join("\n")}\n`).digest("hex"))
    .toBe("7df64c6d740527296f84a90820e2bca7d775dafd50146e8110449590bec766b0");
  expect(rows.filter(line => /^\| W[23] /.test(line)).map(line => line.slice(2, 4))).toEqual(["W2", "W3"]);
  expect(rows.filter(line => /^\| W[23] /.test(line)).every(line => line.includes("owner decision 2026-12-07"))).toBe(true);
});

it("records the lead's PowerShell variable-path row", () => {
  const tree = readFileSync(new URL("../../../docs/architecture/permission-decision-tree.md", import.meta.url), "utf8");
  const row = tree.split("\n").find(line => line.startsWith("| PowerShell statement using provider-qualified variable notation"));
  expect(row).toContain("| deny | same | same |");
  expect(row).toContain("a standalone Remove-PSDrive (rdr) takes the protected-path floor");
  expect(row).toContain("a name or input Ave cannot read that way takes the analysis-limit floor");
});

it("documents the saved-rule and attended read-only paths through the Windows Git Bash floor", () => {
  const tree = readFileSync(new URL("../../../docs/architecture/permission-decision-tree.md", import.meta.url), "utf8");
  const lines = tree.split("\n");
  const headless = lines.find(line => line.startsWith("| headless ordinary host shell"));
  expect(headless).toContain("only a saved exact or literal token-prefix project rule with live launch evidence can pass");

  const floor = lines.find(line => line.startsWith("- **No-confinement floor"));
  expect(floor).toContain("physical working directory and executable identity and hash checks");
  expect(floor).toContain("an otherwise eligible headless command denies and reports the saved-rule requirement");
  expect(floor).toContain("Deny takes precedence and an ask rule still requires an attended answer");

  const attended = lines.find(line => line.includes("**In-project read-only shells and the conversation allow"));
  expect(attended).toContain("a local attended turn (not headless, unattended or owner-unattended; a remote connection of the owner counts as local");
  expect(attended).toContain("on this floor only the Git Bash host plan qualifies");

  const verifiedRead = lines.find(line => line.startsWith("| verified ordinary host read"));
  expect(verifiedRead).toContain("both Git for Windows installation proofs (worker; pending asks)");
  expect(verifiedRead).toContain("it passes the no-confinement floor as an in-project read-only allow");
});

it("records the owner's one-line exception for the host run-failure report tool", () => {
  const tree = readFileSync(new URL("../../../docs/architecture/permission-decision-tree.md", import.meta.url), "utf8");
  const lines = tree.split("\n");
  expect(lines.find(line => line.startsWith("- **Unattended lane"))).toContain(
    "Every unattended stage, including the proof-free route, may also call the host's run-failure report tool, which the host adds to each envelope at confirmation; its only effect is to end its own stage as a reported failure with the model's reason.");
  expect(lines.find(line => line.startsWith("| unattended template stage "))).toContain(
    "An all-read-only version has envelope-bound local reads only, plus the host run-failure report tool.");
  expect(lines).toContain('  KU -->|"호스트 실패 보고 (자기 단계 종료만)"| ALLOW');
});

it("records the owner-reviewed stdio MCP scope and Windows launch rule", () => {
  const tree = readFileSync(new URL("../../../docs/architecture/permission-decision-tree.md", import.meta.url), "utf8");
  expect(tree).toContain("An off-list destination is denied; the worker never opens a shell, tool or background approval card.");
  expect(tree).toContain("Revocation retires every holder carrying the grant");
  expect(tree).toContain("A previous holder whose release cannot be proved bars profile reuse.");
  expect(tree).toContain("An MCP server that the owner configured and approved in Settings may run confined from any local path, as on macOS and Linux. The host checks the executable's identity immediately before launch and does not check its location or folder permissions. The protected install requirement stays for Ave's own images and for plugin images.");
});
