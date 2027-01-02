// windows-native
// Main-process code launches host programs by absolute path: a literal program name must be absolute, and the sites that launch a variable bare name resolve it through the shared PATH-only resolver.
import { describe, expect, it } from "vitest";
import { readdirSync, readFileSync } from "node:fs";
import { join, relative } from "node:path";

const SRC = join(__dirname, "..");
const RESOLVER = "shared/host-program-path.ts";

function productFiles(dir: string): string[] {
  return readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
    const path = join(dir, entry.name);
    if (entry.isDirectory()) return entry.name === "__tests__" ? [] : productFiles(path);
    return /\.(?:ts|mts|cts|tsx)$/u.test(entry.name) && !/\.(?:test|spec)\.tsx?$/u.test(entry.name) && !entry.name.endsWith(".d.ts") ? [path] : [];
  });
}

const LAUNCH = /(?<![\w$.])(?:(?:childProcess|child_process|cp)\.)?(spawn|spawnSync|execFile|execFileSync|exec|execSync|execFileAsync|spawnProcessSync|execProcessSync|spawnWindowsSync|execWindowsSync|execAsync|spawnManaged|runBoundedProbe|spawnGatedManagedProcess)\(\s*(["'`])((?:(?!\2)[^\\]|\\.)*)\2/gu;
const THIS_LAUNCH = /\bthis\.(spawn)\(\s*(["'`])((?:(?!\2)[^\\]|\\.)*)\2/gu;

function isAbsoluteProgram(program: string): boolean {
  return program.startsWith("/") || /^[A-Za-z]:[\\/]/u.test(program) || program.startsWith("${");
}

function bareLiteralLaunches(files: readonly { path: string; text: string }[]): string[] {
  return files.flatMap(({ path, text }) => [...text.matchAll(LAUNCH), ...text.matchAll(THIS_LAUNCH)]
    .filter((match) => !isAbsoluteProgram(match[3] ?? ""))
    .map((match) => `${path}:${text.slice(0, match.index).split("\n").length} ${match[1]}("${match[3]}")`));
}

// Every file that can launch a program, each reviewed: it names its program absolutely, takes it from an absolute-only source, or resolves it with the shared resolver. A new launch site joins this list only after that review.
const LAUNCH_FILES = [
  "hooks/script-hook-runner.ts",
  "lib/bounded-probe.ts", // Absolute host queries only.
  "lib/shell-resolver.ts",
  "main/acp-subscription-runtime-client.ts",
  "main/acp-subscription-session-client.ts",
  "main/auto-updater.ts",
  "main/browser/browser-capture-stitch-process.ts", // capture stitch child: fixed entry, Node runtime, safe env, managed kill tree
  // browser_execute child without an admissible offline holder only: injected host image on the fixed code-sandbox entry, fixed Node permission flags, safe env
  "main/browser/browser-code-sandbox-process.ts",
  "main/browser/browser-download-files.ts",
  "main/claude-code-authenticity.ts",
  "main/claude-code-conversation-runtime.ts",
  "main/claude-code-subscription-client.ts",
  "main/codex-executable-location.ts",
  "main/codex-native-spawn.ts",
  "main/corp-ca-extract.ts",
  "main/document-engine-system-command.ts",
  "main/editor-command.ts",
  "main/host-api/mapped-drive-root.ts",
  "main/host-runtime-probe.ts",
  "main/managed-child-processes.ts",
  // Starts the app's own runtime on a fixed absolute entry for unconfined local inference; no program is looked up.
  "main/memory-map/inference-child-win32.ts",
  "main/ngrok-tunnel.ts", // The person's own ngrok: absolute program from the resolver, started only by their click.
  "main/process-group-reaper.ts",
  "main/program-search-path.ts", // The account's login shell by absolute path, macOS and Linux only, with a fixed question.
  "main/python-runtime.ts",
  "main/tailnet-cli.ts",
  "main/terminal/pwsh-command.ts", // Host image with the resolved node-pty console-list helper and a PID.
  "main/terminal/shell-process.ts",
  "main/windows-folder-capture.ts", // The same verified absolute classifier path as other folder queries.
  "main/windows-job-launcher.ts",
  "main/posix-core-launch.ts", // Development only. Execute the verified image through the inherited file descriptor.
  "main/windows-paths/path-kind-launcher.ts",
  "main/windows-paths/query-core.ts", // Absolute build-selected image and parents locked through digest verification and spawn.
  "marketplace/git/global-config.ts",
  "marketplace/git/run-git.ts",
  "marketplace/git/ssh-preflight.ts",
  "mcp/mcp-client.ts",
  "observation/libreoffice-process.ts",
  "permissions/confined-child.ts",
  "permissions/holder-label-sweep.ts", // macOS holder sweep: the pinned helper's absolute resource path, no inherited environment
  "permissions/judge/external-judge.ts",
  "permissions/mxc-extension-process.ts",
  "permissions/mxc-linux.ts", // Linux container probe and canary: the hash-pinned launcher under the absolute resource path
  "permissions/mxc-linux-holder-launch.ts", // Linux holder: the hash-pinned launcher's translation, then the system bwrap through the launch gate
  "permissions/mxc-policy-pipe.ts",
  "permissions/mxc-runtime-root.ts",
  "permissions/mxc-shell-supervisor-client.ts", // shell supervisor: injected host image, safe env without loader overrides
  "permissions/mxc-windows.ts",
  "permissions/seatbelt-holder-boot.ts", // macOS holder boot check and watcher: the pinned helper and /bin/sleep by absolute path
  "permissions/seatbelt-holder-launch.ts", // macOS holder chain: /bin/sh launch gate, /usr/bin/sandbox-exec, the admitted command
  "permissions/verified-shell-command.ts",
  "permissions/rules/verified-read-inputs.ts", // Fixed system mount query with an owned environment
  "permissions/windows-extension-job.ts",
  "permissions/windows-process-start-time.ts",
  "permissions/worker-spawn.ts",
  "plugins/installed-entry-fs.ts",
  "plugins/isolation/child-loopback-link.ts",
  "sandbox/linux-container-shell.ts", // Linux shell supervisor: the hash-pinned launcher, proved at boot, under the absolute resource path
  "shared/ave-home-configuration-rename.ts",
  "shared/ave-home-configuration.ts",
  "shared/ave-home.ts",
  "shared/host-git.ts",
  "shared/host-git-probe.ts",
  "shared/sync-process.ts", // Callers pass the program; the four files with a start of their own are listed below.
  "shared/verified-executable.ts",
  "shared/windows-drive-locality.ts",
  "shared/windows-home-boot.ts",
  "shared/windows-home-protection.ts",
  "shared/windows-path-facts.ts",
  "shared/windows-sync-process.ts", // Direct Windows start: absolute programs only, nothing is looked up.
  "tools/grep-search.ts",
  "tools/image-preparation.ts",
  "tools/preview-document-process.ts",
  "tools/shell-tools.ts",
];

const LAUNCH_IMPORT = /import\s+(?!type\b)[^;]*?from\s+["']node:child_process["']|(?:require|import)\(["']node:child_process["']\)|\b(?:spawnManaged|runBoundedProbe|spawnGatedManagedProcess|posix_spawn|spawnProcessSync|execProcessSync|spawnWindowsSync|execWindowsSync)\(/u;

// Node's synchronous starts can hang the Windows UI thread for good while another program reads the window (shared/windows-sync-process.ts).
const NODE_SYNC_START = /\b(?:spawnSync|execFileSync|execSync)\s*\(|import\s+(?!type\b)[^;]*?\b(?:spawnSync|execFileSync|execSync)\b[^;]*?from\s+["'](?:node:)?child_process["']/u;
const NODE_SYNC_FILES = [
  "main/host-runtime-probe.ts", // Headless host only; it has no window.
  "permissions/mxc-runtime-root.ts", // macOS: /bin/ps
  "shared/sync-process.ts", // Not on Windows.
  "shared/verified-executable.ts", // macOS: the ACL helper
];

// Sites whose program is a variable that may be a bare name; each must pass it through the resolver.
const RESOLVED_SITES = [
  "marketplace/git/ssh-preflight.ts",
  "main/tailnet-cli.ts",
  "lib/shell-resolver.ts",
  "mcp/mcp-client.ts",
  "permissions/worker-spawn.ts",
  "main/corp-ca-extract.ts",
  "hooks/script-hook-runner.ts",
  "permissions/confined-child.ts",
];

describe("host program launch source guard", () => {
  const files = productFiles(SRC)
    .map((path) => ({ path: relative(SRC, path).replaceAll("\\", "/"), text: readFileSync(path, "utf8") }))
    .filter(({ path }) => path !== RESOLVER);

  it("B3′ exposes no isolated terminal lane or sandbox wrapper in the PTY source", () => {
    const terminal = files.filter(({ path }) => path.startsWith("main/terminal/") || path === "shared/terminal-session.ts");
    expect(terminal.some(({ path }) => path.endsWith("/pty-manager.ts"))).toBe(true);
    for (const { path, text } of terminal) {
      expect(text, path).not.toMatch(/lane:\s*"agent"|substrate:\s*"os-sandbox"|\b(?:wrapTerminalCommand|wrapWorkerCommand|isShellSandboxActive|cleanupSandboxAfterCommand)\b/u);
    }
  });

  it("reaches the direct Windows start through shared/sync-process.ts only", () => {
    expect(files.filter(({ text }) => text.includes("windows-sync-process.js")).map(({ path }) => path)).toEqual(["shared/sync-process.ts"]);
  });

  it("keeps managed child termination outside the launch boundary", () => {
    const file = files.find(({ path }) => path === "permissions/child-termination.ts");
    expect(file?.text).toContain("terminateChildProcess(child,");
    expect(file?.text).not.toMatch(LAUNCH_IMPORT);
  });

  it.each([
    "ipc/domains/git-marketplace.ts", "marketplace/app/mcp-installer.ts",
    "main/browser/browser-code-sandbox-process.ts", "permissions/mxc-holder-host.ts",
    "main/terminal/pwsh-command.ts",
  ])("%s uses the boot image for both launch and matching policy", site => {
    const file = files.find(({ path }) => path === site);
    expect(file?.text.includes("process.execPath"), site).toBe(false);
    expect(file?.text.includes("hostExecutable()"), site).toBe(true);
  });

  it("finds no literal bare program name in a launch call", () => {
    expect(bareLiteralLaunches(files)).toEqual([]);
  });

  it("flags a planted bare launch and passes an absolute one", () => {
    const planted = [{ path: "planted.ts", text: 'runBoundedProbe("git", [], config); execFile("ssh", ["-G"]);\nspawn(\n  "/usr/bin/ssh", []);\nthis.spawn(`node`, []);\ndb.exec("PRAGMA x");' }];
    expect(bareLiteralLaunches(planted)).toEqual(['planted.ts:1 runBoundedProbe("git")', 'planted.ts:1 execFile("ssh")', 'planted.ts:4 spawn("node")']);
  });

  it("keeps the set of files that can launch a program to the reviewed list", () => {
    expect(files.filter(({ text }) => LAUNCH_IMPORT.test(text)).map(({ path }) => path).sort()).toEqual([...LAUNCH_FILES].sort());
  });

  it("keeps Node's synchronous starts out of the Windows main process", () => {
    expect(files.filter(({ text }) => NODE_SYNC_START.test(text)).map(({ path }) => path).sort()).toEqual(NODE_SYNC_FILES);
    for (const planted of ['import { spawn, spawnSync } from "node:child_process";', "childProcess.execFileSync(helper, [])", "execSync (command)"]) {
      expect(NODE_SYNC_START.test(planted), planted).toBe(true);
    }
  });

  it.each(RESOLVED_SITES)("%s resolves its program through the shared resolver", (site) => {
    const file = files.find(({ path }) => path === site);
    expect(file?.text, site).toMatch(/\b(?:resolveHostProgram|findHostProgram)\(/u);
  });
});
