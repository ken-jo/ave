import { spawnSync } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { describe, expect, it, vi } from "vitest";
import { sessionStorePath } from "../../shared/session-store-path.js";
import { TOOL_TIMEOUT_POLICY } from "../../shared/tool-timeout-policy.js";
import { shellPolicyModel } from "../../tools/mxc-shell-launch.js";
import { getBuiltinShellReadPolicy, getDefaultSensitiveWriteDenyEntries, getProtectedReadDenyFloor } from "../os-sandbox.js";
import { buildSeatbeltShellRequest } from "../mxc-macos.js";
import { enclosingGitMetadataRows } from "../enclosing-repository-policy.js";
import { buildSeatbeltSandboxWritePolicy } from "../sandbox-write-policy.js";
import { posixPolicyLookups, rankPosixContainerRows, singleReadPosixLookups, type PosixPolicyLookups } from "../mxc-posix.js";
import { buildPolicyModel, policyFloorRow, policyGrantRow, type PolicyModel, type PolicyRow } from "../policy-model.js";
import { _seatbeltDenyGlobForTest, buildSeatbeltHolderProfile, buildSeatbeltShellProfile, isSeatbeltProfileTooLarge, seatbeltProfileAllowsOnlyProxyIpEgress, rankSeatbeltPolicy, splitSeatbeltPolicyRows } from "../seatbelt-profile.js";

const lookups: PosixPolicyLookups = {
  home: "/users/example", foldsCase: true, canonical: path => path,
  exists: () => true, children: () => [], readable: () => true, directoryIdentity: () => undefined,
};

function fixture(paths = lookups) {
  const model = buildPolicyModel({
    userGrants: [], extensionManifests: [],
    floors: [
      policyFloorRow("/private/etc/hosts", "denied", "secrets", true),
      policyFloorRow("/vault", "denied", "read-boundary", true),
      policyFloorRow("/workspace/secret", "denied", "user-deny", true),
      policyFloorRow("/workspace/.ave/commands", "ro", "protected-name", true),
      policyFloorRow("/vault/open/**/*.key", "denied", "read-boundary", false),
    ],
    launchGrants: [
      policyGrantRow("/workspace", "rw", "launch-grant", true),
      policyGrantRow("/vault/open", "ro", "launch-grant", true),
    ],
  });
  const grants = rankPosixContainerRows(splitSeatbeltPolicyRows(model).literalModel, "seatbelt", paths);
  return { model, grants, lookups: paths, unixSocketRoots: [], proxyPort: 9000 };
}

function enclosingProfile(root: string, project: string, common: string, paths: PosixPolicyLookups) {
  const marker = `${root}/.git`;
  const carrier = `${common}/worktrees`;
  const gitdir = `${carrier}/active`;
  const hook = `${project}/.githooks`;
  const rows = enclosingGitMetadataRows(gitdir, common, [hook]);
  const movementPins = [marker, common, carrier, gitdir];
  const enclosingRepository = { root, marker, markerFile: true, common, gitdir, rows, movementPins, verify() {} };
  const model = buildPolicyModel({ userGrants: [], extensionManifests: [], floors: [], launchGrants: [
    policyGrantRow(root, "ro", "launch-grant", true),
    ...[project, ...rows.writableRoots].map(path => policyGrantRow(path, "rw", "launch-grant", true)),
  ] });
  const { request } = buildSeatbeltShellRequest({ model, lookups: paths, cwd: project, commandLine: "true",
    env: {}, timeoutMs: 5000, proxyUrl: "http://127.0.0.1:9000", enclosingRepository });
  return { profile: request.seatbelt.profileOverride, rows, movementPins, marker, carrier, gitdir, hook };
}

