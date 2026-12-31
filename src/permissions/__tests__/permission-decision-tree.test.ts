import { readFileSync } from "node:fs";
import { expect, it } from "vitest";

const tree = readFileSync(new URL("../../../docs/architecture/permission-decision-tree.md", import.meta.url), "utf8");
const lines = tree.split("\n");

// Who asks when: action, then the answer in Default, auto and Allow. A changed cell needs an owner decision.
const ANSWERS = [
  ["file read (non-secret)", "allow", "allow", "allow"],
  ["secret-file read", "ask", "reviewer", "allow"],
  ["in-project write/edit/delete (checkpoint available)", "allow in a chat turn and in a sub-agent that works for the conversation; a routine turn asks", "reviewer for attended requests with user intent, otherwise allow", "allow"],
  ["outside-project write", "ask (one card with folder grant)", "reviewer", "allow"],
  ["known-safe read-only shell (ls, cat, git status/diff/log, rg…, as the read-only classifier defines it)", "allow", "allow", "allow"],
  ["other sandboxed shell with no outstanding unproven or destructive signal", "contained in a chat turn; a routine turn asks", "contained", "contained"],
  ["sandboxed shell with an outstanding unproven or destructive signal", "ask", "reviewer", "allow (unless 질문†)"],
  ["PowerShell analysis cannot check a saved PowerShell deny rule", "deny", "same", "same"],
  ["shell command that reaches the analysis-limit floor", "ask-human", "same", "same"],
  ["PowerShell statement using provider-qualified variable notation", "deny", "same", "same"],
  ["verified ordinary host read", "allow without a card", "allow before review", "already allowed"],
  ["literal `pwd` or `echo` in the project root, or PowerShell `pwd`/`Get-Location`/`echo`/`Write-Output` on a pinned startup", "allow without a card", "same", "already allowed"],
  ["shell command allowed for this conversation (same text, dialect, physical cwd and route, on broker routes also the workload instance and guest cwd)", "allow without a card", "same", "same"],
  ["host shell (sandbox off, or isolation turned off for this conversation on macOS and Linux) / explicit host request on a host whose backend is ready", "ask (prefix rule savable)", "reviewer", "allow (unless 질문†)"],
  ["builtin browser in agent-opened tab", "tool use allow; new origin asks (this site / any site)", "same", "same"],
  ["network / web fetch", "ask", "reviewer", "allow"],
  ["MCP readOnlyHint (server or plugin)", "allow", "allow", "allow"],
  ["own tool of an installed extension, called by its own page, not declared irreversible", "allow", "allow", "allow"],
  ["MCP other", "ask (remember per tool)", "reviewer", "allow"],
  ["질문† targets: protected path, critical delete, project escape, other-principal turn", "ask-human", "ask-human (no reviewer)", "ask-human"],
  ["no-confinement floor for shell, host hook and agent terminal commands, including explicit host requests", "ask-human: once, or this session when it is the only 질문† (Git Bash: this command for this conversation)", "same (no reviewer)", "same"],
  ["Windows, macOS or Linux extension start with optional confinement and no confinement backend, incl. a start whose backend readiness deadline expired", "ask-human once per start when an attended session exists", "same (no reviewer)", "same"],
  ["Independent local stdio MCP start with an explicit per-server route", "explicit on: contained with proven holder, pending while checking, otherwise refuse; explicit off: current exact local desktop owner choice and live owner check, otherwise deny", "same", "same"],
  ["Independent Windows extension start blocked solely by the verified MXC staging or protected-name limitation, or by a proven platform incompatibility with optional isolation", "exact local desktop question or valid trust receipt for the exact launch definition", "same (no reviewer)", "same"],
  ["explicit user ask rule", "ask the human; headless denies", "same", "same"],
  ["headless ordinary host shell", "saved allow and live launch check; otherwise deny with one notice", "same", "same; with isolation off, everyday Git work, proven Git reads and a new repository need no saved allow (owner decision 2026-12-25)"],
  ["headless (no human), anything that would ask", "deny + \"do not retry\"", "same (the reviewer still decides first; a fallback to ask → deny)", "n/a"],
  ["W2 headless contained Bash or PowerShell", "allow a proven read-only command that chat runs without a card", "also contain a command that passes the chat containment check without unproven or destructive effects", "same; a run started on the command line with Allow gives an isolated command the answer Allow gives with a person there, and refuses what would be a card (owner decision 2026-12-31)"],
  ["W3 headless `write_file`, `edit_file`, `multi_edit` or `apply_patch`", "allow with a matching saved project Edit rule or persistent project approval covering the exact target path set", "same", "allow without a saved grant (owner decision 2026-12-24)"],
  ["unattended template stage (schedule-started run)", "inside the envelope and any required isolation profile: W2 for native shells, W3 for file edits; other eligible envelope calls allow, contain or review (deny only); everything else denies with \"do not retry\"", "same, with W2 using the chat mode", "same, with W2 using the chat mode; W3 needs no saved grant for a file edit inside the envelope (owner decision 2026-12-24)"],
];

