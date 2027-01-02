import { readFileSync } from "node:fs";
import { expect, it } from "vitest";

const tree = readFileSync(new URL("../../../docs/architecture/permission-decision-tree.md", import.meta.url), "utf8");
const notes = readFileSync(new URL("../../../docs/architecture/permission-policy-design.md", import.meta.url), "utf8");
const lines = tree.split("\n");

// Who asks when: action, then Default, Auto, Allow, outside content and a file, nobody there. A changed cell needs an owner decision.
const ANSWERS = [
  ["Read a file in the project, also by a [schedule](#templates-and-schedules)", "runs", "runs", "runs", "runs", "runs"],
  ["Read a protected file", "runs", "runs", "runs", "asks once ‡", "runs"],
  ["Read a file outside the project, with a file tool or a command that only reads", "runs", "runs", "runs", "asks once ‡", "runs"],
  ["Read a secret file", "asks", "reviewer", "runs", "asks once ‡", "refused"],
  ["Load an installed skill", "runs", "runs", "runs", "runs", "runs"],
  ["Load an MCP server's skill, new or changed text", "asks once", "asks once", "asks once", "asks once", "refused"],
  ["Change a project file, restorable", "runs", "runs", "runs", "asks once; Allow, or with nobody there a schedule with its switch on: runs", "Allow, or a schedule with its switch on: runs; otherwise only with a saved project approval"],
  ["Change a project file, not restorable", "asks", "reviewer", "runs", "asks once ‡", "Allow: runs; otherwise only with a saved project approval"],
  ["Change a secret file in the project with a file tool, restorable (a command keeps no original: next rows)", "runs", "runs", "runs", "asks once ‡", "refused"],
  ["Change a file outside the project", "asks", "reviewer", "runs", "asks once ‡", "refused"],
  ["Change a protected file, a dangerous deletion, a link that leads out", "asks once", "asks once", "asks once", "asks once", "refused"],
  ["Delete or move by a pattern (`rm *.txt`)", "asks once", "asks once", "asks once", "asks once", "refused"],
  ["Delete a drive root", "refused", "refused", "refused", "refused", "refused"],
  ["`sudo`, `su`, `doas`, `eval`, or code from the network piped into a shell", "refused", "refused", "refused", "refused", "refused"],
  ["Isolated project work: reading, editing, builds, tests, scripts", "runs", "runs", "runs", "runs", "Default: read-only commands; Auto and Allow: also other commands Ave knows; command-line Allow runs and jobs from the owner's computer: runs; a schedule with its switch on: [builds, tests and scripts run](#templates-and-schedules)"],
  ["Isolated command of any other kind", "asks", "reviewer", "runs", "asks once", "refused; one plain command that gets an address: Auto: reviewer; Allow: runs; command-line runs: [see there](#nobody-there)"],
  ["The same with a secret file, a path outside the project (unless it only reads there), or a path Ave cannot make out", "asks", "reviewer", "runs", "asks once ‡", "refused"],
  ["New connection of an isolated command", "asks", "reviewer", "runs", "asks once ‡", "Auto: reviewer; Allow: runs; command-line Allow runs: refused"],
  ["Everyday Git work, a new repository", "asks once", "asks once", "runs", "asks once", "Allow: runs"],
  ["Git that deletes or overwrites history, or changes hooks or other settings", "asks once", "asks once", "asks once", "asks once", "refused"],
  ["Git Bash on Windows, any command, `git commit` too (exceptions in [Isolation](#isolation))", "asks once", "asks once", "asks once", "asks once", "only with a saved rule"],
  ["Host shell, proven to only read", "runs", "runs", "runs", "asks once ‡", "only with a saved rule"],
  ["Host shell, anything else", "asks", "reviewer", "runs", "asks once ‡", "only with a saved rule"],
  ["Command too long or complex to judge", "asks once", "asks once", "asks once", "asks once", "refused"],
  ["Isolation wanted but not proven", "asks once", "asks once", "asks once", "asks once", "refused, except the Git Bash rule in [Isolation](#isolation)"],
  ["Fetch a web page", "asks", "reviewer", "runs", "asks once ‡", "Auto: reviewer; Allow: runs"],
  ["Web address of this computer that the person wrote", "runs", "runs", "runs", "runs", "runs"],
  ["Agent's own browser tab: work in it", "runs", "runs", "runs", "runs", "refused"],
  ["Agent's own browser tab: open a new site", "asks", "asks", "asks", "asks", "refused"],
  ["Tab the person is logged in to, the person's terminal", "conversation's choice, first: asks", "same choice", "same choice", "asks once", "refused"],
  ["Extension or MCP tool declared read-only", "runs", "runs", "runs", "asks once ‡", "runs"],
  ["Extension's own tool, called by its own page", "runs", "runs", "runs", "runs", "runs"],
  ["Any other extension or MCP tool", "asks", "reviewer", "runs", "asks once ‡", "Auto: reviewer; Allow: runs"],
  ["Start a hook the person reviewed or approved when installing it, unchanged, in isolation ([Hooks](#cards-and-answers))", "runs", "runs", "runs", "runs", "runs"],
  ["Start an extension or MCP server without isolation", "asks once", "asks once", "asks once", "asks once", "refused"],
  ["The same for an MCP server from the marketplace whose installation said so", "runs", "runs", "runs", "runs", "runs"],
  ["Command text that looks like an upload", "asks", "reviewer", "runs", "asks once ‡", "isolated, one plain command that sends ordinary project files: Auto: reviewer; Allow: runs; command-line runs: [see there](#nobody-there); otherwise refused"],
  ["Whatever an ask rule names", "asks", "asks", "asks", "asks once", "refused"],
  ["What the person allowed for this conversation", "runs", "runs", "runs", "runs", "does not count"],
  ["Another program changes the app: reversible", "runs", "runs", "runs", "runs", "runs"],
  ["Another program changes the app: risky, or the permission mode", "asks once", "asks once", "asks once", "asks once", "refused"],
];

