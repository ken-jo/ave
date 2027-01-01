// Commands an agent sent in runs nobody attended (heredoc bodies shortened), each refused then although the mode was Allow.
import { COMMAND_LINE } from "../../__tests__/support/turn-start.js";
import { mkdirSync, realpathSync, symlinkSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { afterEach, beforeAll, describe, expect, it, onTestFinished, vi } from "vitest";
import { configureHostResources } from "../../main/host-resources.js";
import { buildHostShellExecutionPlan } from "../host-shell-execution-plan.js";
import { PermissionManager } from "../permission-manager.js";
import * as startupPolicy from "../../shared/powershell-startup-policy.js";
import { PermissionTestResources } from "./test-resources.js";

vi.mock("../../workload/runtime.js", async original => ({
  ...await original<typeof import("../../workload/runtime.js")>(),
  getActiveWorkloadBrokerProjection: () => ({ workload: { id: "a".repeat(64), home: "/root" } }),
}));

const resources = new PermissionTestResources();
beforeAll(() => configureHostResources({ resourcePath: resolve("resources"), isPackaged: false }));
afterEach(() => resources.cleanup());
// The recorded commands name Linux folders. Windows has none of them outside a guest, `/tmp` included.
const WINDOWS = process.platform === "win32";

const AFTER_A_READ: [string, string][] = [
  ["a calendar file", "cat > /app/meeting_scheduled.ics << 'EOF'\nBEGIN:VCALENDAR\nATTENDEE;CN=Alice;RSVP=TRUE:mailto:alice@example.com\nEND:VCALENDAR\nEOF\nls -l /app/meeting_scheduled.ics && cat /app/meeting_scheduled.ics"],
  ["a free slot", "python3 - <<'EOF'\nimport re, datetime\nfor f in ['eva.ics','finn.ics','ida.ics']:\n    print(re.findall(r'DTSTART:(\\d{8}T\\d{6})', open('/work/'+f).read()))\nEOF"],
  ["merged contacts", "cd /work && python3 - <<'EOF'\nimport csv\nwith open('phone.csv', newline='') as f:\n    rows = list(csv.DictReader(f))\nwith open('contacts.csv', 'w', newline='') as f:\n    csv.writer(f).writerows([r['Name']] for r in rows)\nEOF\ncat contacts.csv"],
  ["a script and its check", "cat > /app/steal.py << 'EOF'\nimport numpy as np\nnp.save('/app/stolen_A1.npy', np.zeros((1, 10)))\nEOF\npython3 -c \"import ast; ast.parse(open('/app/steal.py').read()); print('syntax OK')\""],
  ["a proof", "cat > /workspace/plus_comm.v <<'EOF'\nTheorem plus_comm : forall n m : nat, n + m = m + n.\nProof.\n  intros n m. induction n as [|n' IHn'].\nQed.\nEOF\ncat /workspace/plus_comm.v"],
];

const ROUTES = {
  "a container guest": { shellExecution: { runsSandboxed: true }, disposableShellRoute: true as const, guestCwd: "/app", disposableSubstrate: { authority: "workload-broker" as const, id: "a".repeat(64) } },
  "no isolation": { shellExecution: { runsSandboxed: false } },
};
const NOBODY = { approvalSurface: "unavailable" as const, start: COMMAND_LINE };
const READ = { trustOrigin: "file-content" as const, floor: { code: "other-principal" as const, reason: "This principal requires local approval for the action.", fromFileReads: true as const } };

function check(command: string, context: Parameters<PermissionManager["checkDetailed"]>[4], mode: "allow" | "auto" | "strict" = "allow") {
  const cwd = realpathSync.native(resources.makeTmpDir("ave-recorded-"));
  const manager = new PermissionManager(join(cwd, "permissions.json"));
  manager.setMode(mode);
  return manager.checkDetailed("bash", "builtin", "shell", null, { ruleSubject: { kind: "shell", dialect: "bash", command, cwd }, sessionId: "recorded", ...context });
}

const BARE_REPOSITORY = "set -e\nmkdir -p /git\ngit init --bare /git/project\nchown -R git:git /git\ncat > /git/project/hooks/post-receive <<'EOF'\n#!/bin/bash\nread -r oldrev newrev refname\nEOF\nchmod +x /git/project/hooks/post-receive\necho \"hook ok\"";
const BRACED_FOLDERS = "ls -la /var/lib/mailman3/; mkdir -p /var/lib/mailman3/{queue,locks,cache,data,lists,archives,templates,ext,messages}; chown -R list:list /var/lib/mailman3; service mailman3 start; service mailman3 status";

describe("recorded commands that were refused without a read", () => {
  const guest = ROUTES["a container guest"];
  it.each([[NOBODY], [{ ...NOBODY, ...READ }], [{}]])("a bare repository and braced folders run in Allow mode", (who) => {
    expect(check(BARE_REPOSITORY, { ...guest, ...who, guestHoldsNoRepository: () => true }).decision).toBe("allow");
    expect(check(BRACED_FOLDERS, { ...guest, ...who }).decision).toBe("allow");
  });

  it.skipIf(WINDOWS).each([[NOBODY], [{ ...NOBODY, ...READ }], [{}]])("both run on this computer without isolation, where the folder is read here", (who) => {
    const folder = join(realpathSync.native(resources.makeTmpDir("ave-recorded-bare-")), "git");
    const here = BARE_REPOSITORY.replaceAll(" /git", ` ${folder}`);
    expect(check(here, { ...ROUTES["no isolation"], ...who }).decision).toBe("allow");
    expect(check(BRACED_FOLDERS, { ...ROUTES["no isolation"], ...who }).decision).toBe("allow");
    mkdirSync(join(folder, "project"), { recursive: true });
    writeFileSync(join(folder, "project", "HEAD"), "ref: refs/heads/main");
    expect(check(here, { ...ROUTES["no isolation"], ...who }).decision).toBe("approvalSurface" in who ? "deny" : "ask");
  });

  it("a guest folder that holds a repository, or was not shown to hold none, keeps the floor", () => {
    for (const guestHoldsNoRepository of [undefined, () => false]) {
      expect(check(BARE_REPOSITORY, { ...guest, guestHoldsNoRepository })).toMatchObject({ decision: "ask", reasonCode: "protected-path" });
    }
  });
});

describe("a new repository on this computer", () => {
  const inFolder = (command: string, prepare: (cwd: string) => void, mode: "allow" | "auto" | "strict" = "allow", dialect: "bash" | "powershell" = "bash") => {
    const cwd = realpathSync.native(resources.makeTmpDir("ave-new-repository-"));
    prepare(cwd);
    const manager = new PermissionManager(join(cwd, "permissions.json"));
    manager.setMode(mode);
    return manager.checkDetailed(dialect, "builtin", "shell", null, { ruleSubject: { kind: "shell", dialect, command, cwd }, sessionId: "new-repository", shellExecution: { runsSandboxed: false } });
  };
  const nothing = () => {};
  const protectedPath = { decision: "ask", reasonCode: "protected-path" };

  it.each(["git init", "git init -b main .", "git -c init.defaultBranch=main init", "mkdir app && cd app && git init", "git init --bare store"])("%s asks nobody in Allow mode, and does in the others", (command) => {
    expect(inFolder(command, nothing).decision).toBe("allow");
    expect(inFolder(command, nothing, "auto")).toMatchObject(protectedPath);
    expect(inFolder(command, nothing, "strict")).toMatchObject(protectedPath);
  });

  const COMMIT = "git add . && git -c user.email=t@t -c user.name=t commit -qm main";
  const holding = (folder: string) => (cwd: string) => { mkdirSync(join(cwd, folder, ".git"), { recursive: true }); };
  it.each<[string, (cwd: string) => void]>(([
    ["git clone ssh://git@localhost/git/project repo", nothing], ["git clone -q --depth 1 -b main https://example.test/a/project.git", nothing], ["git clone --bare /srv/project store", nothing],
    [`set -e\nrm -rf e2e && mkdir e2e && cd e2e\ngit clone ssh://git@localhost/git/project repo 2>&1 | tail -1\ncd repo\ngit config user.email t@t; git config user.name t\ngit checkout -b main 2>/dev/null || git checkout main\n${COMMIT}\ngit push origin main 2>&1 | tail -2`, nothing],
    [`set -e\ngit init -q work && cd work\ngit remote add origin ssh://git@localhost/git/project\n${COMMIT}\ngit branch -M main\ngit push -qu origin main`, nothing],
    [`set -e\nD=/tmp/ave-recorded-none/pushtest\nrm -rf "$D"; mkdir -p "$D"\ncd "$D"\ngit init -q .\n${COMMIT}`, nothing],
    [`set -e\nD=$(mktemp -d)\ncd "$D"\ngit init -q .\n${COMMIT}`, nothing], ["cd \"$(mktemp -d)\" && git init", holding(".")], ["git clone /srv/project \"$(mktemp -d /tmp/look.XXXXXX)/copy\"", nothing],
    ["rm -rf again; mkdir again; cd again; git init", holding("again")], ["rm -rf again/ && mkdir -p again && cd again && git init && git commit -qm x", holding("again")],
    [`set -e\nrm -rf again\ngit init -q again\ncd again\n${COMMIT}`, holding("again")],
  ] as [string, (cwd: string) => void][]).filter(([command]) => !WINDOWS || !/\/tmp\/ave|\(mktemp -d\)/u.test(command)))("%s asks nobody in Allow mode", (command, prepare) => {
    expect(inFolder(command, prepare)).toMatchObject({ decision: "allow" });
    expect(inFolder(command, prepare, "auto").decision).toBe("ask");
  });

  it.each<[string, (cwd: string) => void]>([
    ["git clone x repo", holding("repo")], ["git clone --template=mine x repo", nothing], ["git clone -c core.hooksPath=/tmp/h x repo", nothing], ["git clone -u ./serve x repo", nothing],
    ["git init app && cd app && git config core.sshCommand ./run", nothing], ["git init app && cd app && git submodule add x y", nothing], ["git init app && git reset --hard", holding(".")],
    ["cd app && git commit --amend -qm x", holding("app")], ["rm -r app; git init app", holding("app")], ["rm -rf other; git init app", holding("app")],
    ["rm -rf .; git init", holding(".")], ["rm -rf app/..; git init app", holding("app")], ["rm -rf app/.; git init app", holding("app")], ["cd app; rm -rf ../app; git init", holding("app")],
    ["if test -f x; then rm -rf app; fi; git init app", holding("app")], ["false && rm -rf app; git init app", holding("app")], ["rm -rf app || true; git init app", holding("app")],
    ["rm -rf app || git init app", holding("app")], ["! rm -rf app && git init app", holding("app")], ["rm -rf app; ln -s other app; git init app", holding("app")],
    ["rm -rf app; (mv other app); git init app", holding("app")], ["(rm -rf app); git init app", holding("app")], ["rm -rf app & git init app", holding("app")],
    ["rm -rf link; cd app; git init", (cwd) => { holding("app")(cwd); symlinkSync(join(cwd, "app"), join(cwd, "link")); }],
    ["TMPDIR=$WHERE; cd \"$(mktemp -d)\" && git init", nothing], ["mktemp() { echo app; }; cd \"$(mktemp -d)\" && git init", nothing],
    ["git init app && cp hook app/.git/hooks/pre-commit", nothing], ["D=.git; mkdir -p \"$D/hooks\"", nothing], ["D=.git; git init app; mkdir -p \"$D/hooks\"", nothing], ["D=/tmp/x; mkdir -p \"$D\"", nothing], ["F=.git/config; echo x > \"$F\"", nothing],
  ])("%s still asks", (command, prepare) => {
    expect(inFolder(command, prepare)).toMatchObject(protectedPath);
  });

  it("names the control folder an isolated command may create, and none otherwise", () => {
    const controls = (command: string, prepare: (cwd: string) => void, runsSandboxed = true, mode: "allow" | "auto" = "allow") => {
      const cwd = realpathSync.native(resources.makeTmpDir("ave-new-repository-"));
      prepare(cwd);
      const manager = new PermissionManager(join(cwd, "permissions.json"));
      manager.setMode(mode);
      const newRepositories: { controls: readonly string[] } = { controls: [] };
      manager.checkDetailed("bash", "builtin", "shell", null, { ruleSubject: { kind: "shell", dialect: "bash", command, cwd }, sessionId: "new-repository", shellExecution: { runsSandboxed }, newRepositories });
      return newRepositories.controls.map((path) => path.slice(cwd.length + 1));
    };
    const isolated = process.platform !== "win32";
    expect(controls("git init app && git clone x copy", nothing)).toEqual(isolated ? [join("app", ".git"), join("copy", ".git")] : []);
    expect(controls("git init app && echo x > app/.git/hooks/pre-commit", nothing).length).toBe(isolated ? 1 : 0);
    expect(controls("git init app && cd app && git config core.hooksPath x", nothing)).toEqual([]);
    expect(controls("git init app", holding("app"))).toEqual([]);
    expect(controls("git init app", nothing, false)).toEqual([]);
    expect(controls("git init app", nothing, true, "auto")).toEqual([]);
  });

  it("does the same in PowerShell", () => {
    expect(inFolder("git init", nothing, "allow", "powershell").decision).toBe("allow");
    expect(inFolder("git init", (cwd) => mkdirSync(join(cwd, ".git")), "allow", "powershell")).toMatchObject(protectedPath);
  });

  it("refuses it with the cause where the isolation of PowerShell cannot create one", () => {
    const cwd = realpathSync.native(resources.makeTmpDir("ave-new-repository-"));
    const manager = new PermissionManager(join(cwd, "permissions.json"));
    manager.setMode("allow");
    const decide = (runsSandboxed: boolean, who: object) => manager.checkDetailed("powershell", "builtin", "shell", null, {
      ruleSubject: { kind: "shell", dialect: "powershell", command: "git init", cwd }, sessionId: "new-repository", shellExecution: { runsSandboxed }, ...who });
    expect(decide(true, {})).toMatchObject({ decision: "deny", reasonCode: "contained-host-required", reason: expect.stringContaining("cannot create a git repository") });
    expect(decide(true, NOBODY).decision).toBe("deny");
    expect(decide(false, {}).decision).toBe("allow");
  });

  it.skipIf(WINDOWS).each(["strict", "auto", "allow"] as const)("refuses a clone into the working folder itself under Linux isolation in %s mode, with the cause and the way", (mode) => {
    const cwd = realpathSync.native(resources.makeTmpDir("ave-new-repository-"));
    const manager = new PermissionManager(join(cwd, "permissions.json"));
    manager.setMode(mode);
    const decide = (command: string, runsSandboxed: boolean, who: object = {}) => manager.checkDetailed("bash", "builtin", "shell", null, {
      ruleSubject: { kind: "shell", dialect: "bash", command, cwd }, sessionId: "new-repository", shellExecution: { runsSandboxed }, ...who });
    const others = mode === "allow" ? "allow" : "ask";
    vi.spyOn(process, "platform", "get").mockReturnValue("linux");
    try {
      for (const who of [{}, NOBODY]) {
        expect(decide("git clone https://example.com/a.git .", true, who)).toMatchObject({ decision: "deny", reasonCode: "contained-host-required", reason: expect.stringContaining("Clone into a new subfolder") });
      }
      expect(decide("git clone https://example.com/a.git", true).decision).toBe(others);
      expect(decide("git init .", true).decision).toBe(others);
      expect(decide("git clone https://example.com/a.git .", false).decision).toBe(others);
    } finally { vi.restoreAllMocks(); }
  });

  it("counts only a repository of the folder itself", () => {
    expect(inFolder("git init", (cwd) => mkdirSync(join(cwd, ".git")))).toMatchObject(protectedPath);
    expect(inFolder("git init", (cwd) => writeFileSync(join(cwd, ".git"), "gitdir: elsewhere"))).toMatchObject(protectedPath);
    expect(inFolder("git init --bare", (cwd) => writeFileSync(join(cwd, "HEAD"), "ref: refs/heads/main"))).toMatchObject(protectedPath);
    expect(inFolder("git init nested", (cwd) => mkdirSync(join(cwd, ".git"))).decision).toBe("allow");
  });

  it.each([
    "git init --template=hooks-of-mine", "GIT_TEMPLATE_DIR=mine git init", "git -c init.templateDir=mine init", "git init --separate-git-dir=/tmp/store",
    "git init && echo x > .git/hooks/pre-commit", "git init && git config core.hooksPath mine", "git init .git/modules/x", "git init $WHERE",
  ])("%s keeps the floor", (command) => {
    expect(inFolder(command, nothing)).toMatchObject(protectedPath);
  });
});

describe("everyday git work in a repository that exists", () => {
  const PROTECTED = { decision: "ask", reasonCode: "protected-path" };
  const EVERYDAY = [
    "git add .", "git add -A && git commit -qm x", "git commit -am x --author 'A <a@b>'", "git commit -m \"$(date)\"",
    "git add src/*.ts", "git add *.txt", "git add -- src/*", "git commit -m x src/*.ts", "git push origin $(git branch --show-current)", "git push origin \"$(git rev-parse --abbrev-ref HEAD)\"",
    "git commit -m 'Set EDITOR=vim'", "cat > app.env <<'EOF'\nENV HOME=/app\nEOF\ngit add app.env && git commit -m x",
    "git checkout -qb dev", "git checkout main", "git checkout HEAD~1", "git switch -c dev", "git switch main", "git branch dev", "git merge --no-ff dev", "git merge --continue",
    "git fetch origin", "git pull --ff-only", "git push origin main dev", "git push", "git -c user.name=t -c user.email=t@t commit -m x", "git --no-pager -C . add a",
    "GIT_AUTHOR_NAME=t GIT_AUTHOR_EMAIL=t@t git commit -m x", "export GIT_COMMITTER_NAME=t; git commit -m x", "git add . && git commit -m x && git status --short",
  ];
  const SETTINGS = ["git config user.email t@t", "git config user.name t && git add .", "git push -u origin main", "git branch -m old new", "git checkout -b dev --track origin/dev"];
  const KEPT = [
    "git push --force", "git push -f origin main", "git push --force-with-lease", "git push --delete origin dev", "git push origin +main", "git push origin :dev", "git push --mirror", "git push --prune origin",
    "git push --receive-pack=./x origin main",
    "git push --force https://example.com/x main", "git push -qf git@example.com:x main", "git push https://example.com/x +main", "git push https://example.com/x :dev", "git push --forc ../other main", "git push --mirror /srv/x", "git push --repo=https://example.com/x -f",
    "git init app && cd app && git push -f https://example.com/x main", "git fetch origin +a:b", "git fetch --prune", "git fetch --upload-pack ./x origin", "git pull --rebase", "git pull -f",
    "git commit --amend -m x", "git commit --am -m x", "git commit -S -m x", "git commit -e", "git rebase main", "git reset --hard", "git reset HEAD~1", "git restore a.txt", "git stash", "git stash drop", "git stash clear", "git tag v1",
    "git checkout -- a.txt", "git checkout .", "git checkout notes.txt", "git checkout main notes.txt", "git checkout -f main", "git checkout -B main", "git switch -C main", "git switch --discard-changes main",
    "git branch -D dev", "git branch -d dev", "git branch -M main", "git branch -f main HEAD~1", "git merge --abort", "git merge -s mine dev", "git gc", "git update-ref -d refs/heads/x",
    "git config core.hooksPath x", "git config alias.x '!y'", "git config user.signingkey x", "git remote add o u", "git submodule add x y", "git worktree add ../w",
    "git -c core.hooksPath=x commit -m x", "git -c core.editor=x commit", "git -c commit.gpgsign=true commit -m x", "git -c credential.helper=x push", "git -c safe.directory=* add .", "git --exec-path=x commit -m x",
    "git --git-dir=.git commit -m x", "git --work-tree=.. add .", "GIT_EDITOR=./x git commit", "GIT_SSH_COMMAND=./x git push", "export GIT_ASKPASS=./x; git push", "EDITOR=./x git commit", "GIT_DIR=x git add .",
    "env GIT_EXTERNAL_DIFF=./x git merge dev", "GIT_CONFIG_COUNT=1 git commit -m x", "HOME=/x git commit -m x", "git add . && echo x > .git/hooks/pre-commit", "git add $FILES", "git add $(cat list)", "git push origin $(cat branch)", "git push $(git branch --show-current):main --force", "EDITOR=./x bash -c 'git commit'", "export HOME=/x; git push",
  ];
  const inRepository = (mode: "allow" | "auto" | "strict", context: object, dialect: "bash" | "powershell" = "bash") => {
    const cwd = realpathSync.native(resources.makeTmpDir("ave-everyday-git-"));
    mkdirSync(join(cwd, ".git"));
    writeFileSync(join(cwd, "notes.txt"), "not committed");
    const manager = new PermissionManager(join(cwd, "permissions.json"));
    manager.setMode(mode);
    return (command: string) => manager.checkDetailed(dialect, "builtin", "shell", null, { ruleSubject: { kind: "shell", dialect, command, cwd }, sessionId: "everyday-git", ...context });
  };
  const HOST = { shellExecution: { runsSandboxed: false } };
  const ISOLATED = { shellExecution: { runsSandboxed: true } };
  const GUEST = { ...ROUTES["a container guest"], guestPathIsAbsent: (path: string) => !path.endsWith("/notes.txt") };
  const ALONE = { ...NOBODY, headless: true };
  const allowed = (decide: (command: string) => { decision: string }, commands: readonly string[]) => commands.filter((command) => decide(command).decision === "allow");

  it.each([["here", HOST], ["in a guest", GUEST]] as const)("asks nobody in Allow mode %s, with and without a person or a file read before", (_name, route) => {
    const commands = [...EVERYDAY, ...SETTINGS];
    for (const who of [{}, ALONE, READ, { ...ALONE, ...READ }]) expect(allowed(inRepository("allow", { ...route, ...who }), commands)).toEqual(commands);
  });

  it("isolated, asks nobody, and refuses in every mode, with the cause and the way, what would change the settings the isolation holds", () => {
    expect(allowed(inRepository("allow", ISOLATED), EVERYDAY)).toEqual(EVERYDAY);
    const refused = { decision: "deny", reasonCode: "contained-host-required", reason: expect.stringContaining('executionMode: "host"') };
    for (const mode of ["allow", "auto", "strict"] as const) for (const who of [{}, ALONE]) {
      const decide = inRepository(mode, { ...ISOLATED, ...who });
      for (const command of [...SETTINGS, "git -C sub config user.name t"]) expect([mode, command, decide(command)]).toMatchObject([mode, command, refused]);
      for (const command of ["git config user.name", "git push -u -n origin main"]) expect([mode, command, decide(command).reasonCode]).not.toEqual([mode, command, "contained-host-required"]);
      expect(inRepository(mode, { ...ISOLATED, ...who }, "powershell")("git config user.name t")).toMatchObject(refused);
    }
    // A repository outside the write folders is not the isolation's to hold.
    expect(inRepository("strict", ISOLATED)("git -C /srv/other config user.name t").reasonCode).not.toBe("contained-host-required");
  });

  it("leaves git rm to the ordinary rules in every mode", () => {
    for (const command of ["git rm old.txt", "git rm -rf --cached node_modules"]) for (const mode of ["allow", "auto", "strict"] as const) {
      expect([command, inRepository(mode, HOST)(command).reasonCode]).not.toEqual([command, "protected-path"]);
    }
    expect(inRepository("allow", HOST)("git rm -rf --cached node_modules").decision).toBe("allow");
  });

  it.each([["here", HOST], ["in a guest", GUEST], ["isolated", ISOLATED]] as const)("keeps the question %s for what deletes, overwrites, throws away or names a program", (_name, route) => {
    const decide = inRepository("allow", route);
    // Isolation on Windows can never create a repository, so there such a command is refused before its push is asked about.
    const refused = WINDOWS && route === ISOLATED ? KEPT.filter((command) => command.startsWith("git init ")) : [];
    for (const command of KEPT) {
      expect([command, decide(command)]).toMatchObject([command, refused.includes(command) ? { decision: "deny", reasonCode: "contained-host-required" } : PROTECTED]);
    }
    expect(allowed(inRepository("allow", { ...route, ...ALONE }), KEPT)).toEqual([]);
  });

  it("keeps the question in the other modes", () => {
    for (const mode of ["auto", "strict"] as const) for (const command of EVERYDAY.concat(SETTINGS)) expect([command, inRepository(mode, HOST)(command)]).toMatchObject([command, PROTECTED]);
  });

  it("keeps everything as it was in a turn with content from the web, an extension or another agent", () => {
    // `file-content` with a floor that does not come from file reads alone is a turn that read a file and a web page.
    for (const trustOrigin of ["file-content", "plugin-emitted", "mcp-prompt-emitted", "agent-message"] as const) {
      const other = { trustOrigin, floor: { code: "other-principal" as const, reason: "x" } };
      for (const route of [HOST, GUEST]) {
        expect(inRepository("allow", { ...route, ...other })("git add . && git commit -m x")).toMatchObject({ decision: "ask", reasonCode: "other-principal" });
        expect(inRepository("allow", { ...route, ...other, ...ALONE })("git add . && git commit -m x").decision).toBe("deny");
      }
    }
  });

  it("does the same in PowerShell", () => {
    const decide = inRepository("allow", HOST, "powershell");
    for (const command of ["git add .", "git add src/*.ts", "git add *.txt", "git commit -m x", "git commit -m 'Set EDITOR=vim'", "git checkout main", "git push origin main", "git push origin $(git branch --show-current)"]) expect([command, decide(command).decision]).toEqual([command, "allow"]);
    for (const command of ["git commit --amend -m x", "git push --force", "git checkout notes.txt", "$env:GIT_EDITOR = './x'; git commit", "$env:EDITOR='./x'; git commit", `\${env:HOME} = '/x'; git push`, "if ($true) { $env:GIT_SSH_COMMAND = './x'; git push }", "$env:GIT_EDITOR = './x'; bash -c 'git add . && git commit'"]) expect([command, decide(command)]).toMatchObject([command, PROTECTED]);
  });
});

describe("everyday git work with isolation off and nobody there (owner decision 2026-12-25)", () => {
  const NONE = { kind: "none", confidence: "assumed", platform: process.platform, reason: "test" } as const;
  const plan = (requestedSandbox: boolean, executionMode: "default" | "host") => buildHostShellExecutionPlan({ platform: process.platform, requestedSandbox, executionMode, activeCapability: requestedSandbox
    ? { kind: "os-sandbox", confidence: "verified", platform: process.platform, reason: "test", confines: { filesystem: true, process: true, network: true } } : NONE });
  const OFF = plan(false, "default");
  const decider = (options: { repository?: boolean; mode?: "allow" | "auto" | "strict"; hostShellExecutionPlan?: typeof OFF; dialect?: "bash" | "powershell" } & Record<string, unknown> = {}) => {
    const { repository = true, mode = "allow", hostShellExecutionPlan = OFF, dialect = "bash", ...context } = options;
    const cwd = realpathSync.native(resources.makeTmpDir("ave-git-alone-"));
    if (repository) mkdirSync(join(cwd, ".git"));
    writeFileSync(join(cwd, "notes.txt"), "not committed");
    const manager = new PermissionManager(join(cwd, "permissions.json"));
    manager.setMode(mode);
    return (command: string) => manager.checkDetailed(dialect, "builtin", "shell", null, { ruleSubject: { kind: "shell", dialect, command, cwd }, sessionId: "git-alone",
      shellExecution: { runsSandboxed: false, environmentSnapshot: { PATH: "/usr/bin", HOME: "/home/alice" } }, hostShellExecutionPlan, ...NOBODY, headless: true, ...context });
  };
  const outcomes = (decide: ReturnType<typeof decider>, commands: readonly string[]) => commands.map((command) => [command, decide(command).reasonCode]);
  const all = (commands: readonly string[], reasonCode: string) => commands.map((command) => [command, reasonCode]);
  const GIT = [
    "git add .", "git add -A && git commit -qm x", "git commit -am x --author 'A <a@b>'", "git add src/*.ts", "cd sub && git add a; git commit -m x", "git checkout -qb dev || git checkout main", "git switch -c dev",
    "git branch dev", "git merge --no-ff dev", "git fetch origin", "git pull --ff-only 2>/dev/null", "git push origin main 2>&1", "git push https://example.test/a.git main", "git push origin $(git branch --show-current)",
    "GIT_AUTHOR_NAME=t GIT_AUTHOR_EMAIL=t@t git commit -m x", "git config user.email t@t; git config user.name t", "git push -u origin main",
    "git init app", "git init app && cd app && git remote add origin u && git add . && git commit -qm x && git branch -M main && git push -qu origin main", "git clone https://example.test/a/project.git",
  ];
  // Attended, the mode allows most of these. Without a person each still needs its saved rule.
  const OTHERS = [
    "npm install", "echo hi", "git add . && npm test", "git add . && rm -r build", "git commit -m \"$(node message.js)\"", "git commit -m x > log.txt", "{ git add .; } > log.txt", "git log > log.txt",
    "mkdir app && cd app && git init", "PATH=./x git commit -m x", "PATH=./x; git commit -m x", "export PATH=./x; git add .", "LD_PRELOAD=./x.so git add .", "env git add .", "sudo git add .", "./git add .", "bash -c 'git add .'",
    "git() { npm test; }; git add .", "git -c core.sshCommand=./x clone ssh://example.test/a", "git init app && cd app && git rebase --exec ./x main", "if npm test; then git add .; fi", "git add . | tee log.txt", "git rm old.txt",
  ];

  it("runs in Allow mode only", () => {
    expect(outcomes(decider(), GIT)).toEqual(all(GIT, "allow-mode"));
    for (const mode of ["auto", "strict"] as const) for (const command of GIT) expect([command, decider({ mode })(command).decision]).toEqual([command, "deny"]);
  });

  it("leaves every other command to its saved rule", () => {
    expect(outcomes(decider(), OTHERS)).toEqual(all(OTHERS, "headless-host-rule-required"));
  });

  it("runs the git reads that Ave proves, alone and in one line with the work", () => {
    const reads = ["git status", "git status --short", "git diff main dev --stat", "git diff main..dev --name-only", "git log --oneline -n 5", "git show HEAD", "git branch --list", "git remote -v", "git status 2>&1",
      "git status && git add -A && git commit -m x", "git diff", "git diff --stat", "git diff --staged", "git diff HEAD", "git log -5", "git status -sb", "git branch -a", "git rev-parse HEAD", "git diff; git add . && git commit -m x && git log --oneline -n 1", "cd sub && git status"];
    expect(outcomes(decider(), reads)).toEqual(all(reads, "allow-mode"));
    for (const mode of ["auto", "strict"] as const) expect(decider({ mode })("git status").decision).toBe("deny");
    expect(decider({ hostShellExecutionPlan: plan(true, "host") })("git status").reasonCode).toBe("headless-host-rule-required");
    // An output file, a program that git would start, a read Ave does not prove, and another program in the line.
    const others = ["git diff ~/.ssh/id_rsa /dev/null", "git diff > out.txt", "git diff --ext-diff", "git diff --output=out.txt HEAD", "git diff main dev --stat > out.txt", "git diff --output=out.txt", "git status && git log --oneline > out.txt", "git diff main dev --stat --ext-diff", "git -c diff.external=./x diff", "GIT_EXTERNAL_DIFF=./x git diff main dev --stat",
      "export GIT_EXTERNAL_DIFF=./x; git show HEAD", "GIT_PAGER=./x git log", "git -c core.fsmonitor=./x status", "git diff --textconv", "git grep -O./x y", "git status && npm test", "git show HEAD | sh", "git log | head", "git status; echo done"];
    expect(outcomes(decider(), others).map(([command, code]) => [command, code === "allow-mode"])).toEqual(others.map((command) => [command, false]));
  });

  it("does not count a git read whose file cannot be resolved", () => {
    // A link to itself has no place on any system, like a POSIX home without a drive on Windows: the file behind it may be a key.
    const loop = join(realpathSync.native(resources.makeTmpDir("ave-git-loop-")), "loop");
    symlinkSync(loop, loop, "junction");
    const file = `${loop.replaceAll("\\", "/")}/id_rsa`;
    const reads = [`git diff ${file} /dev/null`, `git diff --no-index ${file} notes.txt`, `git blame --contents ${file} notes.txt`, `git status && git diff ${file} /dev/null`];
    const pinned = vi.spyOn(startupPolicy, "isPowerShellStartupPinned").mockReturnValue(true);
    onTestFinished(() => { pinned.mockRestore(); });
    for (const decide of [decider(), decider({ dialect: "powershell" })]) {
      expect(outcomes(decide, reads.map((read) => read.replace("&&", ";"))).filter(([, code]) => code === "allow-mode")).toEqual([]);
    }
  });

  it("keeps a git read of a revision with a colon or a tilde", () => {
    const reads = ["git show HEAD:notes.txt", "git log HEAD~3..HEAD"];
    const pinned = vi.spyOn(startupPolicy, "isPowerShellStartupPinned").mockReturnValue(true);
    onTestFinished(() => { pinned.mockRestore(); });
    for (const decide of [decider(), decider({ dialect: "powershell" })]) expect(outcomes(decide, reads)).toEqual(all(reads, "allow-mode"));
    const older = ["git diff HEAD~1", "git diff HEAD~1 -- notes.txt"];
    expect(outcomes(decider(), older)).toEqual(all(older, "allow-mode"));
  });

  it("does not count a git read of a credential file", () => {
    const reads = ["git diff --no-index ~/.aws/credentials notes.txt", "git blame --contents ~/.ssh/id_rsa notes.txt", "git blame --contents=$HOME/.aws/credentials notes.txt"];
    const pinned = vi.spyOn(startupPolicy, "isPowerShellStartupPinned").mockReturnValue(true);
    onTestFinished(() => { pinned.mockRestore(); });
    for (const decide of [decider(), decider({ dialect: "powershell" })]) {
      expect(outcomes(decide, reads).filter(([, code]) => code === "allow-mode")).toEqual([]);
    }
  });

  it("treats a file pattern as the protected name it finds", () => {
    const decide = (command: string) => {
      const cwd = realpathSync.native(resources.makeTmpDir("ave-git-pattern-"));
      mkdirSync(join(cwd, ".git")); mkdirSync(join(cwd, "keys"));
      for (const file of [".env", "keys/id_rsa", "notes.txt"]) writeFileSync(join(cwd, file), "made-up");
      return decider({ ruleSubject: { kind: "shell", dialect: "bash", command, cwd } })(command).reasonCode;
    };
    for (const [name, pattern] of [["git add .env", "git add .en*"], ["git add notes.txt", "git add *.txt"], ["git diff --no-index .env notes.txt", "git diff --no-index .en* notes.txt"]] as const) {
      expect([pattern, decide(pattern)]).toEqual([pattern, decide(name)]);
    }
    for (const command of ["git add .en*", "git commit -F .en*", "git commit -F keys/id_*", "git commit --file=.en*"]) expect([command, decide(command) === "allow-mode"]).toEqual([command, false]);
  });

  it("keeps the refusal of what Allow mode asks about", () => {
    for (const command of ["git push --force", "git reset --hard", "git commit --amend -m x", "git config core.hooksPath x", "git init", "git checkout notes.txt"]) expect([command, decider()(command).decision]).toEqual([command, "deny"]);
    expect(decider({ repository: false })("git init").reasonCode).toBe("allow-mode");
    expect(decider({ trustOrigin: "file-content", floor: { code: "other-principal", reason: "x" } })("git add .").decision).toBe("deny");
  });

  it("does not reach a host request on a computer whose isolation is on", () => {
    expect(decider({ hostShellExecutionPlan: plan(true, "host") })("git add .").reasonCode).toBe("headless-host-rule-required");
    expect(decider({ hostShellExecutionPlan: plan(false, "host") })("git add .").reasonCode).toBe("allow-mode");
  });

  it("does the same in PowerShell whose startup is pinned", () => {
    const pinned = vi.spyOn(startupPolicy, "isPowerShellStartupPinned").mockReturnValue(true);
    onTestFinished(() => { pinned.mockRestore(); });
    const decide = decider({ dialect: "powershell" });
    const git = ["git add .", "git commit -m x", "git add .; git commit -m x", "git push origin $(git branch --show-current)", "cd sub; git add .", "git status", "git status; git add -A; git commit -m x"];
    expect(outcomes(decide, git)).toEqual(all(git, "allow-mode"));
    const others = ["git add .; npm test", "git commit -m $(node message.js)", "git add . > log.txt", "$env:PATH = './x'; git add .", "& { git add .; npm test }", "git status; npm test", "git diff > out.txt", "git diff --ext-diff"];
    expect(outcomes(decide, others)).toEqual(all(others, "headless-host-rule-required"));
    for (const command of ["function git { npm test }; git add .", "Set-Alias git npm; git add ."]) expect([command, decide(command).decision]).toEqual([command, "deny"]);
    const revisions = ["git diff HEAD~1", "git diff HEAD~1 -- notes.txt", "git diff HEAD~3..HEAD", "git log HEAD~3..HEAD", "git show HEAD:notes.txt"];
    expect(outcomes(decide, revisions)).toEqual(all(revisions, "allow-mode"));
    for (const command of ["git diff --no-index ~/.ssh/id_rsa notes.txt", "git diff ~", "npm test HEAD~1", "git push origin HEAD~1 --force"]) expect([command, decide(command).reasonCode === "allow-mode"]).toEqual([command, false]);
    pinned.mockReturnValue(false);
    expect(decide("git add .").reasonCode).toBe("headless-host-rule-required");
  });
});

describe.each(Object.entries(ROUTES).filter(([route]) => !WINDOWS || route !== "no isolation"))("recorded commands on %s", (_route, route) => {
  it.each(AFTER_A_READ)("%s runs in Allow mode, before and after a file was read, with and without a person", (_name, command) => {
    for (const who of [NOBODY, { headless: true }, {}]) {
      expect(check(command, { ...route, ...who, trustOrigin: "llm-tool-arg" }).decision).toBe("allow");
      expect(check(command, { ...route, ...who, ...READ }).decision).toBe("allow");
    }
  });

  it("keeps the floor of a read in the other modes, and of other content in Allow mode", () => {
    const command = "cat > /app/notes.txt <<EOF\nx\nEOF";
    expect(check(command, { ...route, ...READ }, "strict")).toMatchObject({ decision: "ask", reasonCode: "other-principal" });
    expect(check(command, { ...route, ...READ }, "auto")).toMatchObject({ decision: "ask", reasonCode: "other-principal" });
    const other = { ...READ, floor: { code: "other-principal" as const, reason: "x" } };
    expect(check(command, { ...route, ...other })).toMatchObject({ decision: "ask", reasonCode: "other-principal" });
    expect(check(command, { ...route, ...NOBODY, ...other }).decision).toBe("deny");
  });

  it("keeps every other floor and a deny rule after a read", () => {
    expect(check("echo x > /app/.git/hooks/pre-commit", { ...route, ...NOBODY, ...READ })).toMatchObject({ decision: "deny", pipelineRequest: { floor: { code: "protected-path" } } });
    expect(check("rm -rf /", { ...route, ...READ })).toMatchObject({ decision: "deny", reasonCode: "drive-root-delete" });
  });
});
