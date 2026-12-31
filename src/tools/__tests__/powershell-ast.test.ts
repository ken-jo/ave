import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";
import { beforeAll, afterEach, describe, expect, it } from "vitest";
import { configureHostResources } from "../../main/host-resources.js";
import { normalizePowerShellAstSummary, type PowerShellArgument, type PowerShellAstSummary } from "../powershell-ast.js";
import { findPowerShellAstPathViolation, validatePowerShellAst } from "../shell-tools.js";
import { powerShellLiteral as literal } from "../../__tests__/support/powershell-ast.js";

const command = (name: string, args: PowerShellArgument[] = []): PowerShellAstSummary => ({
  errors: [], unsupported: [], members: [], redirections: [], commands: [{ name, text: name, arguments: [literal(name), ...args] }],
});
const roots: string[] = [];
afterEach(() => { for (const root of roots.splice(0)) rmSync(root, { force: true, recursive: true }); });
function check(summary: PowerShellAstSummary, source?: string) {
  const root = mkdtempSync(join(tmpdir(), "ave-ps-facts-")); roots.push(root);
  return findPowerShellAstPathViolation(summary, root, root, [], true, source);
}

// Windows path admission pins through the shipped path-kind helper; boot configures its resources first.
beforeAll(() => configureHostResources({ resourcePath: join(process.cwd(), "resources"), isPackaged: false }));

