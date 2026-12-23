import "../../__tests__/support/trusted-powershell.js";
import { mkdirSync, mkdtempSync, realpathSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { makeRecentlyDeniedStore } from "../../__tests__/support/recently-denied.js";
import { setReviewerForTest } from "../../__tests__/support/reviewer-judge.js";
import { withSourceHostResources } from "../../__tests__/support/source-host-resources.js";
import { cleanupTmpDir } from "../../__tests__/support/tmp-dir-teardown.js";
import { withLocalityDecision } from "../../shared/local-path-io.js";
import { withCurrentShellRuleVersion } from "../../shared/shell-rule-version.js";
import { buildHostShellExecutionPlan } from "../host-shell-execution-plan.js";
import { PermissionManager } from "../permission-manager.js";
import { RuleBasedRiskClassifier } from "../reviewer/risk-classifier.js";
import { PermissionTestResources } from "./test-resources.js";

withSourceHostResources();

const resources = new PermissionTestResources();
let root: string;
let cwd: string;
let manager: PermissionManager;

beforeEach(() => {
  root = realpathSync(mkdtempSync(join(tmpdir(), "shell-options-")));
  cwd = join(root, "workspace");
  const home = join(root, "profile");
  mkdirSync(cwd);
  mkdirSync(home);
  vi.stubEnv("AVE_HOME", home);
  manager = new PermissionManager(join(home, "permissions.json"));
  setReviewerForTest(manager, { classifier: new RuleBasedRiskClassifier(),
    cache: resources.makeVerdictCache(join(root, "cache.jsonl")), recentlyDenied: makeRecentlyDeniedStore(join(root, "queue.jsonl")) });
});
afterEach(async () => { await resources.cleanup(); vi.unstubAllEnvs(); await cleanupTmpDir(root); });

const PLATFORMS = ["darwin", "linux", "win32"] as const;
const PLACES = ["container", "direct"] as const;
const MODES = ["strict", "auto", "allow"] as const;
const PRESENCE = ["attended", "unattended"] as const;
type Platform = (typeof PLATFORMS)[number];
type Decisions = Record<string, string>;

/** Every place, mode and presence for one command. "card" marks an answer that no mode or saved rule changes. */
function decide(command: string, platform: Platform): Decisions {
  const plan = buildHostShellExecutionPlan({ platform, requestedSandbox: true, activeCapability: {
    kind: "os-sandbox", confidence: "verified", platform, reason: "confined", confines: { filesystem: true, process: true, network: true } } });
  const decisions: Decisions = {};
  for (const mode of MODES) {
    manager.setMode(mode);
    for (const place of PLACES) for (const presence of PRESENCE) {
      const contained = place === "container";
      const result = manager.checkDetailed("bash", "builtin", "shell", null, {
        ruleSubject: { kind: "shell", dialect: "bash", command, cwd }, sessionId: "shell-options", headless: presence === "unattended",
        shellExecution: { runsSandboxed: contained, environmentSnapshot: { HOME: root, PWD: cwd } },
        hostShellExecutionPlan: contained ? plan : undefined,
      });
      decisions[`${place} ${mode} ${presence}`] = `${result.decision} ${result.reasonCode}${result.forceModal ? " card" : ""}${result.reviewer ? " review" : ""}`;
    }
  }
  return decisions;
}

const table = (cell: (place: string, mode: string, presence: string) => string): Decisions => Object.fromEntries(
  MODES.flatMap(mode => PLACES.flatMap(place => PRESENCE.map(presence => [`${place} ${mode} ${presence}`, cell(place, mode, presence)]))));
const ordinary = (mode: string, presence: string): string => mode === "allow" ? "allow allow-mode"
  : mode === "auto" ? "ask review-required review" : presence === "attended" ? "ask shell-approval" : "deny no-approver";
const ORDINARY = table((_place, mode, presence) => ordinary(mode, presence));
const READ_ONLY = table((place, mode, presence) => place === "container" ? "allow read-only-shell" : ordinary(mode, presence));
const PROTECTED = table((_place, _mode, presence) => presence === "attended" ? "ask protected-path card" : "deny no-approver");

const READS = {
  sed: [
    "sed -n '1,20p' notes.txt", "sed 's/a/b/' notes.txt", "sed -n '/a/,/b/p' notes.txt", "sed -E 's/(a|b)+/c/g' notes.txt",
    "sed -r 's/(a|b)+/c/g' notes.txt", "sed -e 's/a/b/' -e 's/c/d/' notes.txt other.txt", "sed -n -e '1p' -e '$p' notes.txt",
    "sed -ne '1,5p' notes.txt", "sed '/^#/d; s/ *$//' notes.txt",
    "sed ':a;N;$!ba;s/\\n/ /g' notes.txt", "sed 's|/usr|/opt|gI' notes.txt",
    "sed 's/[^/]*$//' notes.txt", "sed 's/[/]/_/' notes.txt", "sed -n '/[/]b/p' notes.txt", "sed 's/[[:alpha:]/]*$/Z/' notes.txt", "sed '/a/Id' notes.txt",
    "sed 5q notes.txt", "sed -n '$=' notes.txt", "sed 'y/ab/cd/' notes.txt", "sed '/a/{n;d;}' notes.txt",
    // Parts that both sed families join the same way: blocks, labels and replacements.
    "sed -e '/a/{' -e 'd' -e '}' notes.txt", "sed -e ':a' -e '$!{N;ba' -e '}' -e 's/\\n/ /g' notes.txt", "sed $'s/,/\\\\\\n/g' notes.txt", "sed -n '/a/{:b;n;p;bb }' notes.txt",
    "cat notes.txt | sed 's/a/b/' | head -5", "ls | sed -n '$p'", "git log --oneline | sed -n '1,20p'",
  ],
  sort: ["sort notes.txt", "sort -u notes.txt", "sort -k2 -n notes.txt", "sort -t, -k2,2 notes.txt", "sort -t : -k 1 notes.txt",
    "sort --unique --key=2 notes.txt", "sort -rn notes.txt", "ls | sort -u | head -5"],
  tree: ["tree", "tree -L 2", "tree -I node_modules", "tree -a -L 2 -I 'node_modules|dist' src", "tree --noreport src"],
  other: ["wc -l notes.txt", "du -sh src", "find . -name '*.txt'"],
  file: ["file notes.txt", "file -b notes.txt", "file --mime-type notes.txt", "file -I notes.txt", "file --brief notes.txt"],
};
const EDITS = [
  "sed -i 's/a/b/' notes.txt", "sed -i.bak 's/a/b/' notes.txt", "sed -i '' 's/a/b/' notes.txt", "sed -i '' -e 's/a/b/' notes.txt",
  "sed -i '' -E 's/(a)/b/' notes.txt", "sed -Ei 's/a/b/' notes.txt", "sed -i -e 's/a/b/' notes.txt", "sed --in-place=.bak 's/a/b/' notes.txt",
  "sed -i 's/a/b/' src/web/view.ts", "sed -i '/^x$/d' 'my notes.txt'", "sed -i.bak -e '1a\\' -e 'some text' notes.txt",
  "sed -i '3a\\\necho \"PATH=$x\" >> \"$GITHUB_ENV\"' notes.txt", "sed -i '3i\\\necho \"PATH=$x\" >> \"$GITHUB_ENV\"' notes.txt", "sed -i '3c\\\necho \"PATH=$x\" >> \"$GITHUB_ENV\"' notes.txt",
  "sed -i '3a\\\necho one > \"$OUT\"\\\necho two' notes.txt", "sed -i '3a\\\ntext\nw out.txt' notes.txt",
  "sed -i '1a added line' notes.txt", "sed -i.bak -e 's/,/\\' -e '/g' notes.txt", "sed -i '2a\\\nexpect(read(\"a b\")).toBe(1);\\\nit(\"works\", () => {' notes.txt", "sed -i '1i\\\nexport NAME=value\\\nbase: {' notes.txt", "sed -i '' '$a\\\necho done' notes.txt", "find . -name '*.txt' | xargs sed -i 's/a/b/'",
];
const NOT_PROVEN_READS = {
  sed: [
    "sed 'w out.txt' notes.txt", "sed '1e id' notes.txt", "sed 's/a/b/e' notes.txt", "sed 'r other.txt' notes.txt", "sed -f script notes.txt",
    "sed '/x/Ie id' notes.txt", "sed -n '/x/Iw out.txt' notes.txt", "sed -ne p -ne '1e id' notes.txt", "sed -ne p -ne 'w out.txt' notes.txt",
    "sed -l 5 '1e id' notes.txt", "sed -l 5 'w out.txt' notes.txt", "sed -l 's/a/b/' notes.txt", "sed -nf script notes.txt",
    "sed '1a added line' notes.txt", "sed $'a\\\\ \\n1e id' notes.txt", "sed $'a\\\\\\t\\nw out.txt' notes.txt", "sed $'a\\\\\\nw out.txt' notes.txt", "sed z notes.txt",
    "sed --quiet 1p notes.txt", "sed --expression='s/a/b/' notes.txt", "sed 's/[/]/w out.txt/' notes.txt", "sed 's/[/]/;r other.txt/' notes.txt", "sed 's/[/]/;e id/' notes.txt", "sed 's/[a/b/' notes.txt", "sed -e '# note \\' -e p notes.txt", "sed p notes.txt -n",
    "sed ':a;w out.txt' notes.txt", "sed 'b;w out.txt' notes.txt", "sed 't}w out.txt' notes.txt", "sed -e ':a' -e 'w out.txt' notes.txt",
    "sed -e 's/,/\\' -e '/g' notes.txt", "sed -z 'w out.txt' -e p notes.txt",
    "POSIXLY_CORRECT=1 sed -z 'w out.txt' -e p notes.txt", "sed $'w out.txt\\nF1' -e p notes.txt",
    "sed -e '1a\\' -e text notes.txt", "sed -e '1c\\' -e 'w out.txt' notes.txt", "sed -e 'a\\' -e 'r other.txt' notes.txt", "sed -e 'i\\' -e '1e id' notes.txt",
    "sed -e $'a\\\\\\nhi\\\\' -e 'w out.txt' notes.txt", "sed -e '1a text\\' -e 'w out.txt' notes.txt", "sed -e '1a text' -e 'w out.txt' notes.txt",
    "sed -e '/a/{' -e 'w out.txt' -e '}' notes.txt", "sed -e 'ba;w out.txt' -e ':a' notes.txt", "sed -e 's/a/b\\' -e '/;w out.txt' notes.txt",
    "sed -e '# note \\' -e 'w out.txt' notes.txt", "sed -e 'r other.txt\\' -e 'w out.txt' notes.txt", "sed -f script -e 'w out.txt' notes.txt",
    "sed -e 'a\\' -f script -e 'w out.txt' notes.txt",
    "sed -I '' 's/a/b/' notes.txt", "sed -n \"$LINE\" notes.txt",
  ],
  sort: ["sort --outp=out.txt notes.txt", "sort --compress-prog=./run notes.txt"],
  tree: ["tree -o out.txt", "tree -ao out.txt", "tree -R -L 1"],
  file: ["file -C -m magic", "file -bC -m magic", "file --comp -m magic"],
  // The files named inside the list are not visible before the run.
  listed: [
    "sort --files0-from=list.txt", "sort --files0-from list.txt", "sort --files0=list.txt", "sort --files0-f=list.txt", "sort --files0-from=-",
    "file -f list.txt", "file -bf list.txt", "file --files-from=list.txt", "file --files-from list.txt", "file -f -", "tree --fromfile list.txt",
    "wc --files0-from=list.txt", "du --files0-from=list.txt", "find -files0-from list.txt",
  ],
};
// The mode rule for work inside the project folder knows this output option and allows it in the container.
const FOLDER_WRITES = ["sort -o out.txt notes.txt", "sort -uo out.txt notes.txt"];
const FOLDER_WORK = table((place, mode, presence) => place === "direct" ? ordinary(mode, presence)
  : mode === "strict" && presence === "unattended" ? "deny no-approver" : "allow sandboxed-shell");
const PROTECTED_WRITES = [
  // The joined script leaves `s` unfinished, so what it writes is not known.
  "sed -e 's/a/\\' -e 'w out.txt' -e '/' notes.txt",
  "sed -e '1c\\' -e 'w .git/config' notes.txt", "sed -e 'a\\' -e 's/a/b\\' -e 'c/w .git/config' notes.txt", "sed -e 'a\\' -f script -e 'w .git/config' notes.txt",
  "sed $'a\\\\ \\nw .git/config' notes.txt",
  "sed -z 'w .git/config' -e p notes.txt", "sed $'w .git/config\\nF1' -e p notes.txt", "sed -e 's/a/\\' -e 'w .git/config' -e '/' notes.txt", "tree -R .git/hooks", "tree -aR -L 1 .git/hooks",
  "sed 'w .git/config' notes.txt", "sed -n '/x/Iw .git/config' notes.txt", "sed -l 5 'w .git/config' notes.txt",
  "sed --exp='1e id' notes.txt", "sed --exp='w .git/config' notes.txt", "sed --fil=script notes.txt",
  "sed -i '3a\\\ne' .git/config", "sed -i '3a\\\ntext\nw .git/config' notes.txt",
  "sed -i 's/a/b/' .git/config", "sed -i.bak 's/a/b/' .git/config", "sed -i '' 's/a/b/' .git/config", "sed -i '' 'w .git/config' notes.txt",
  "sort -o .git/config notes.txt", "sort -uo .git/config notes.txt", "sort --outp=.git/config notes.txt", "sort --outp .git/config notes.txt",
  "tree -o .git/config", "tree -ao .git/config", "tree -oa .git/config", "tree -Lo 2 .git/config", "tree -Io x .git/config", "file -C -m .git/hooks/magic", "cd .git/hooks && file -C -m magic",
];
// The rule matcher knows the short options of sort. It leaves every sed command, and options it does not know, to run time.
const RULES = ["sed", "sort", "tree", "file"].map(verb => withCurrentShellRuleVersion({ pattern: `Bash(${verb} *)`, action: "allow" as const }));
const MATCHED_BY_RULE = [...READS.sort.filter(command => !command.includes("|") && !command.includes("--")), ...FOLDER_WRITES];
const RULE_ALLOWS = table(() => "allow rule-allow");

// The files stay the same during one table, so its rows share the path lookups.
const decideAll = (commands: readonly string[], platform: Platform) =>
  withLocalityDecision(() => Object.fromEntries(commands.map(command => [command, decide(command, platform)])));
const every = (commands: readonly string[], decisions: Decisions) => Object.fromEntries(commands.map(command => [command, decisions]));
const READ_COMMANDS = Object.values(READS).flat();
const UNPROVEN_COMMANDS = Object.values(NOT_PROVEN_READS).flat();

describe.each(PLATFORMS)("shell options that name a file or a program on %s", { timeout: 180_000 }, (platform) => {
  it("counts everyday options as reads", () => {
    expect(decideAll(READ_COMMANDS, platform)).toEqual(every(READ_COMMANDS, READ_ONLY));
  });

  it("keeps ordinary in-place edits on the ordinary approval path", () => {
    expect(decideAll(EDITS, platform)).toEqual(every(EDITS, ORDINARY));
  });

  it("does not count a command that writes, runs or is not understood as a read", () => {
    expect(decideAll(UNPROVEN_COMMANDS, platform)).toEqual(every(UNPROVEN_COMMANDS, ORDINARY));
    expect(decideAll(FOLDER_WRITES, platform)).toEqual(every(FOLDER_WRITES, FOLDER_WORK));
  });

  it("asks for protected and unknown write targets", () => {
    expect(decideAll(PROTECTED_WRITES, platform)).toEqual(every(PROTECTED_WRITES, PROTECTED));
  });

  it("applies saved allow rules without treating a command as a read", () => {
    manager.setRules(RULES);
    expect(decideAll(MATCHED_BY_RULE, platform)).toEqual(every(MATCHED_BY_RULE, RULE_ALLOWS));
    const reads = READ_COMMANDS.filter(command => !MATCHED_BY_RULE.includes(command));
    expect(decideAll(reads, platform)).toEqual(every(reads, READ_ONLY));
    expect(decideAll([...EDITS, ...UNPROVEN_COMMANDS], platform)).toEqual(every([...EDITS, ...UNPROVEN_COMMANDS], ORDINARY));
    expect(decideAll(PROTECTED_WRITES, platform)).toEqual(every(PROTECTED_WRITES, PROTECTED));
  });
});
