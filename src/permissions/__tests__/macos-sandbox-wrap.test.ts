import { chmodSync, mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync } from "node:fs";
import { DEFAULT_TAILNET_OBSERVER_PORT } from "../../shared/tailnet-observer-config.js";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it, vi } from "vitest";
import { hardenMacSandboxGitMetadata, followNamedEntry, macAppOwnedDirectoryWriteRules, macLinkedNameTargetRules, macWriteRootNameRules } from "../macos-sandbox-wrap.js";
import { parseSandboxWrappedWords, quoteSandboxWrappedWord } from "../sandbox-wrapped-command.js";
import { t } from "../../i18n/index.js";
import { reserveTailnetListenerPort } from "../../shared/tailnet-listener-port.js";

function wrap(profile = "(version 1)\n(allow default)", command = "printf 'safe ! $HOME'\n") {
  return {
    argv: ["/bin/bash", "-c", ["env", "LABEL=owner's value", "/usr/bin/sandbox-exec", "-p", profile, "/bin/bash", "-c", command].map(quoteSandboxWrappedWord).join(" ")],
    env: { LABEL: "inherited" },
    cleanup: () => undefined,
  };
}

describe("typed repository marker rules", () => {
  it("denies the live Tailnet port while retaining the invocation proxy permit", () => {
    const release = reserveTailnetListenerPort(DEFAULT_TAILNET_OBSERVER_PORT);
    try {
      const proxyPermit = '(allow network-outbound (remote ip "localhost:46174"))';
      const wrapped = hardenMacSandboxGitMetadata(wrap(`(version 1)\n(deny default)\n${proxyPermit}`));
      const profile = parseSandboxWrappedWords(wrapped.argv[2] ?? "")[4]?.value;
      expect(profile).toContain(`(deny network-outbound (remote ip "*:${DEFAULT_TAILNET_OBSERVER_PORT}"))`);
      expect(profile).toContain(proxyPermit);
    } finally {
      release();
    }
  });

  it("keeps the command, environment and callback while adding exact entry rules", () => {
    const original = wrap();
    const originalWords = parseSandboxWrappedWords(original.argv[2]!);
    const hardened = hardenMacSandboxGitMetadata(original);
    const hardenedWords = parseSandboxWrappedWords(hardened.argv[2]!);
    expect(hardened.env).toBe(original.env);
    expect(hardened.cleanup).toBe(original.cleanup);
    expect(hardenedWords.slice(0, 4).map(word => word.value)).toEqual([
      "/usr/bin/env", ...originalWords.slice(1, 4).map(word => word.value),
    ]);
    expect(hardenedWords.slice(5).map(word => word.value)).toEqual(originalWords.slice(5).map(word => word.value));
    expect(hardenedWords[4]?.value).toContain('(deny file-write-create file-write-unlink (regex #"/\\.[gG][iI][tT]$"))');
    expect(hardenedWords[4]?.value).toContain('(deny file-write* file-write-create file-write-unlink (regex #"/srt-sock-[^/]*(/|$)"))');
    // Nothing names a project entry without the wrap's write roots.
    expect(hardenedWords[4]?.value).not.toContain("[aA][vV][eE]");
    expect(hardenedWords[4]?.value).toContain("(vnode-type REGULAR-FILE)");
    expect(hardenedWords[4]?.value.startsWith(originalWords[4]!.value)).toBe(true);
    expect(originalWords[4]?.value).not.toContain("REGULAR-FILE");
  });

  it.each([
    { argv: ["/bin/bash", "-c"] },
    { argv: ["/bin/bash", "-c", "echo sandbox-exec -p profile"] },
    { argv: ["/bin/bash", "-c", "env /tmp/sandbox-exec -p '(version 1)' /bin/bash -c true"] },
    { argv: ["/bin/bash", "-c", "env /usr/bin/sandbox-exec -f /tmp/profile /bin/bash -c true"] },
    { argv: ["/bin/bash", "-c", "env /usr/bin/sandbox-exec -p '(version 1)' /bin/bash -c true ; echo unsafe"] },
  ])("rejects an unsupported runtime command shape: $argv", ({ argv }) => {
    expect(() => hardenMacSandboxGitMetadata({ argv, env: {} })).toThrow("sandbox wrapper");
  });

  it("rejects an unexpected profile before launching anything", () => {
    expect(() => hardenMacSandboxGitMetadata(wrap("(allow default)"))).toThrow("unexpected profile shape");
  });

  it("bounds the expanded wrapper before a backend can launch", () => {
    const small = hardenMacSandboxGitMetadata(wrap(`(version 1)\n;${"x".repeat(190_000)}`));
    expect(Buffer.byteLength(small.argv[2] ?? "")).toBeLessThan(196_608);
    expect(() => hardenMacSandboxGitMetadata(wrap(`(version 1)\n;${"x".repeat(196_608)}`)))
      .toThrow(t("sandboxPolicy.tooLarge"));
  });
});