describe("native PowerShell AST facts", () => {
  it("admits a sibling read under the enclosing worktree while keeping the write boundary", () => {
    const profile = mkdtempSync(join(tmpdir(), "ave-ps-facts-"));
    roots.push(profile);
    const repo = join(profile, "userrepo");
    const project = join(repo, "proj");
    mkdirSync(project, { recursive: true });
    mkdirSync(join(repo, "ab"));
    writeFileSync(join(repo, "ab", "root.txt"), "sibling");
    writeFileSync(join(profile, "outside.txt"), "outside");
    const read = command("Get-Content", [literal("../ab/root.txt")]);
    const write = command("Set-Content", [literal("../ab/root.txt"), literal("changed")]);
    const outside = command("Get-Content", [literal("../../outside.txt")]);
    expect(findPowerShellAstPathViolation(read, project, project, [], true)?.kind).toBe("sandbox-boundary");
    expect(findPowerShellAstPathViolation(read, project, project, [], true, undefined, undefined, repo)).toBeNull();
    for (const ast of [write, outside]) {
      expect(findPowerShellAstPathViolation(ast, project, project, [], true, undefined, undefined, repo)?.kind)
        .toBe("sandbox-boundary");
    }
  });

  it("keeps detached process invocation structurally denied even with a literal read body", () => {
    expect(validatePowerShellAst(command("Start-Process", [literal("pwsh"),
      { kind: "parameter", name: "ArgumentList", text: "-ArgumentList", argument: literal("-c Get-Content /outside/notes.txt") },
    ]))).toContain("process detachment is not allowed");
  });

  it.skipIf(process.platform !== "win32")("refuses a content argument with ambiguous junction parents", () => {
    const root = mkdtempSync(join(tmpdir(), "ave-ps-facts-")); roots.push(root);
    const target = join(root, "a", "b");
    mkdirSync(target, { recursive: true });
    symlinkSync(target, join(root, "link"), "junction");
    expect(findPowerShellAstPathViolation(command("Get-Content", [literal("link/../../ordinary.txt")]), root, root, [], true))
      .toMatchObject({ kind: "invalid-path" });
  });

  it("uses native literal values instead of re-expanding dollar or percent source", () => {
    const summary = command("Set-Content", [literal("$HOME/file.txt", "'$HOME/file.txt'"), literal("%CD%")]);
    expect(check(normalizePowerShellAstSummary(summary))).toBeNull();
  });

  it("checks actual dynamic arguments without guessing their expanded path", () => {
    expect(check(command("Set-Content", [{ kind: "dynamic", text: '"$folder/file.txt"' }, literal("data")]))?.reason).toContain("dynamic path argument");
  });

  // pwsh on Linux and macOS reads `\` as its alternate provider path separator.
  it.each([
    ["Remove-Item", [String.raw`..\x`]],
    ["Set-Content", [String.raw`..\x`, "a"]],
    ["Copy-Item", ["a", String.raw`..\x`]],
    ["Remove-Item", [String.raw`sub\..\..\x`]],
    ["Remove-Item", [String.raw`..\x/y`]],
  ])("refuses a backslash parent operand of %s %j", (name, args) => {
    expect(check(command(name, args.map(value => literal(value))))?.kind).toBe("sandbox-boundary");
  });

  it.skipIf(process.platform === "win32")("refuses a leading backslash as the POSIX root", () => {
    expect(check(command("Remove-Item", [literal(String.raw`\x`)]))?.kind).toBe("sandbox-boundary");
  });

  it.skipIf(process.platform === "win32")("checks both readings of a relative mixed spelling", () => {
    const root = mkdtempSync(join(tmpdir(), "ave-ps-facts-")); roots.push(root);
    // Folded it names root/f; read literally it names a file in the parent folder, which main already refused.
    const summary = command("Remove-Item", [literal(`../${basename(root)}\\f`)]);
    expect(findPowerShellAstPathViolation(summary, root, root, [], true)?.kind).toBe("sandbox-boundary");
  });

  it.each([
    ["Compress-Archive", ["-Path", "a", "-DestinationPath", String.raw`..\x`]],
    [String.raw`Microsoft.PowerShell.Archive\Compress-Archive`, ["-Path", "a", "-DestinationPath", String.raw`..\x`]],
    ["Start-Transcript", ["-Path", String.raw`..\x`]],
    ["Set-Acl", [String.raw`..\x`]],
    ["Get-FileHash", [String.raw`..\x`]],
    ["tar", ["-xf", "a.tar", "-C", String.raw`..\x`]],
    ["rm", [String.raw`..\x`]],
  ])("asks about a backslash parent operand of the cmdlet-bound %s", (name, args) => {
    const parameter = (value: string) => value.startsWith("-") ? { kind: "parameter" as const, name: value.slice(1), text: value } : literal(value);
    expect(check(command(name, args.map(parameter)))?.kind).toBe("sandbox-boundary");
  });

  // The archive programs' output options, read by the native archive grammar. The elements are the summaries pwsh 7.6
  // gives these commands: it splits `-o../x` into `-o` and `../x` and hands a native program each element as one argument.
  const parameter = (name: string, argument?: string) => ({ kind: "parameter" as const, name, text: `-${name}${argument === undefined ? "" : `:${argument}`}`, ...(argument === undefined ? {} : { argument: literal(argument) }) });
  it.each([
    ["7z x a.7z -o../x", "7z", [literal("x"), literal("a.7z"), parameter("o"), literal("../x")]],
    ['7z e a.7z -o"../x"', "7z", [literal("e"), literal("a.7z"), { kind: "literal" as const, text: '-o"../x"', value: "-o../x" }]],
    ["tar -x -f a.tar --directory=../x", "tar", [parameter("x"), parameter("f"), literal("a.tar"), literal("--directory=../x")]],
    ["tar -xfa.tar -C../x", "tar", [parameter("xfa"), literal(".tar"), parameter("C"), literal("../x")]],
    ["tar -xf a.tar --one-top-level=../x", "tar", [parameter("xf"), literal("a.tar"), literal("--one-top-level=../x")]],
    ["unzip a.zip -d../x", "unzip", [literal("a.zip"), parameter("d"), literal("../x")]],
    ["bsdtar -xf a.tar -C../x", "bsdtar", [parameter("xf"), literal("a.tar"), parameter("C"), literal("../x")]],
    ["gtar -xf a.tar --directory=../x", "gtar", [parameter("xf"), literal("a.tar"), literal("--directory=../x")]],
    ["gnutar -xf a.tar --one-top-level=../x", "gnutar", [parameter("xf"), literal("a.tar"), literal("--one-top-level=../x")]],
    ["bsdunzip a.zip -d../x", "bsdunzip", [literal("a.zip"), parameter("d"), literal("../x")]],
    ["star -x -f a.tar C=../x", "star", [parameter("x"), parameter("f"), literal("a.tar"), literal("C=../x")]],
    ["cpio -i -F a.cpio --directory=../x", "cpio", [parameter("i"), parameter("F"), literal("a.cpio"), literal("--directory=../x")]],
    ["pax -w -f out.tar --x=../x", "pax", [parameter("w"), parameter("f"), literal("out.tar"), literal("--x=../x")]],
  ])("asks about the archive output directory of %s", (_source, name, args) => {
    expect(check(command(name, args))?.kind).toBe("sandbox-boundary");
  });

  // pwsh hands `-C:../x` to tar as one word, so tar's directory is `:../x`. POSIX hosts check it as `../x`; on Windows a `:`
  // component is an ambiguous native path, refused before it is resolved.
  it("refuses the colon-attached archive output directory of tar -xf a.tar -C:../x", () => {
    expect(check(command("tar", [parameter("xf"), literal("a.tar"), parameter("C", "../x")]))?.kind)
      .toBe(process.platform === "win32" ? "invalid-path" : "sandbox-boundary");
  });

  // A target only known at run time is unresolved, as the shell path policy reports it; a member-chosen target is left to
  // the permission evidence, which asks about it.
  it.each([
    ["7z", [literal("x"), literal("a.7z"), { kind: "dynamic" as const, text: '"-o$d"' }]],
    ["gtar", [parameter("xf"), literal("a.tar"), { kind: "dynamic" as const, text: '"--directory=$d"' }]],
  ])("reports the runtime archive target of %s as unresolved %#", (name, args) => {
    expect(check(command(name, args))?.kind).toBe("dynamic-path");
  });
  it.each([
    ["bsdtar", [parameter("xPf"), literal("a.tar")]],
    ["7z", [literal("x"), literal("a.7z"), parameter("spf")]],
  ])("leaves the member-chosen target of %s to the permission evidence %#", (name, args) => {
    expect(check(command(name, args))).toBeNull();
  });

  // pwsh passes `-oout/sub` whole; the option owns the rest of the word, so no suffix of it is guessed as a target.
  it.each([
    ["7z", [literal("x"), literal("a.7z"), parameter("oout/sub")]],
    ["unzip", [literal("a.zip"), parameter("dout/sub")]],
    ["tar", [parameter("xf"), literal("a.tar"), literal("--directory=out/sub")]],
  ])("keeps the nested in-project output directory of %s %#", (name, args) => {
    expect(check(command(name, args))).toBeNull();
  });

  it.skipIf(process.platform === "win32")("passes a native command's backslash argument as spelled", () => {
    expect(check(command("rg", [literal(String.raw`\d+`), literal("src")]))).toBeNull();
  });

  it("refuses a backslash parent redirect target", () => {
    expect(check({ ...command("Write-Output", [literal("a")]), redirections: [literal(String.raw`..\x`)] })?.kind).toBe("sandbox-boundary");
  });

  it("names no file for a redirect to the bare $null, and only for that one", () => {
    const redirected = (source: string, ...targets: string[]) =>
      check({ ...command("Write-Output", [literal("a")]), redirections: targets.map((text) => ({ kind: "dynamic", text })) }, source);
    expect(redirected("Write-Output a 2>$null", "$null")).toBeNull();
    expect(redirected("Write-Output a 2>$null >$x", "$null", "$x")?.kind).toBe("dynamic-path");
    expect(redirected("$null = 'b'; Write-Output a >$null", "$null")?.kind).toBe("dynamic-path");
    for (const target of ["$" + "{null}", "$null.x", "$global:null", "\"$null/x\"", "$x"]) {
      expect(redirected(`Write-Output a > ${target}`, target)?.kind, target).toBe("dynamic-path");
    }
  });

  it("checks redirect values independently of a data-only command", () => {
    expect(check({ ...command("Write-Output", [literal("../outside")]), redirections: [literal("../outside/result")] })?.kind).toBe("sandbox-boundary");
    expect(check(command("Write-Output", [literal("../outside")]))).toBeNull();
  });

  it("preserves named literal-path semantics and attached flag values", () => {
    expect(check(command("Get-Content", [{ kind: "parameter", name: "LiteralPath", text: "-LiteralPath", argument: { kind: "literal", text: "'[x].txt'", value: "[x].txt" } }]))).toBeNull();
    const summary = command("Remove-Item", [literal("./safe"),
      { kind: "parameter", name: "Recurse", text: "-Recurse:$false", argument: { kind: "literal", text: "$false", value: "false" } },
      { kind: "parameter", name: "Force", text: "-Force" },
    ]);
    expect(validatePowerShellAst(summary)).toBeNull();
  });

  it.each([
    command("Invoke-WebRequest", [literal("https://example.com/a?b=1")]),
    command("Invoke-WebRequest", [{ kind: "parameter", name: "Uri", text: "-Uri", argument: literal("https://example.com/") }]),
    command("Invoke-RestMethod", [literal("https://example.com/", "'https://example.com/'")]),
    command("curl.exe", [literal("-sS"), literal("https://example.com:8443/x")]),
  ])("leaves a network URL operand to the egress proxy instead of the path policy %#", (summary) => {
    expect(check(summary)).toBeNull();
  });

  it("keeps path checks for a curl output path next to a URL", () => {
    expect(check(command("curl.exe", [literal("-o"), literal("../outside/x"), literal("https://example.com/")]))?.kind).toBe("sandbox-boundary");
  });

  // Each word as the parser gives it: a bare option is a parameter, a quoted word a literal whose text keeps its quotes.
  const native = (words: string): PowerShellAstSummary => {
    const [name = "", ...rest] = words.match(/[^\s']*'[^']*'|\S+/g) ?? [];
    return command(name, rest.map(text => /^-[a-z]\w*$/i.test(text) ? { kind: "parameter", name: text.slice(1), text } : { kind: "literal", text, value: text.replaceAll("'", "") }));
  };
  const WILDCARD = /home or wildcard path requires an explicit ordinary path/;

  it.each([
    "node -e 'log(6*7)'", "node -p '6*7'", "node -pe '6*7'", "node --eval '6*7'", "node --eval='6*7'", "node --print '6*7'", "node.exe -e '6*7'", "node -r ./hook.js -e '6*7'",
    "node -e 'a?b'", "node -e '[1,2].length'", "node -e '[...a.keys()]'", "node -e '~x'", "node -e 'a*b' -p 'c*d'", "bun -e '6*7'", "bun -p '6*7'", "tsx -e '6*7'",
    "python -c 'print(6*7)'", "python -c 'from os import *'", "python -Bc 'print(2**8)'", "python '-cprint(6*7)'", "py -3 -c 'print(6*7)'",
    "deno eval '6*7'", "deno eval --ext=ts '6*7'", "perl -pe 's/a*/b/'", "perl -ne 'print *2'", "python -ic '6*7'", "ruby -e 'puts 6*7'", "php -r 'echo 6*7;'", "npx tsx -e '6*7'", "uv run python -c 'print(6*7)'",
  ])("reads code for an interpreter as text: %s", (words) => { expect(check(native(words))).toBeNull(); });

  it.each(["node -e '/a*b/.test(1)'", "python -c 'x/../../../a*b'", "node -e 'log(a ? b : c*d)'", "node -e '6*7' ../../outside"])(
    "answers for a `*` in code as for a `+`: %s", (words) => {
      const [star, plus] = [words, words.replaceAll("*", "+")].map(text => check(native(text))?.kind);
      expect(star).toBe(plus);
      expect(check(native(words))?.reason ?? "").not.toMatch(WILDCARD);
    },
  );

  it.each([
    // Patterns of files, and what a script gets behind its own name.
    "node src/*.js", "node ~/x.js", "node -r ./*.js -e '1'", "python x*.py", "python -m pytest tests/test_*.py", "node x.js -e 'a*b'", "python x.py -c 'a*b'", "ruby -Ke '.e*'", "perl -ie 'a*b'", "php --define -r '.e*'",
    // The first code letter owns the rest of its word, so the next word is a file.
    "perl -pee k.p*", "perl -neE k.p*", "python -cc k.p*", "ruby -ee k.p*", "php -rr k.p*", "bun -ee k.p*", "npm exec -- ruby -pee k.p*",
    // An option that may take the next word, or one that names a file.
    "node --test x.js -e 'a*b'", "node run -e 'a*b'", "deno run -c den*.json x.js", "deno eval --config d*.json '1'", "gdb -e pro*", "node --check 'a*b'",
    // Shell text, a server's statement and an unknown program.
    "bash -c 'ls *'", "psql -c 'select * from t'", "tool -e 'a*b'",
    // PowerShell writes the home folder there itself.
    "node -e ~/x",
    // A drive of PowerShell, and protected or secret files that the code names.
    "node -e 'HKCU:x'", "node -e 'x(`.env`)*1'", "node -e 'x(`~/.ssh/id_rsa`)*1'", "node -e 'x(`.git/config`)*1'", "node -e '~/.ssh/id_rsa'",
  ])("keeps the refusal of a wildcard, home or provider path: %s", (words) => { expect(check(native(words))?.reason).toMatch(WILDCARD); });

  it("reads no code behind `--%`, where PowerShell hands over one word", () => {
    expect(check(command("node", [literal("--%"), literal("-e 1 .e*")]))?.reason).toMatch(WILDCARD);
  });

  it("keeps the refusal of a wildcard redirect and of a changing value next to code", () => {
    const code = native("node -e '6*7'");
    expect(check({ ...code, redirections: [literal("out*.txt")] })?.reason).toMatch(WILDCARD);
    expect(check(command("node", [{ kind: "parameter", name: "e", text: "-e" }, { kind: "dynamic", text: "$code" }]))?.reason).toBe("PowerShell path argument is unresolved");
  });

  it.each([
    command("curl.exe", [literal("-o"), literal("https://x/../../../escaped")]),
    command("curl.exe", [literal("-o"), literal("https://x?/../../../escaped")]),
    command("curl.exe", [literal("-o"), literal("FTP://x/x./../../../../escaped")]),
    command("Invoke-WebRequest", [{ kind: "parameter", name: "OutFile", text: "-OutFile", argument: literal("https://x/../../../escaped") }]),
    command("tar.exe", [literal("-xf"), literal("https://x/../../../a.tar")]),
  ])("path-checks a URL-shaped operand that resolves outside the working directory %#", (summary) => {
    expect(check(summary)).not.toBeNull();
  });

  it.skipIf(process.platform !== "win32").each(["https://x/NUL", "https://x/com1.txt", "https://x/conin$"])(
    "path-checks %s, a DOS device name Win32 maps out of the path", (operand) => {
      expect(check(command("curl.exe", [literal("-o"), literal(operand)]))).not.toBeNull();
    },
  );

  it.skipIf(process.platform !== "win32").each(["https://x/..\\..\\..\\secret", "https://x/a\\..\\..\\escaped"])(
    "path-checks %s, whose backslashes Win32 reads as separators", (operand) => {
      expect(check(command("curl.exe", [literal("-T"), literal(operand)]))).not.toBeNull();
    },
  );

  it("keeps URL-shaped operands of filesystem cmdlets and redirects as paths", () => {
    const escaping = "https://x/../../../outside";
    expect(check(command("Copy-Item", [literal("./safe"), literal(escaping)]))).not.toBeNull();
    expect(check({ ...command("Invoke-WebRequest", [literal("https://example.com/")]), redirections: [literal(escaping)] })).not.toBeNull();
  });

  it.skipIf(process.platform !== "win32").each(["file:///C:/Windows/win.ini", "file://server/share/x", "\\\\server\\share\\x", "https:///no-authority"])(
    "still path-checks %s", (operand) => {
      expect(check(command("Invoke-WebRequest", [literal(operand)]))).not.toBeNull();
    },
  );

  it("does not treat an additional New-Item path as content data", () => {
    expect(check(command("New-Item", [literal("./safe"), literal("../outside/result")]))?.kind).toBe("sandbox-boundary");
  });

  it.each([
    {}, { errors: [], commands: [] },
    { ...command("Get-Content"), commands: [{ name: "Get-Content", text: "Get-Content", arguments: [{ kind: "literal", text: "x" }] }] },
    { ...command("Get-Content"), redirections: [null] },
    { ...command("Get-Content"), members: [{ type: 1, member: "Round" }] },
    { ...command("Get-Content"), members: {} },
    { ...command("Get-Content"), commands: [{ name: "Get-Content", text: "Get-Content", arguments: [{ kind: "parameter", text: "-Path", name: "Path", argument: { kind: "parameter", text: "-x", name: "x" } }] }] },
    { ...command("Get-Content"), commands: [{ name: "Get-Content", text: "Get-Content", arguments: [{ kind: "literal", text: "x", value: "x", start: 3 }] }] },
    { ...command("Get-Content"), commands: [{ name: "Get-Content", text: "Get-Content", arguments: [{ kind: "literal", text: "x", value: "x", start: 4, end: 3 }] }] },
    { ...command("Get-Content"), commands: [{ name: "Get-Content", text: "Get-Content", arguments: [{ kind: "literal", text: "x", value: "x", start: -1, end: 0 }] }] },
  ])("rejects malformed native summary %j", (raw) => {
    expect(() => normalizePowerShellAstSummary(raw)).toThrow("PowerShell AST");
  });

  it("keeps parser element offsets", () => {
    const raw = command("Get-Content", [{ kind: "parameter", name: "Path", text: "-Path:x", start: 12, end: 19,
      argument: { kind: "literal", text: "x", value: "x", start: 18, end: 19 } }]);
    expect(normalizePowerShellAstSummary(raw).commands[0]!.arguments[1]).toEqual(raw.commands[0]!.arguments[1]);
  });
});
