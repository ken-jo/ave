// Commands an agent sent in runs nobody attended (heredoc bodies shortened), each refused then although the mode was Allow.
import { mkdirSync, realpathSync, symlinkSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { configureHostResources } from "../../main/host-resources.js";
import { PermissionManager } from "../permission-manager.js";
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
const NOBODY = { approvalSurface: "unavailable" as const, ownerUnattended: true };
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
    ["git init app && cd app && git config core.sshCommand ./run", nothing], ["git init app && cd app && git submodule add x y", nothing], ["git init app && git commit -qm x", holding(".")],
    ["cd app && git commit -qm x", holding("app")], ["rm -r app; git init app", holding("app")], ["rm -rf other; git init app", holding("app")],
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
    expect(check("rm -rf /", { ...route, ...READ })).toMatchObject({ decision: "ask", reasonCode: "critical-delete" });
  });
});