it("keeps every action and its answer in each mode, in order", () => {
  const start = lines.findIndex(line => line.startsWith("| Action |"));
  const rows = lines.slice(start + 2, lines.indexOf("", start)).map(line => line.split(" | ").slice(0, 4).map(cell => cell.replace(/^\| /u, "")));
  expect(rows).toEqual(ANSWERS);
});

it("keeps the headless and floor rules behind the table", () => {
  const row = (action: string) => lines.find(line => line.startsWith(`| ${action}`));
  expect(row("질문† targets")).toContain("보호 파일, 위험한 삭제, 프로젝트 밖으로 나가는 링크는 매번 한 번만 허용한다.");
  expect(row("headless ordinary host shell")).toContain("Mode, reviewer, read-only proof and remembered grants do not answer it, except as \"Git work in Allow mode without a person\" says.");
  expect(row("headless ordinary host shell")).toContain("A forced floor still denies, except the saved project rule on the Windows Git Bash plan (exact or literal token prefix, live launch evidence).");
  expect(row("PowerShell statement using provider-qualified variable notation")).toContain("A standalone Remove-PSDrive (rdr) takes the protected-path floor");
  expect(row("Independent local stdio MCP start")).toContain("No explicit host route for remote, headless or scheduled starts.");
  expect(row("unattended template stage")).toContain("An all-read-only version has envelope-bound local reads only, plus the host run-failure report tool.");
  expect(row("verified ordinary host read")).toContain("an attended host shell command");
  for (const action of ["verified ordinary host read", "literal `pwd` or `echo`", "shell command allowed for this conversation"]) {
    expect(row(action)).toContain("with verified Ave home privacy at boot");
  }
  expect(row("W2 ")).toContain("owner decision 2026-12-07");
  expect(row("W3 ")).toContain("owner decision 2026-12-07");
  expect(lines).toContain('  KU -->|"호스트 실패 보고 (자기 단계 종료만)"| ALLOW');
});

it("keeps the owner-reviewed entries on the browser, extensions, MCP and the unattended lane", () => {
  const entry = (name: string) => lines.find(line => line.startsWith(`- **${name}`));
  expect(entry("Unattended lane")).toContain(
    "Every unattended stage, including the proof-free route, may also call the host's run-failure report tool, which the host adds to each envelope at confirmation; its only effect is to end its own stage as a reported failure with the model's reason");
  for (const sentence of [
    "Per-action browser operations are not model tools. They are host API calls made from `browser_execute`, and each is classified and approved exactly as before.",
    "On hosts without the offline holder it runs unconfined in that process, and the result, transcript and log disclose it.",
    "A human answer cannot waive the requirement.",
    "The definition and owner authority are rechecked at process creation.",
    "Required isolation, forced extension confinement, boot privacy interlocks and confined ancestry prevent this host route.",
    "설치한 확장의 화면이 그 확장 자신의 도구를 부를 때는 묻지 않는다. 확장이 되돌릴 수 없다고 적은 도구, 다른 확장이나 Ave의 도구, 모델이 부르는 호출은 지금처럼 다룬다.",
    "An off-list destination is denied; the worker never opens a shell, tool or background approval card.",
    "Revocation retires every holder carrying the grant",
    "A previous holder whose release cannot be proved bars profile reuse.",
    "An MCP server that the owner configured and approved in Settings may run confined from any local path, as on macOS and Linux. The host checks the executable's identity immediately before launch and does not check its location or folder permissions. The protected install requirement stays for Ave's own images and for plugin images.",
  ]) expect(tree).toContain(sentence);
});