describe("named entry rules", () => {
  it("adds nothing without a write root", () => {
    expect(macWriteRootNameRules([])).toBe("");
  });

  const patterns = (rule: string) => [...rule.matchAll(/\(regex #"([^"]*)"\)/gu)].map(match => new RegExp(match[1] ?? "", "u"));
  const matches = (rule: string, path: string) => patterns(rule).some(pattern => pattern.test(path));

  it("anchors the entries and their carrying directories directly beneath each root", () => {
    const rules = macWriteRootNameRules(["/Users/example/project/", "/tmp/a.b[1]", "/Users/example/project"]).split("\n");
    expect(rules).toHaveLength(4);
    const entries = [rules[0] ?? "", rules[2] ?? ""];
    const carriers = [rules[1] ?? "", rules[3] ?? ""];
    for (const rule of entries) expect(rule.startsWith("(deny file-write* file-write-create file-write-unlink (regex #")).toBe(true);
    for (const rule of carriers) expect(rule.startsWith("(deny file-write-create file-write-unlink (regex #")).toBe(true);
    for (const denied of [
      "/Users/example/project/.agents", "/Users/example/project/.AGENTS/skills/x/SKILL.md", "/Users/example/project/.agents/plugins/marketplace.json",
      "/Users/example/project/.ave/commands/x.md", "/Users/example/project/.ave/Hooks", "/tmp/a.b[1]/.ave/hooks",
    ]) expect(entries.some(rule => matches(rule, denied)), denied).toBe(true);
    for (const allowed of [
      "/Users/example/project/.ave", "/Users/example/project/.ave/notes", "/Users/example/project/.ave/commands.bak",
      "/Users/example/project/sub/.agents/skills", "/Users/example/project/sub/.ave/commands", "/Users/example/projectx/.agents",
      "/tmp/aXb[1]/.agents", "/Users/example/.agents", "/Users/example/project/.codex/config.toml", "/Users/example/project/.aws/config",
    ]) expect(entries.some(rule => matches(rule, allowed)), allowed).toBe(false);
    // A quote cannot sit in a regex literal; it is matched as any character.
    expect(macWriteRootNameRules(['/tmp/a"b']).split("\n")[1]).toContain('(regex #"^/tmp/a.b/(');
    for (const pinned of ["/Users/example/project/.ave", "/Users/example/project/.Ave", "/tmp/a.b[1]/.ave"]) expect(carriers.some(rule => matches(rule, pinned)), pinned).toBe(true);
    for (const free of ["/Users/example/project/.ave/log", "/Users/example/project/sub/.ave", "/Users/example/project/.agents", "/Users/example/project/.avenue", "/Users/example/project/.codex"]) {
      expect(carriers.some(rule => matches(rule, free)), free).toBe(false);
    }
  });

  it("keeps every pattern under the length Seatbelt reads, whatever the root's length", () => {
    for (const length of [8, 200, 600, 900]) {
      const root = `/${"r".repeat(length - 1)}`;
      const [entries = "", carriers = ""] = macWriteRootNameRules([root]).split("\n");
      for (const literal of [...entries.matchAll(/#"([^"]*)"/gu), ...carriers.matchAll(/#"([^"]*)"/gu)]) expect((literal[1] ?? "").length).toBeLessThan(1000);
      for (const name of [".agents/skills/x", ".ave/commands/x.md", ".ave/hooks/x"]) expect(matches(entries, `${root}/${name}`), `${length} ${name}`).toBe(true);
    }
    // A root too long to anchor one name refuses the wrap instead of leaving the names open.
    expect(() => macWriteRootNameRules([`/${"r".repeat(990)}`])).toThrow(t("sandboxPolicy.tooLarge"));
  });

  it("counts the limit in bytes, for a root whose name takes several bytes a character", () => {
    const root = `/${"가".repeat(300)}`;
    const literals = [...macWriteRootNameRules([root]).matchAll(/#"([^"]*)"/gu)].map(match => match[1] ?? "");
    // 901 bytes of root leave room for one or two names in a pattern, not all three.
    expect(literals.length).toBeGreaterThan(2);
    for (const literal of literals) expect(Buffer.byteLength(literal)).toBeLessThanOrEqual(1000);
    for (const name of [".agents/skills/x", ".ave/commands/x.md", ".ave/hooks/x"]) expect(literals.some(literal => new RegExp(literal, "u").test(`${root}/${name}`)), name).toBe(true);
    expect(() => macWriteRootNameRules([`/${"가".repeat(400)}`])).toThrow(t("sandboxPolicy.tooLarge"));
  });

  it("anchors a root that holds pattern characters at both of its readings", () => {
    const rule = macWriteRootNameRules(["/tmp/a?b/s*r/k[1]"]).split("\n")[0] ?? "";
    for (const denied of ["/tmp/a?b/s*r/k[1]/.agents", "/tmp/axb/sample-r/k[1]/.ave/hooks/x"]) expect(matches(rule, denied), denied).toBe(true);
    for (const allowed of ["/tmp/a/b/s*r/k[1]/.agents", "/tmp/a?b/s/r/k[1]/.agents", "/tmp/a?b/s*r/k1/.agents", "/tmp/a?b/s*r/k[1]/sub/.agents"]) {
      expect(matches(rule, allowed), allowed).toBe(false);
    }
    expect(matches(macWriteRootNameRules(["/tmp/**/out"]).split("\n")[0] ?? "", "/tmp/a/b/out/.agents")).toBe(true);
  });
});

describe("linked name target rules", () => {
  const body = (rule: string) => new RegExp(/\(regex #"([^"]*)"\)/u.exec(rule)?.[1] ?? "$^", "u");

  it("adds nothing without a target or a visited name", () => {
    expect(macLinkedNameTargetRules([], [], ["/Users/example/project"])).toBe("");
  });

  it("denies each target as a directory and pins every visited name, in any case or normalization", () => {
    const rules = macLinkedNameTargetRules(
      ["/Users/example/project/tools/agents", "/Users/example/elsewhere/cmds"],
      ["/Users/example/project/.agents", "/Users/example/project/tools", "/Users/example/project/tools/agents", "/Users/example/project/한글", "/"],
      ["/Users/example/project/"],
    ).split("\n");
    expect(rules).toHaveLength(6);
    expect(rules.slice(0, 2).every(rule => rule.startsWith("(deny file-write* file-write-create file-write-unlink (regex #"))).toBe(true);
    expect(rules.slice(2).every(rule => rule.startsWith("(deny file-write-create file-write-unlink (regex #"))).toBe(true);
    for (const held of ["/Users/example/project/tools/agents", "/Users/example/project/TOOLS/Agents/skills/x"]) expect(body(rules[0] ?? "").test(held), held).toBe(true);
    for (const free of ["/Users/example/project/tools/agents2", "/Users/example/project/tools", "/users/example/project/tools/agents"]) expect(body(rules[0] ?? "").test(free), free).toBe(false);
    expect(body(rules[1] ?? "").test("/users/Example/ELSEWHERE/cmds/x")).toBe(true);
    expect(body(rules[3] ?? "").test("/Users/example/project/Tools")).toBe(true);
    expect(body(rules[3] ?? "").test("/Users/example/project/tools/other.txt")).toBe(false);
    for (const spelling of ["한글", "한글".normalize("NFD")]) expect(body(rules[5] ?? "").test(`/Users/example/project/${spelling}`), spelling).toBe(true);
    // The name itself, never a wildcard: a sibling is free.
    for (const sibling of ["/Users/example/project/한글/child", "/Users/example/project/ordinary", "/Users/example/project/도구", "/Users/example/project/한글2"]) {
      expect(body(rules[5] ?? "").test(sibling), sibling).toBe(false);
    }
  });

  it("holds a target beneath a name outside ASCII without catching its siblings", () => {
    const [target = "", pin = ""] = macLinkedNameTargetRules(["/Users/example/project/도구/agents"], ["/Users/example/project/Éa"], ["/Users/example/project"]).split("\n");
    for (const held of ["/Users/example/project/도구/agents/skills", `/Users/example/project/${"도구".normalize("NFD")}/AGENTS`]) expect(body(target).test(held), held).toBe(true);
    for (const free of ["/Users/example/project/other/agents", "/Users/example/project/도구2/agents", "/Users/example/project/도구/other"]) expect(body(target).test(free), free).toBe(false);
    for (const held of ["Éa", "éA", "Éa".normalize("NFD"), "éa".normalize("NFD")]) expect(body(pin).test(`/Users/example/project/${held}`), held).toBe(true);
    expect(body(pin).test("/Users/example/project/Ea")).toBe(false);
  });

  it("refuses a path too long to hold in one pattern, by name", () => {
    expect(() => macLinkedNameTargetRules([`/${"r".repeat(300)}`], [], [])).toThrow(t("sandboxPolicy.linkedEntryPathTooLong"));
    expect(() => macLinkedNameTargetRules([], [`/Users/example/project/${"r".repeat(300)}`], ["/Users/example/project"])).toThrow(t("sandboxPolicy.linkedEntryPathTooLong"));
  });
});

describe.skipIf(process.platform === "win32")("following a named entry", () => {
  it("reports every name looked up, and refuses a chain of links that never ends by the link message", () => {
    const root = realpathSync(mkdtempSync(join(tmpdir(), "named-entry-walk-")));
    try {
      mkdirSync(join(root, "sub", "deep"), { recursive: true });
      mkdirSync(join(root, "real"));
      symlinkSync("sub/l2", join(root, ".agents"));
      symlinkSync("deep/../../real", join(root, "sub", "l2"));
      expect(followNamedEntry(root, ".agents")).toEqual({
        physical: join(root, "real"), linked: true,
        visited: [".agents", "sub", "sub/l2", "sub/deep", "sub/deep", "sub", "real"].map(name => join(root, name)),
      });
      expect(followNamedEntry(root, ".ave/hooks")).toEqual({ physical: join(root, ".ave", "hooks"), linked: false, visited: [join(root, ".ave")] });
      mkdirSync(join(root, ".ave"));
      symlinkSync("hooks", join(root, ".ave", "hooks"));
      expect(() => followNamedEntry(root, ".ave/hooks")).toThrow(t("sandboxPolicy.linkedEntryPathTooLong"));
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it.skipIf(process.geteuid?.() === 0)("ends at another user's closed folder, and refuses the user's own, which a command could open", () => {
    const root = realpathSync(mkdtempSync(join(tmpdir(), "named-entry-closed-")));
    const closed = join(root, "closed");
    try {
      mkdirSync(closed);
      symlinkSync("closed/inside", join(root, ".agents"));
      chmodSync(closed, 0);
      expect(() => followNamedEntry(closed, ".agents")).toThrow("EACCES");
      expect(() => followNamedEntry(root, ".agents")).toThrow("EACCES");
      const owner = process.geteuid?.() ?? 0;
      vi.spyOn(process, "geteuid").mockReturnValue(owner + 1);
      expect(followNamedEntry(closed, ".ave/hooks")).toEqual({ physical: join(closed, ".ave", "hooks"), linked: false, visited: [join(closed, ".ave")] });
      // A link into the folder is still held.
      expect(followNamedEntry(root, ".agents")).toEqual({
        physical: join(closed, "inside"), linked: true, visited: [".agents", "closed", "closed/inside"].map(name => join(root, name)),
      });
    } finally {
      vi.restoreAllMocks();
      chmodSync(closed, 0o700);
      rmSync(root, { recursive: true, force: true });
    }
  });
});

describe("app-owned directory write rules", () => {
  const home = "/Users/example/.ave";
  const runtime = "/Users/example/Library/Caches/app/mxc-runtime";

  it("adds nothing unless a write root holds the directory", () => {
    expect(macAppOwnedDirectoryWriteRules([home, runtime], ["/Users/example/project", `${home}/workspace`, `${home}/sandbox/home/x`])).toBe("");
    // The directory itself as a root is the caller's own grant, not an ancestor.
    expect(macAppOwnedDirectoryWriteRules([home], [home])).toBe("");
    // A sibling that only shares the spelling's prefix holds nothing.
    expect(macAppOwnedDirectoryWriteRules([home], ["/Users/example/.av"])).toBe("");
  });

  it("denies the directory except the wrap's own roots inside it", () => {
    const rules = macAppOwnedDirectoryWriteRules([home, runtime], ["/Users/example", `${home}/workspace`, `${home}/sandbox/home/x`, "/tmp"]).split("\n");
    expect(rules).toEqual([
      `(deny file-write* file-write-create file-write-unlink (require-all (subpath "${home}") (require-not (subpath "${home}/workspace")) (require-not (subpath "${home}/sandbox/home/x"))))`,
      `(deny file-write* file-write-create file-write-unlink (subpath "${runtime}"))`,
    ]);
  });

  it("reads a root spelled in another case as the same folder", () => {
    expect(macAppOwnedDirectoryWriteRules([home], ["/users/EXAMPLE"]).split("\n")[0])
      .toBe(`(deny file-write* file-write-create file-write-unlink (subpath "${home}"))`);
    // The home spelled in another case is the home, not an ancestor of it.
    expect(macAppOwnedDirectoryWriteRules([home], ["/Users/example/.AVE"])).toBe("");
    expect(macAppOwnedDirectoryWriteRules([home], ["/Users/example", "/Users/example/.AVE/Workspace"]).split("\n")[0])
      .toBe(`(deny file-write* file-write-create file-write-unlink (require-all (subpath "${home}") (require-not (subpath "/Users/example/.AVE/Workspace"))))`);
  });

  it("writes a path as one quoted literal whatever it holds", () => {
    const odd = '/Users/example/a "b"\\c/.ave';
    expect(macAppOwnedDirectoryWriteRules([odd], ["/Users/example"]).split("\n")[0])
      .toBe(`(deny file-write* file-write-create file-write-unlink (subpath ${JSON.stringify(odd)}))`);
  });

  it("appends the rules after the entry rules", () => {
    const rules = macAppOwnedDirectoryWriteRules([home], ["/Users/example"]);
    const profileOf = (wrapped: { argv: string[] }) => parseSandboxWrappedWords(wrapped.argv[2] ?? "", "test")[4]?.value ?? "";
    expect(profileOf(hardenMacSandboxGitMetadata(wrap(), rules)).endsWith(`\n${rules}`)).toBe(true);
    expect(profileOf(hardenMacSandboxGitMetadata(wrap()))).toContain("(version 1)");
    expect(profileOf(hardenMacSandboxGitMetadata(wrap()))).not.toContain("require-not");
  });
});

describe("sandbox argument encoding", () => {
  it.each(["", "plain/path", "one two", "owner's file", "line\nnext\tcolumn", "! $HOME `id` ; * \\"])("round-trips %j as one literal word", value => {
    expect(parseSandboxWrappedWords(quoteSandboxWrappedWord(value)).map(word => word.value)).toEqual([value]);
  });
  it.each(["'unterminated", "$(command)", "one; two", '"unexpected"'])("rejects an encoding the runtime does not emit: %j", command => {
    expect(() => parseSandboxWrappedWords(command)).toThrow();
  });
});