describe("Seatbelt shell profile", () => {
  it("preserves the baseline profile bytes without the overlay", () => {
    const profile = buildSeatbeltShellProfile(fixture());
    expect(profile).toBe(readFileSync(new URL("./fixtures/seatbelt-shell-baseline.txt", import.meta.url), "utf8"));
  });

  it("names many open Git stores in a few regular expressions", () => {
    const path = "/workspace/repo/.git/modules";
    const openStores = Array.from({ length: 100 }, (_, index) => `${path}/lib.${index}`);
    const profile = buildSeatbeltShellProfile({ ...fixture(), closedGitContainers: [{ path, openStores }, { path: `${path}/lib.0/modules`, openStores: [] }] });
    const closed = profile.split("\n").find(line => line.includes(`(require-all (subpath "${path}")`));
    expect(closed).toContain(`(require-not (regex #"^/workspace/repo/\\.git/modules/(lib\\.0|lib\\.1|`);
    expect(closed).toContain(`(subpath "${path}/lib.0/modules")`);
    expect(profile.match(/lib\\\.50\b/gu)).toHaveLength(2);
    expect(profile.match(/\(regex #"\^\/workspace\/repo\/\\\.git\/modules\//gu)?.length).toBeLessThanOrEqual(6);
  });

  it("names the entries of one folder in one expression that covers exactly those entries", () => {
    const names = [...Array.from({ length: 40 }, (_, index) => `.name.${index}`), "a+b (c)", "x[1]{2}", "$h^m|n"];
    const model = buildPolicyModel({
      floors: [...names, "caf\u00e9"].map(name => policyFloorRow(`/workspace/${name}`, "denied", "secrets", true)),
      userGrants: [], extensionManifests: [], launchGrants: [policyGrantRow("/workspace", "rw", "launch-grant", true)],
    });
    const denies = (foldsCase: boolean): string => {
      const host = { ...lookups, foldsCase };
      const profile = buildSeatbeltShellProfile({ model, grants: rankSeatbeltPolicy(model, host), lookups: host, unixSocketRoots: [], proxyPort: 9000 });
      return profile.split("\n").find(line => line.startsWith("(deny file-read* ")) ?? "";
    };
    const grouped = denies(true);
    expect(grouped.match(/\((?:subpath|literal|regex) /gu)?.length).toBe(2);
    expect(grouped).toContain('(subpath "/workspace/caf\u00e9")');
    const covers = new RegExp(/\(regex #"([^"]+)"\)/u.exec(grouped)?.[1] ?? "$^");
    for (const name of names) for (const [path, covered] of [[name, true], [`${name}/in/side`, true], [`${name}x`, false], [`x${name}`, false], [`in/${name}`, false]] as const) {
      expect(covers.test(`/workspace/${path}`), path).toBe(covered);
    }
    expect(denies(false).match(/\(subpath /gu)?.length).toBe(names.length + 1);
  });

  it.each([true, false])("keeps a case-distinct carrier sibling read-only when present is %s", present => {
    const root = "/workspace/repo";
    const common = `${root}/.git`;
    const carrier = `${common}/worktrees`;
    const sibling = `${carrier}/ACTIVE`;
    const { profile } = enclosingProfile(root, `${root}/project`, common, {
      ...lookups, foldsCase: false, exists: path => path !== sibling || present,
      children: path => path === carrier ? ["active", ...(present ? ["ACTIVE"] : [])] : [],
    });
    const rule = profile.split("\n").find(line => line.includes(`(require-all (subpath "${carrier}")`));
    expect(rule).toContain(`(require-all (subpath "${carrier}") (require-not (subpath "${carrier}/active")))`);
    expect(rule).not.toMatch(/\(require-not \(regex|\(require-not \(subpath "[^"]*\/ACTIVE"/u);
  });
  it.each([true, false])("lowers every shared metadata control with existing entries set to %s", (present) => {
    const root = "/workspace/repo";
    const project = `${root}/project`;
    const common = "/workspace/primary/.git";
    const carrier = `${common}/worktrees`;
    const active = `${carrier}/active`;
    const result = enclosingProfile(root, project, common, { ...lookups,
      exists: path => ![...enclosingGitMetadataRows(active, common, [`${project}/.githooks`]).controls.map(row => row.path),
        `${carrier}/inactive`].includes(path) || present });
    const writeDenies = result.profile.split("\n").find(line => line.startsWith("(deny file-write* ")
      && line.includes(`"${result.hook}"`));
    expect(writeDenies).toBeDefined();
    for (const { path, extent } of result.rows.controls) {
      expect(writeDenies).toContain(`(${extent === "literal" ? "literal" : "subpath"} "${path}")`);
    }
    for (const path of result.rows.fileSlots) expect(writeDenies).not.toContain(`(literal "${path}")`);
    expect(writeDenies).toContain(`(require-all (subpath "${carrier}") (require-not (subpath "${active}"))`);
    expect(writeDenies).toContain(`(literal "${result.marker}")`);
    const moves = result.profile.split("\n").find(line => line.startsWith("(deny file-write-unlink file-write-create "));
    for (const path of result.movementPins) expect(moves).toContain(`(literal "${path}")`);
  });

  it.runIf(process.platform === "darwin" && process.env.AVE_REQUIRE_SANDBOX_CASES === "1")(
    "enforces linked-worktree controls and rename destinations in the kernel", () => {
      const scratch = realpathSync.native(mkdtempSync(join(tmpdir(), "enclosing-seatbelt-")));
      try {
        const root = join(scratch, "repo");
        const project = join(root, "project");
        const common = join(scratch, "primary", ".git");
        const active = join(common, "worktrees", "active");
        const inactive = join(common, "worktrees", "inactive");
        const distinct = join(common, "worktrees", "ACTIVE");
        const vacantDistinct = join(common, "worktrees", "ActIVE");
        const hooks = join(project, ".githooks");
        const config = join(common, "config");
        const head = join(active, "HEAD");
        const sibling = join(root, "sibling");
        const marker = join(root, ".git");
        for (const directory of [project, active, inactive, hooks]) mkdirSync(directory, { recursive: true });
        for (const file of [config, head, sibling, marker, join(inactive, "HEAD"), join(hooks, "pre-commit")]) {
          writeFileSync(file, "original");
        }
        const caseSensitive = !existsSync(distinct);
        if (caseSensitive) {
          mkdirSync(distinct);
          writeFileSync(join(distinct, "HEAD"), "original");
        }
        const { profile } = enclosingProfile(root, project, common, posixPolicyLookups(scratch, false));
        const script = [
          'test "$(/bin/cat "$1")" = original || exit 11',
          'printf staged > "$2.lock" && /bin/mv -f "$2.lock" "$2" || exit 12',
          'printf source > "$3" || exit 13',
          'if [ "$4" != "-" ] && /bin/mkdir "$4"; then exit 16; fi',
          'shift 4',
          'for target do',
          '  if (printf changed > "$target"); then exit 14; fi',
          '  if /bin/mv -f ./stage "$target"; then exit 15; fi',
          'done',
        ].join("\n");
        const native = spawnSync("/usr/bin/sandbox-exec", ["-p", profile, "/bin/sh", "-c", script, "probe",
          sibling, head, join(project, "stage"), caseSensitive ? vacantDistinct : "-", config, `${config}.lock`, marker,
          join(hooks, "pre-commit"), join(hooks, "new-hook"), join(inactive, "HEAD"),
          join(common, "worktrees", "future"), sibling, ...(caseSensitive ? [join(distinct, "HEAD")] : [])],
        { cwd: project, encoding: "utf8", timeout: 15_000 });
        expect(native.status, native.stderr).toBe(0);
        expect(readFileSync(head, "utf8")).toBe("staged");
        expect(readFileSync(config, "utf8")).toBe("original");
        expect(existsSync(`${config}.lock`)).toBe(false);
        if (caseSensitive) {
          expect(readFileSync(join(distinct, "HEAD"), "utf8")).toBe("original");
          expect(existsSync(vacantDistinct)).toBe(false);
        }
      } finally {
        rmSync(scratch, { recursive: true, force: true });
      }
    });
  it("adds bind and inbound rules while keeping IP egress on the invocation proxy", () => {
    const input = fixture();
    const off = buildSeatbeltShellProfile(input);
    const on = buildSeatbeltShellProfile({ ...input, allowLocalPorts: true });
    expect(buildSeatbeltShellProfile({ ...input, allowLocalPorts: false })).toBe(off);
    expect(seatbeltProfileAllowsOnlyProxyIpEgress(off, input.proxyPort)).toBe(true);
    expect(on).toBe(`${off}(allow network-bind network-inbound (local ip "*:*"))\n`);
  });

  it.runIf(process.platform === "darwin")("enforces local port rules in the kernel for IPv4 and IPv6 TCP and UDP", () => {
    const input = fixture();
    const probe = `
use Socket qw(:DEFAULT pack_sockaddr_in6);
use Errno qw(EPERM EACCES);
my ($port, $ipv6, $udp) = @ARGV;
my $family = $ipv6 ? AF_INET6 : AF_INET;
socket(my $sock, $family, $udp ? SOCK_DGRAM : SOCK_STREAM, 0) or exit 9;
my $addr = $ipv6 ? pack_sockaddr_in6($port, chr(0) x 16) : pack_sockaddr_in($port, INADDR_ANY);
bind($sock, $addr) or exit(($! == EPERM || $! == EACCES) ? 1 : 9);
listen($sock, 1) or exit 9 if !$udp;
exit 0;
`;
    for (const allowLocalPorts of [false, true]) {
      const profile = buildSeatbeltShellProfile({ ...input, allowLocalPorts });
      for (const ipv6 of [0, 1]) {
        for (const udp of [0, 1]) {
          const result = spawnSync("/usr/bin/sandbox-exec", ["-p", profile, "/usr/bin/perl", "-e", probe,
            "--", "0", String(ipv6), String(udp)], { encoding: "utf8", timeout: 5_000 });
          expect(result.status, `enabled=${allowLocalPorts} ipv6=${ipv6} udp=${udp}: ${result.stderr}`).toBe(allowLocalPorts ? 0 : 1);
        }
      }
    }
  });

  it.each([
    ["/sessions/**/*.key", "^/sessions/(.*/)?[^/]*\\.key(/.*)?$"],
    ["/sessions/**/.env.*", "^/sessions/(.*/)?\\.env\\.[^/]*(/.*)?$"],
    ["/sessions/key?.pem", "^/sessions/key[^/]\\.pem(/.*)?$"],
    ["/sessions/**", "^/sessions(/.*)?$"],
    ["/.config/**/Login Data", "^/\\.config/(.*/)?Login Data(/.*)?$"],
    ["/**/.[gG][iI][tT]/[hH][oO][oO][kK][sS]", "^/(.*/)?\\.[gG][iI][tT]/[hH][oO][oO][kK][sS](/.*)?$"],
  ])("compiles %s with the existing deny semantics", (glob, expected) => {
    expect(_seatbeltDenyGlobForTest(glob, true)).toBe(expected);
  });

  it("renders the pinned baseline, allowances and denies for ranked rows", () => {
    expect(buildSeatbeltShellProfile(fixture())).toMatchInlineSnapshot(`
      "(version 1)
      (deny default)
      (allow process-fork)
      (allow process-exec)
      (allow signal (target same-sandbox))
      (allow sysctl-read)
      (allow mach-lookup
          (global-name "com.apple.system.notification_center")
          (global-name "com.apple.system.logger")
          (global-name "com.apple.distributed_notifications@Uv3")
          (global-name "com.apple.CoreServices.coreservicesd")
          (global-name "com.apple.FSEvents"))
      (allow file-read-metadata)
      (allow file-read-data (literal "/"))
      (allow file-read*
          (subpath "/bin") (subpath "/sbin") (subpath "/usr/bin") (subpath "/usr/sbin")
          (subpath "/usr/lib") (subpath "/usr/libexec") (subpath "/usr/share") (subpath "/System")
          (subpath "/Library") (subpath "/private/var/db/timezone") (subpath "/private/var/db/dyld")
          (subpath "/private/var/select") (subpath "/private/etc"))
      (allow file-read* file-write* (literal "/dev/null") (literal "/dev/zero") (literal "/dev/random") (literal "/dev/urandom"))
      (allow file-read* (subpath "/dev/fd"))
      (allow file-read* file-write* (subpath "/workspace"))
      (allow file-read* (subpath "/vault/open"))
      (allow network-outbound (remote ip "localhost:9000"))
      (deny file-write* (subpath "/workspace/.ave/commands"))
      (deny file-read* file-read-metadata (subpath "/private/etc/hosts"))
      (deny file-read* file-read-metadata file-write* (subpath "/workspace/secret") (require-all (subpath "/vault") (require-not (subpath "/vault/open")) (require-not (literal "/vault"))))
      (deny file-write* file-write-create file-write-unlink (regex #"^/workspace/(\\.[aA][gG][eE][nN][tT][sS]|\\.[aA][vV][eE]/[cC][oO][mM][mM][aA][nN][dD][sS]|\\.[aA][vV][eE]/[hH][oO][oO][kK][sS])(/|$)"))
      (deny file-write-create file-write-unlink (regex #"^/workspace/(\\.[aA][vV][eE])$"))
      (deny file-write-create file-write-unlink (regex #"/\\.[gG][iI][tT](/([mM][oO][dD][uU][lL][eE][sS]|[wW][oO][rR][kK][tT][rR][eE][eE][sS])/[^/]+)*(/([mM][oO][dD][uU][lL][eE][sS]|[wW][oO][rR][kK][tT][rR][eE][eE][sS])|/[oO][bB][jJ][eE][cC][tT][sS](/[iI][nN][fF][oO])?)?$"))
      (deny file-write-unlink (require-all (vnode-type DIRECTORY) (regex #"/\\.[gG][iI][tT](/([mM][oO][dD][uU][lL][eE][sS]|[wW][oO][rR][kK][tT][rR][eE][eE][sS])/[^/]+)*/[mM][oO][dD][uU][lL][eE][sS]/[^/]+/.+$") (require-not (regex #"/\\.[gG][iI][tT](/([mM][oO][dD][uU][lL][eE][sS]|[wW][oO][rR][kK][tT][rR][eE][eE][sS])/[^/]+)*/[mM][oO][dD][uU][lL][eE][sS]/[^/]+/(.+/)?((refs|logs|objects|reftable|rr-cache|lfs)/|(rebase-merge|rebase-apply|sequencer|fsmonitor--daemon|NOTES_MERGE_WORKTREE)(/|$))"))))
      (deny file-write-create file-write-unlink (require-all (regex #"/\\.[gG][iI][tT](/([mM][oO][dD][uU][lL][eE][sS]|[wW][oO][rR][kK][tT][rR][eE][eE][sS])/[^/]+)*/[mM][oO][dD][uU][lL][eE][sS]/[^/]+/(.+/)?[oO][bB][jJ][eE][cC][tT][sS](/[iI][nN][fF][oO])?$") (require-not (regex #"/\\.[gG][iI][tT](/([mM][oO][dD][uU][lL][eE][sS]|[wW][oO][rR][kK][tT][rR][eE][eE][sS])/[^/]+)*/[mM][oO][dD][uU][lL][eE][sS]/[^/]+/(.+/)?(refs|logs)/"))))
      (deny file-write-create file-write-unlink (regex #"/\\.[gG][iI][tT]$"))
      (deny file-write* (with errno EROFS) (require-all (regex #"/\\.[gG][iI][tT]$") (vnode-type REGULAR-FILE)))
      (deny file-write* file-write-create file-write-unlink (regex #"/srt-sock-[^/]*(/|$)"))
      (deny file-read* file-read-metadata file-write* (regex #"^/vault/open/(.*/)?[^/]*\\.key(/.*)?$"))
      (deny file-write-unlink file-write-create (literal "/workspace/.ave") (literal "/workspace") (literal "/vault/open") (literal "/vault"))
      "
    `);
  });

  it("names the allowed operations in its denies and emits all allows before the deny block", () => {
    const profile = buildSeatbeltShellProfile(fixture());
    const topLevel = profile.split("\n").filter(line => /^\((allow|deny) /u.test(line)).slice(1);
    const firstDeny = topLevel.findIndex(line => line.startsWith("(deny "));
    expect(firstDeny).toBeGreaterThan(0);
    expect(topLevel.slice(firstDeny).every(line => line.startsWith("(deny "))).toBe(true);
    for (const input of ['(subpath "/workspace/secret")', '(require-all (subpath "/vault")', '(regex #"^/vault/open/']) {
      expect(topLevel.find(line => line.includes(input))).toMatch(/^\(deny file-read\* file-read-metadata file-write\* \(/u);
    }
    // No rule allows a write there, so the default refusal holds it.
    expect(topLevel.find(line => line.includes('(subpath "/private/etc/hosts")'))).toMatch(/^\(deny file-read\* file-read-metadata \(/u);
    expect(profile).toContain('(require-not (subpath "/vault/open")) (require-not (literal "/vault"))');
    expect(profile).toContain('(deny file-write* (subpath "/workspace/.ave/commands"))');
  });

  it("denies sockets by path as soon as a rule opens them by path, and allows no path socket otherwise", () => {
    const sockets = (profile: string) => profile.split("\n").filter(line => /^\((?:allow|deny) .*(?:unix-socket|network-(?:bind|outbound) \((?!remote ip|local ip))/u.test(line));
    expect(sockets(buildSeatbeltShellProfile({ ...fixture(), unixSocketRoots: [] }))).toEqual([]);
    const opened = buildSeatbeltShellProfile({ ...fixture(), unixSocketRoots: ["/workspace"] });
    for (const input of ['(subpath "/workspace/.ave/commands")', '(subpath "/workspace/secret")', '(regex #"^/vault/open/']) {
      expect(opened.split("\n").find(line => line.startsWith("(deny ") && line.includes(input))).toContain(" file-write* network-bind network-outbound (");
    }
  });

  it("keeps the write deny of every denied folder that meets a write root, in any case spelling", () => {
    const denied = ["/Work", "/work/Repo/closed", "/work/repo", "/dev/x", "/work/repository", "/elsewhere"];
    const profile = buildSeatbeltShellProfile({ ...fixture(), grants: {
      readwrite: ["/work/repo"], readonly: [], denied, chainFolders: [], ungrantedDenies: [],
    } });
    const line = (path: string) => profile.split("\n").filter(rule => rule.startsWith("(deny file-read*") && rule.includes(`(subpath "${path}")`));
    for (const path of denied.slice(0, 4)) expect(line(path), path).toEqual([expect.stringContaining(" file-write* (")]);
    for (const path of denied.slice(4)) expect(line(path), path).toEqual([expect.not.stringContaining("file-write")]);
  });

  it("names create and unlink in no allow but the last one, for an absent repository", () => {
    // A rule that allows an operation by name stands above every later wildcard deny, so the denies may use the wildcard alone.
    const named = (profile: string) => profile.split("\n").filter(line => /^\(allow .*file-write-(?:create|unlink|data)/u.test(line));
    expect(named(buildSeatbeltShellProfile(fixture()))).toEqual([]);
    const profile = buildSeatbeltShellProfile({ ...fixture(), newRepositories: ["/workspace/new/.git"] });
    expect(named(profile)).toEqual([profile.trimEnd().split("\n").at(-1)]);
  });

  // POSIX paths on the real filesystem: a Windows drive path never reaches these lookups.
  it.runIf(process.platform !== "win32")("resolves the ancestors of absent names once per build, with the same results", () => {
    const root = realpathSync(mkdtempSync(join(tmpdir(), "ave-absent-rows-")));
    try {
      mkdirSync(join(root, "real"));
      symlinkSync(join(root, "real"), join(root, "link"));
      const absent = Array.from({ length: 20 }, (_, index) => join(root, "link", "absent", "deep", `name-${index}`));
      const plain = posixPolicyLookups(root, true);
      const expected = absent.map(path => plain.canonical(path));
      expect(expected[0]).toBe(join(root, "real", "absent", "deep", "name-0"));
      const resolve = vi.spyOn(realpathSync, "native");
      const single = singleReadPosixLookups(posixPolicyLookups(root, true));
      try {
        expect(absent.map(path => single.canonical(path))).toEqual(expected);
        // Each name once, and the two absent folders and the link once for all of them.
        expect(resolve).toHaveBeenCalledTimes(absent.length + 3);
      } finally { resolve.mockRestore(); }
      // Nothing outlives a build: the next one sees the folder that appeared.
      mkdirSync(join(root, "real", "absent"));
      symlinkSync(join(root, "real"), join(root, "real", "absent", "deep"));
      expect(singleReadPosixLookups(posixPolicyLookups(root, true)).canonical(join(root, "link", "absent", "deep", "name-0"))).toBe(join(root, "real", "name-0"));
    } finally { rmSync(root, { recursive: true, force: true }); }
  });

  it("pins an alternate-case carrier on a case-sensitive volume", () => {
    const profile = buildSeatbeltShellProfile(fixture({ ...lookups, foldsCase: false }));
    expect(profile).toContain('(deny file-write-create file-write-unlink (regex #"^/workspace/(\\.[aA][vV][eE])$"))');
    expect(profile).toContain('[cC][oO][mM][mM][aA][nN][dD][sS](/.*)?$');
  });

  it("emits Unix socket allows only for explicitly listed paths", () => {
    expect(buildSeatbeltShellProfile(fixture())).not.toContain("unix-socket");
    const profile = buildSeatbeltShellProfile({ ...fixture(), unixSocketRoots: ["/test/socket-root"] });
    expect(profile).toContain('(allow network-bind (local unix-socket (subpath "/test/socket-root")))\n');
    expect(profile).toContain('(allow network-outbound (remote unix-socket (subpath "/test/socket-root")))\n');
  });

  it.each([
    ["/unsafe\0path", "profile-control-character"],
    ["/unsafe\ud800path", "profile-control-character"],
    [`/${"é".repeat(500)}`, "profile-string-too-long"],
    ["/com.microsoft.mxc.run.reserved", "profile-reserved-name"],
  ])("refuses invalid profile strings with a named reason", (path, code) => {
    expect(() => buildSeatbeltShellProfile({ ...fixture(), unixSocketRoots: [path] }))
      .toThrow(expect.objectContaining({ code }));
  });

  it("partitions the model itself and refuses a pattern grant", () => {
    const model = buildPolicyModel({
      userGrants: [], extensionManifests: [], floors: [],
      launchGrants: [policyGrantRow("/workspace/*", "ro", "launch-grant", false)],
    });
    expect(() => buildSeatbeltShellProfile({ ...fixture(), model }))
      .toThrow(expect.objectContaining({ code: "pattern-row" }));
  });
  it("keeps marked metacharacters literal and refuses an undecidable user class", () => {
    const literal = policyFloorRow("/sessions/[archive]", "denied", "read-boundary", true);
    const pattern = policyFloorRow("/sessions/[a-z].key", "denied", "user-deny", false);
    const model = buildPolicyModel({ floors: [literal, pattern], launchGrants: [], userGrants: [], extensionManifests: [] });
    expect(splitSeatbeltPolicyRows(model)).toEqual({ literalModel: { rows: [literal] }, patternRows: [pattern] });
    expect(() => buildSeatbeltShellProfile({ ...fixture(), model }))
      .toThrow(expect.objectContaining({ code: "pattern-undecidable" }));
  });
  it.each([true, false])("refuses a row whose reason the model does not know (literal %s), before it can read as a grant", (literal) => {
    const unknown = { path: "/workspace", literal, access: "rw", reason: "plugin-grant" } as unknown as PolicyRow;
    const model = { rows: [unknown] } as unknown as PolicyModel;
    expect(() => splitSeatbeltPolicyRows(model)).toThrow(expect.objectContaining({ code: "unknown-row" }));
    expect(() => buildSeatbeltShellProfile({ ...fixture(), model })).toThrow(expect.objectContaining({ code: "unknown-row" }));
  });
  it("still accepts every known grant and floor reason", () => {
    const rows: PolicyRow[] = [
      ...(["user-grant", "extension-manifest", "launch-grant"] as const).map(reason => policyGrantRow(`/g/${reason}`, "ro", reason, true)),
      policyGrantRow("/g/pierce", "ro", "floor-pierce", true),
      ...(["secrets", "ave-home", "read-boundary", "protected-name", "user-deny"] as const)
        .map(reason => policyFloorRow(`/f/${reason}`, "denied", reason, true)),
      policyFloorRow("/f/required", "ro", "required-write-deny", true),
    ];
    expect(splitSeatbeltPolicyRows({ rows } as unknown as PolicyModel).literalModel.rows).toEqual(rows);
  });
});

describe("Seatbelt structural IP egress evidence", () => {
  const built = (unixSocketRoots: string[] = []) => buildSeatbeltShellProfile({ ...fixture(), unixSocketRoots });

  it("holds for the profile the builder writes, with or without Unix-socket roots", () => {
    expect(seatbeltProfileAllowsOnlyProxyIpEgress(built(), 9000)).toBe(true);
    expect(seatbeltProfileAllowsOnlyProxyIpEgress(built(["/test/socket-root"]), 9000)).toBe(true);
  });

  it("judges the rules, not the text: a rule's words inside a path literal open nothing", () => {
    const quoted = `${built()}\n(allow file-read* (literal "/x (allow network* (remote ip \\"*:*\\"))"))`;
    expect(seatbeltProfileAllowsOnlyProxyIpEgress(quoted, 9000)).toBe(true);
  });

  it.each([
    ["another proxy port", (profile: string) => profile, 9001],
    ["a second IP allow", (profile: string) => `${profile}\n(allow network* (remote ip "*:*"))`, 9000],
    ["an IP allow split across lines", (profile: string) => `${profile}\n(allow network-outbound\n    (remote ip "*:*"))`, 9000],
    ["an unfiltered network allow", (profile: string) => `${profile}\n(allow network-outbound)`, 9000],
    ["a TCP filter", (profile: string) => `${profile}\n(allow network-outbound (remote tcp "*:443"))`, 9000],
    ["the proxy filter beside another one", (profile: string) =>
      profile.replace('(allow network-outbound (remote ip "localhost:9000"))', '(allow network-outbound (remote ip "localhost:9000") (remote ip "*:*"))'), 9000],
    ["an allow default", (profile: string) => `${profile}\n(allow default)`, 9000],
    ["no default deny", (profile: string) => profile.replace("(deny default)", ""), 9000],
    ["no proxy allow", (profile: string) => profile.replace('(allow network-outbound (remote ip "localhost:9000"))', ""), 9000],
    ["two proxy allows", (profile: string) => `${profile}\n(allow network-outbound (remote ip "localhost:9000"))`, 9000],
    ["an unbalanced form", (profile: string) => `${profile}\n(allow network-outbound (remote ip "*:*")`, 9000],
    ["an unterminated string", (profile: string) => `${profile}\n(allow file-read* (literal "/x))`, 9000],
    ["an allow nested in another form", (profile: string) => `${profile}\n(if #t (allow network* (remote ip "*:*")))`, 9000],
    ["an import", (profile: string) => `${profile}\n(import "system.sb")`, 9000],
    ["a top-level atom", (profile: string) => `${profile}\nallow`, 9000],
    ["a Unix-socket filter with an IP third item", (profile: string) =>
      `${profile}\n(allow network-outbound (remote unix-socket (remote ip "*:*")))`, 9000],
    ["a Unix-socket filter with a bare third item", (profile: string) => `${profile}\n(allow network-outbound (remote unix-socket any))`, 9000],
  ])("does not hold with %s", (_name, edit, port) => {
    expect(seatbeltProfileAllowsOnlyProxyIpEgress(edit(built()), port)).toBe(false);
  });
});

describe("Seatbelt shell and holder profile size", () => {
  const labels = { holder: "dev.ave.holder.i0.b0.h1", boot: "dev.ave.holder.i0.b0.all", instance: "dev.ave.holder.i0.any" };
  const withDenies = (count: number) => {
    const model = buildPolicyModel({
      userGrants: [], extensionManifests: [],
      floors: Array.from({ length: count }, (_, index) => policyFloorRow(`/vault/folder-${String(index).padStart(5, "0")}/with/some/depth`, "denied", "secrets", true)),
      launchGrants: [policyGrantRow("/workspace", "rw", "launch-grant", true)],
    });
    const grants = rankPosixContainerRows(splitSeatbeltPolicyRows(model).literalModel, "seatbelt", lookups);
    return { model, grants, lookups, unixSocketRoots: [], proxyPort: null, labels };
  };

  it("builds a profile within the bound and refuses one past it by name, before the kernel compiles it", () => {
    expect(Buffer.byteLength(buildSeatbeltHolderProfile(withDenies(100)))).toBeLessThan(128 * 1024);
    expect(() => buildSeatbeltHolderProfile(withDenies(3_000))).toThrow(expect.objectContaining({ code: "profile-string-too-long" }));
  });

  it("bounds a shell profile the same way: a policy within the bound builds, one past it is refused by name", () => {
    const shell = (count: number) => ({ ...withDenies(count), proxyPort: 4100 });
    expect(Buffer.byteLength(buildSeatbeltShellProfile(shell(100)))).toBeLessThan(128 * 1024);
    expect(() => buildSeatbeltShellProfile(shell(3_000))).toThrow(expect.objectContaining({ code: "profile-string-too-long", message: expect.stringContaining("shell") }));
  });

  it("names an over-cap profile for the shell's user-facing refusal, and nothing else", () => {
    const shell = (count: number) => ({ ...withDenies(count), proxyPort: 4100 });
    let refusal: unknown;
    try { buildSeatbeltShellProfile(shell(3_000)); } catch (error) { refusal = error; }
    expect(isSeatbeltProfileTooLarge(refusal)).toBe(true);
    let other: unknown;
    try { buildSeatbeltShellProfile({ ...shell(1), proxyPort: 0 }); } catch (error) { other = error; }
    expect(other).toBeDefined();
    expect(isSeatbeltProfileTooLarge(other)).toBe(false);
    expect(isSeatbeltProfileTooLarge(new Error("Container shell profile exceeds the size limit"))).toBe(false);
  });
});

const PROFILE_SHAPES = [
  ["ordinary", false, 0, false, false], ["long home", true, 0, false, false],
  ["saved history", false, 0, true, false], ["long home with siblings", true, 32, false, false],
  ["long UTF-8 workspace", false, 0, false, true],
] as const;

it.runIf(process.platform === "darwin").each(PROFILE_SHAPES)("fits the %s shell policy with room for future rows", async (label, longHome, siblings, history, longWorkspace) => {
  const scratch = realpathSync(mkdtempSync(join("/private/tmp", "profile-measure-")));
  try {
    const fixture = join(scratch, label.replaceAll(" ", "-"));
    const home = join(fixture, `home${longHome ? "-".padEnd(74, "h") : ""}`);
    const profile = history ? join(fixture, "configured-profile") : join(home, ".ave");
    let cwd = join(home, "projects", "sample");
    if (longWorkspace) {
      while (Buffer.byteLength(cwd) < 905) {
        cwd = join(cwd, "가".repeat(Math.min(70, Math.ceil((905 - Buffer.byteLength(cwd)) / 3))));
      }
    }
    const shellHome = join(profile, "sandbox-homes", "issued");
    const sessions = sessionStorePath(profile);
    const tmp = join(fixture, "tmp");
    for (const path of [cwd, sessions, tmp, shellHome]) mkdirSync(path, { recursive: true, mode: 0o700 });
    writeFileSync(join(sessions, "conversation.jsonl"), "history");
    writeFileSync(join(sessions, "sensitive.key"), "secret");
    for (let index = 0; index < siblings; index += 1) {
      mkdirSync(join(home, `sample-neighbor-${index}-${"n".repeat(36)}`));
    }
    for (let index = 0; index < 280; index += 1) {
      mkdirSync(join(fixture, `neighbor-${index}${longWorkspace ? "-".padEnd(32, "n") : ""}`));
    }
    vi.stubEnv("HOME", home);
    vi.stubEnv("AVE_HOME", profile);
    const sensitive = getDefaultSensitiveWriteDenyEntries();
    const mandatory = await buildSeatbeltSandboxWritePolicy([cwd, tmp], undefined, sensitive.map(e => typeof e === "string" ? e : e.path));
    const read = getBuiltinShellReadPolicy([cwd, shellHome], home, shellHome, undefined, "mxc");
    const model = shellPolicyModel({ ...read, allowRead: ["/", ...read.allowRead], allowWrite: mandatory.allowWrite,
      denyWrite: [], protectedFloor: getProtectedReadDenyFloor(),
    }, [...mandatory.literalRows, ...mandatory.patternRows, ...sensitive.map(e =>
      policyFloorRow(typeof e === "string" ? e : e.path, "ro", "protected-name", typeof e !== "string"))]);
    const host = posixPolicyLookups(home, true);
    const lookups = { ...host, children: (path: string, limit: number) => {
      if (path === fixture || path.startsWith(`${fixture}/`)) return host.children(path, limit);
      const prefix = path === "/" ? path : `${path}/`;
      if (!fixture.startsWith(prefix)) return [];
      const [child] = fixture.slice(prefix.length).split("/");
      return child ? [child] : [];
    } };
    const build = buildSeatbeltShellRequest({ commandLine: "true", cwd, timeoutMs: 5000, env: {},
      model, lookups, proxyUrl: "http://127.0.0.1:9000" });
    expect(Buffer.byteLength(build.request.seatbelt.profileOverride)).toBeLessThan(112 * 1024);
    if (process.env.AVE_REQUIRE_SANDBOX_CASES === "1") {
      const probe = [
        'printf "control\n"',
        '/bin/cat "$1" >/dev/null && echo history',
        '! /bin/cat "$2" >/dev/null && echo secret-read-denied',
        'echo control > "$3" && echo ordinary-write',
        '! (echo blocked > "$4") && echo protected-write-denied',
        '! /bin/mkdir "$4" && echo protected-create-denied',
        '! /bin/mv "$3" "$4" && echo protected-rename-denied',
        '! /bin/rm -f "$2" && echo secret-unlink-denied',
      ].join("\n");
      const native = spawnSync("/usr/bin/sandbox-exec", ["-p", build.request.seatbelt.profileOverride, "/bin/sh", "-c",
        probe, "probe", join(sessions, "conversation.jsonl"), join(sessions, "sensitive.key"), join(cwd, "ordinary"), join(cwd, ".agents")],
      { encoding: "utf8", timeout: 30_000 });
      expect(native.status, native.stderr).toBe(0);
      expect(native.stdout.trim().split("\n")).toEqual(["control", "history", "secret-read-denied", "ordinary-write", "protected-write-denied",
        "protected-create-denied", "protected-rename-denied", "secret-unlink-denied"]);
    }
  } finally {
    vi.unstubAllEnvs();
    rmSync(scratch, { recursive: true, force: true });
  }
});

it.runIf(process.platform === "darwin")("encodes physical path filters, pins and regexes by exact bytes", () => {
  const scratch = realpathSync(mkdtempSync(join(tmpdir(), "profile-filename-")));
  try {
    const cwd = join(scratch, 'project\t"\\');
    const held = join(cwd, "control\x01");
    const neighbor = join(cwd, "control1");
    mkdirSync(held, { recursive: true });
    mkdirSync(neighbor);
    const blocked = join(held, "sealed");
    const output = join(neighbor, "ordinary");
    writeFileSync(blocked, "original");
    const model = buildPolicyModel({ userGrants: [], extensionManifests: [],
      launchGrants: [policyGrantRow(cwd, "rw", "launch-grant", true)],
      floors: [policyFloorRow(blocked, "ro", "protected-name", true)],
    });
    const lookups = posixPolicyLookups(scratch, true);
    const { request } = buildSeatbeltShellRequest({ model, lookups, cwd, commandLine: "true", env: {},
      timeoutMs: 5000, proxyUrl: "http://127.0.0.1:9000" });
    const profile = request.seatbelt.profileOverride;
    expect(profile).toContain('project\\x09\\x22\\x5c');
    expect(profile).toContain(`(literal "${cwd.slice(0, -3)}\\x09\\x22\\x5c/control\\x01")`);
    expect(profile).toMatch(/\(regex "\^[^\n]+\\x09\\x22\\x5c\\x5c/u);
    if (process.env.AVE_REQUIRE_SANDBOX_CASES === "1") {
      const probe = [
        'echo written > "$1" || exit 11',
        'test "$(/bin/cat "$1")" = written || exit 12',
        'if (echo changed > "$2"); then exit 13; fi',
        'if /bin/mv "$3" "$3-moved"; then exit 14; fi',
        'if (echo load > "$4"); then exit 15; fi',
      ].join("\n");
      const native = spawnSync("/usr/bin/sandbox-exec", ["-p", profile, "/bin/sh", "-c",
        probe, "probe", output, blocked, held, join(cwd, ".agents")], { encoding: "utf8", timeout: 15_000 });
      expect(native.status, native.stderr).toBe(0);
    }
  } finally {
    rmSync(scratch, { recursive: true, force: true });
  }
});

it.runIf(process.platform === "darwin").each([1, 4])("keeps ordinary writes beside a linked-worktree pointer at depth %i", async depth => {
  const scratch = realpathSync(mkdtempSync(join(tmpdir(), "profile-linked-worktree-")));
  try {
    const source = join(scratch, "source");
    const grant = join(scratch, "grant");
    const cwd = join(grant, ...Array.from({ length: depth }, (_, index) => `level-${index}`));
    mkdirSync(source);
    mkdirSync(dirname(cwd), { recursive: true });
    const git = (...args: string[]) => {
      const result = spawnSync("git", ["-C", source, ...args], {
        encoding: "utf8", timeout: TOOL_TIMEOUT_POLICY.shellDefaultMs,
        env: { ...process.env, GIT_CONFIG_NOSYSTEM: "1", GIT_CONFIG_GLOBAL: "/dev/null" },
      });
      expect(result.status, result.stderr).toBe(0);
    };
    git("init", "--quiet");
    writeFileSync(join(source, "tracked.txt"), "seed");
    git("add", "tracked.txt");
    git("-c", "user.name=Fixture", "-c", "user.email=fixture@example.invalid", "commit", "--quiet", "-m", "seed");
    git("worktree", "add", "--quiet", "--detach", cwd, "HEAD");

    const marker = join(cwd, ".git");
    const original = readFileSync(marker);
    const ordinary = join(cwd, "ordinary.txt");
    expect(existsSync(ordinary)).toBe(false);
    const mandatory = await buildSeatbeltSandboxWritePolicy([grant]);
    const model = shellPolicyModel({
      allowWrite: mandatory.allowWrite, allowRead: [cwd], denyWrite: [], denyRead: [], protectedFloor: [],
    }, [...mandatory.literalRows, ...mandatory.patternRows], true);
    const { request, grants } = buildSeatbeltShellRequest({ model, lookups: posixPolicyLookups(scratch, true), cwd,
      commandLine: "true", env: {}, timeoutMs: 5000, proxyUrl: "http://127.0.0.1:9000", routingPins: mandatory.routingPins });
    expect(grants.readwrite).toContain(grant);
    expect(grants.readonly).not.toContain(cwd);
    // The pattern for regular .git files holds the pointer at any depth.
    expect(request.seatbelt.profileOverride).toContain("(vnode-type REGULAR-FILE)");
    if (process.env.AVE_REQUIRE_SANDBOX_CASES === "1") {
      const native = spawnSync("/usr/bin/sandbox-exec", ["-p", request.seatbelt.profileOverride, "/bin/sh", "-c",
        'printf ordinary > "$1" || exit 11; if (printf injected >> "$2"); then exit 12; fi',
        "probe", ordinary, marker], { encoding: "utf8", timeout: 15_000, cwd });
      expect(native.status, native.stderr).toBe(0);
      expect(readFileSync(ordinary, "utf8")).toBe("ordinary");
      expect(readFileSync(marker)).toEqual(original);
    }
  } finally {
    rmSync(scratch, { recursive: true, force: true });
  }
});

it.runIf(process.platform === "darwin")("preserves ordinary writes beside a read carve and the issued home", () => {
  const work = realpathSync(mkdtempSync(join(tmpdir(), "profile-carved-write-")));
  try {
    const state = join(work, "app-state");
    const ownHome = join(state, "homes", "issued");
    const otherHome = join(state, "homes", "other");
    const control = join(work, "settings");
    const withheld = join(work, "future-settings");
    const sibling = join(work, "new-sibling");
    const child = join(work, "project");
    const existing = join(child, "existing");
    for (const root of [ownHome, otherHome, child]) mkdirSync(root, { recursive: true });
    for (const file of [control, existing, join(otherHome, "private")]) writeFileSync(file, "original");
    const model = buildPolicyModel({ userGrants: [], extensionManifests: [],
      launchGrants: [work, ownHome, child].map(path => policyGrantRow(path, "rw", "launch-grant", true)),
      floors: [policyFloorRow(state, "denied", "read-boundary", true),
        ...[control, withheld].map(path => policyFloorRow(path, "ro", "protected-name", true))],
    });
    const lookups = posixPolicyLookups(work, true);
    const { request, grants } = buildSeatbeltShellRequest({ model, lookups, cwd: work, commandLine: "true",
      env: { HOME: ownHome }, timeoutMs: 5000, proxyUrl: "http://127.0.0.1:9000" });
    expect(grants.carvedWrites).toEqual({ roots: [work], readonly: [control, withheld] });
    expect([...grants.readonly, ...grants.readwrite]).not.toContain(work);
    expect(grants.readwrite).toContain(ownHome);
    const profile = request.seatbelt.profileOverride;
    expect(profile).toContain(`(allow file-write* (subpath "${work}"))`);
    expect(profile).toContain(`(require-not (subpath "${ownHome}"))`);
    if (process.env.AVE_REQUIRE_SANDBOX_CASES === "1") {
      const probe = [
        'test "$HOME" = "$1" || exit 10',
        'echo home > "$HOME/local" || exit 11',
        'echo sibling > "$2" || exit 12',
        'echo child > "$3" || exit 13',
        'if (echo changed > "$4"); then exit 14; fi',
        'if /bin/cat "$5"; then exit 15; fi',
        'if (echo changed > "$5"); then exit 16; fi',
        'if /bin/mv "$6" "$6-moved"; then exit 17; fi',
        'if (echo new > "$7"); then exit 18; fi',
      ].join("\n");
      const native = spawnSync("/usr/bin/sandbox-exec", ["-p", profile, "/bin/sh", "-c", probe,
        "probe", ownHome, sibling, existing, control, join(otherHome, "private"), state, withheld],
      { encoding: "utf8", timeout: 15_000, env: { PATH: "/usr/bin:/bin", HOME: ownHome } });
      expect(native.status, native.stderr).toBe(0);
    }
  } finally {
    rmSync(work, { recursive: true, force: true });
  }
});

it.runIf(process.platform === "darwin" && process.geteuid?.() !== 0)("runs beside another user's closed folder in a carved write root", () => {
  const work = realpathSync(mkdtempSync(join(tmpdir(), "profile-closed-child-")));
  const closed = join(work, "closed");
  try {
    const state = join(work, "state");
    const own = join(state, "own");
    mkdirSync(own, { recursive: true });
    mkdirSync(closed);
    chmodSync(closed, 0);
    // The grant inside the denied folder splits the outer one, so each other child becomes a write root of its own.
    const model = buildPolicyModel({ userGrants: [], extensionManifests: [],
      launchGrants: [work, own].map(path => policyGrantRow(path, "rw", "launch-grant", true)), floors: [policyFloorRow(state, "denied", "read-boundary", true)] });
    const build = () => buildSeatbeltShellRequest({ model, lookups: posixPolicyLookups(work, true), cwd: work, commandLine: "true",
      env: {}, timeoutMs: 5000, proxyUrl: "http://127.0.0.1:9000" });
    expect(build).toThrow(expect.objectContaining({ roots: [closed], reason: "filesystem-access" }));
    vi.spyOn(process, "geteuid").mockReturnValue((process.geteuid?.() ?? 0) + 1);
    const { request, grants } = build();
    expect(grants.readwrite).toContain(closed);
    if (process.env.AVE_REQUIRE_SANDBOX_CASES === "1") {
      // The fixture's folder is really this user's, so the probe can open it: the name rules still hold.
      const native = spawnSync("/usr/bin/sandbox-exec", ["-p", request.seatbelt.profileOverride, "/bin/sh", "-c",
        'echo ordinary > "$1/file" || exit 11; chmod 700 "$2" && echo ordinary > "$2/file" || exit 12; if mkdir "$2/.agents"; then exit 13; fi',
        "probe", work, closed], { encoding: "utf8", timeout: 15_000, env: { PATH: "/usr/bin:/bin" } });
      expect(native.status, native.stderr).toBe(0);
    }
  } finally {
    vi.restoreAllMocks();
    chmodSync(closed, 0o700);
    rmSync(work, { recursive: true, force: true });
  }
});