it("keeps every action and its answer in each column, in order", () => {
  const start = lines.findIndex(line => line.startsWith("| Action |"));
  const rows = lines.slice(start + 2, lines.indexOf("", start)).map(line => line.slice(2, -2).split(" | "));
  expect(rows).toEqual(ANSWERS);
});

it("keeps the owner's sentences and the conditions behind the table", () => {
  for (const sentence of [
    "보호 파일, 위험한 삭제, 프로젝트 밖으로 나가는 링크는 매번 한 번만 허용한다.",
    "승인할 사람이 없어 거부된 호출은 이유와 함께 모델에게 돌려주고, 차례는 계속된다. 같은 호출은 다시 시도하지 않는다.",
    "설치한 확장의 화면이 그 확장 자신의 도구를 부를 때는 묻지 않는다. 확장이 되돌릴 수 없다고 적은 도구, 다른 확장이나 Ave의 도구, 모델이 부르는 호출은 지금처럼 다룬다.",
    "스킬은 설치할 때만 묻고, 설치된 뒤에는 묻지 않고 불러온다.",
    "MCP 서버가 제공하는 스킬은 내용이 바뀌면 묻는다.",
  ]) expect(tree).toContain(sentence);
  const note = (action: string) => notes.split("\n").find(line => line.startsWith(`- **${action}`));
  expect(note("headless ordinary host shell")).toContain("A forced floor still denies, except the saved project rule on the Windows Git Bash plan (exact or literal token prefix, live launch evidence).");
  expect(note("PowerShell statement using provider-qualified variable notation")).toContain("A standalone Remove-PSDrive (rdr) takes the protected-path floor");
  expect(note("Independent local stdio MCP start")).toContain("No explicit host route for remote, headless or scheduled starts.");
  expect(note("unattended template stage")).toContain("An all-read-only version has envelope-bound local reads only, plus the host run-failure report tool.");
  expect(note("verified ordinary host read")).toContain("an attended host shell command");
  for (const action of ["verified ordinary host read", "literal `pwd` or `echo`", "shell command allowed for this conversation"]) {
    expect(note(action)).toContain("with verified Ave home privacy at boot");
  }
});

it("keeps the owner-reviewed entries on the browser, extensions, MCP and the unattended lane", () => {
  const entry = (name: string) => notes.split("\n").find(line => line.startsWith(`- **${name}`));
  expect(entry("Unattended lane")).toContain(
    "Every unattended stage, including the proof-free route, may also call the host's run-failure report tool, which the host adds to each envelope at confirmation; its only effect is to end its own stage as a reported failure with the model's reason");
  for (const sentence of [
    "Per-action browser operations are not model tools. They are host API calls made from `browser_execute`, and each is classified and approved exactly as before.",
    "On hosts without the offline holder it runs unconfined in that process, and the result, transcript and log disclose it.",
    "A human answer cannot waive the requirement.",
    "The definition and owner authority are rechecked at process creation.",
    "Required isolation, forced extension confinement, boot privacy interlocks and confined ancestry prevent this host route.",
    "An off-list destination is denied; the worker never opens a shell, tool or background approval card.",
    "Revocation retires every holder carrying the grant",
    "A previous holder whose release cannot be proved bars profile reuse.",
    "An MCP server that the owner configured and approved in Settings may run confined from any local path, as on macOS and Linux. The host checks the executable's identity immediately before launch and does not check its location or folder permissions. The protected install requirement stays for Ave's own images and for plugin images.",
  ]) expect(notes).toContain(sentence);
});
