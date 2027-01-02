// Compound commands, substitutions and wrappers must preserve shell rule floors.
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { analyzeShell } from "../../shared/shell-analysis.js";
import { readCommandLineFloor } from "../rules/command-line-floor.js";
import { readCommandLineText } from "../rules/project-work.js";
import {
  canonicalRuleSpecifier,
  formatRuleSpecifier,
  isRuleSpecifier,
  matchesMcpTool,
  matchesWebFetchHost,
  normalizeRuleSpecifierInput,
  parseRuleSpecifier,
  RuleSpecifierError,
} from "../rules/rule-specifier.js";
import { refusedShellPrefix, suggestShellPrefix } from "../rules/shell-prefix-policy.js";
import { isDestructiveShellArgv } from "../rules/shell-prefix-values.js";
import {
  analyzeShellForRules,
  evaluateShellRules,
  proveLiteralShell,
  type ShellRuleInput,
  type ShellRuleSet,
} from "../rules/shell-rule-matcher.js";

function bash(pattern: string): ShellRuleInput {
  const spec = parseRuleSpecifier(pattern);
  if (spec.kind !== "bash") throw new Error("not bash");
  return { pattern, spec };
}
function rules(input: { allow?: string[]; deny?: string[]; ask?: string[] }): ShellRuleSet {
  return {
    allow: (input.allow ?? []).map(bash),
    deny: (input.deny ?? []).map(bash),
    ask: (input.ask ?? []).map(bash),
  };
}

describe("rule specifier grammar", () => {
  it.each(["src/**", "**/x", "**"])("accepts whole recursive path segments: %s", (path) => {
    expect(() => parseRuleSpecifier(`Edit(${path})`)).not.toThrow();
  });

  it.each(["src**", "**x", "a/**b", "a/**b/**", "***"])("rejects partial recursive path segments: %s", (path) => {
    expect(() => parseRuleSpecifier(`Edit(${path})`)).toThrow("** must be a whole path segment");
  });

  it("round-trips every kind in canonical form", () => {
    for (const text of [
      "Bash(git status *)",
      "Bash(npm test)",
      "Edit(/home/u/project/**)",
      "Edit(/home/u/project/a.txt)",
      "WebFetch(domain:example.com)",
      "WebFetch(domain:*.example.com)",
      "Mcp(github)",
      "Mcp(github:create_issue)",
    ]) {
      expect(formatRuleSpecifier(parseRuleSpecifier(text))).toBe(text);
      expect(canonicalRuleSpecifier(text)).toBe(text);
    }
  });

  it("classifies legacy glob patterns by shape and leaves them alone", () => {
    expect(isRuleSpecifier("web_fetch")).toBe(false);
    expect(isRuleSpecifier("write_file:path:/a(b)")).toBe(false);
    expect(isRuleSpecifier("mcp_*")).toBe(false);
    expect(isRuleSpecifier("Bash(ls *)")).toBe(true);
  });

  it.each([
    ["Bash(*)", /bare \*/],
    ["Bash()", /empty/],
    ["Bash(git  status)", /single spaces/],
    ["Bash(git st*)", /shell syntax or a wildcard/],
    ["Bash(ls; rm *)", /shell syntax/],
    ["Bash(echo $(id) *)", /shell syntax/],
    ["Edit(../relative/**)", /normalized/],
    ["Edit(/a/../b/**)", /normalized/],
    ["Edit(/a/[ab].ts)", /unsupported/],
    ["WebFetch(example.com)", /domain:/],
    ["WebFetch(domain:*.com)", /at least two labels after \*\./],
    ["WebFetch(domain:a.*.com)", /invalid host/],
    ["WebFetch(domain:Example.com)", /lower case/],
    ["Mcp(a b)", /server id/],
    ["Read(/x)", /expected/],
  ])("rejects %s", (text, message) => {
    expect(() => parseRuleSpecifier(text)).toThrow(RuleSpecifierError);
    expect(() => parseRuleSpecifier(text)).toThrow(message);
  });

  it("accepts a wildcard over a public suffix and matches every site below it", () => {
    const host = parseRuleSpecifier("WebFetch(domain:*.co.uk)");
    if (host.kind !== "webfetch") throw new Error();
    expect(matchesWebFetchHost(host, "bbc.co.uk")).toBe(true);
    expect(matchesWebFetchHost(host, "news.example.co.uk")).toBe(true);
    expect(matchesWebFetchHost(host, "co.uk")).toBe(false);
  });

  it("matches hosts and MCP tools exactly (pure matchers for P1c)", () => {
    const host = parseRuleSpecifier("WebFetch(domain:*.example.com)");
    if (host.kind !== "webfetch") throw new Error();
    expect(matchesWebFetchHost(host, "api.example.com")).toBe(true);
    expect(matchesWebFetchHost(host, "example.com")).toBe(false);
    expect(matchesWebFetchHost(host, "evilexample.com")).toBe(false);
    const mcp = parseRuleSpecifier("Mcp(github:create_issue)");
    if (mcp.kind !== "mcp") throw new Error();
    expect(matchesMcpTool(mcp, "github", "create_issue")).toBe(true);
    expect(matchesMcpTool(mcp, "github", "delete_repo")).toBe(false);
  });
});

describe("hand-edited rule normalization (dock preview and host save)", () => {
  it.each([
    ["Bash( git status )", "Bash(git status)"],
    ["Bash(\tgit\tstatus\t*)", "Bash(git status *)"],
    ["Bash(git   status    *)", "Bash(git status *)"],
    ["  Bash( \t npm  run   test * )  ", "Bash(npm run test *)"],
  ])("normalizes %j to the formatter's canonical spelling", (typed, canonical) => {
    expect(normalizeRuleSpecifierInput(typed)).toBe(canonical);
    expect(canonicalRuleSpecifier(normalizeRuleSpecifierInput(typed))).toBe(canonical);
  });

  it("leaves a rule empty after trimming invalid", () => {
    expect(normalizeRuleSpecifierInput("Bash( \t )")).toBe("Bash()");
    expect(() => parseRuleSpecifier(normalizeRuleSpecifierInput("Bash( \t )"))).toThrow(RuleSpecifierError);
  });

  it("does not repair anything except Bash whitespace", () => {
    expect(normalizeRuleSpecifierInput("Bash(git\nstatus)")).toBe("Bash(git\nstatus)");
    expect(() => parseRuleSpecifier(normalizeRuleSpecifierInput("Bash(git\nstatus)"))).toThrow(RuleSpecifierError);
    expect(normalizeRuleSpecifierInput(" WebFetch(domain: example.com) ")).toBe("WebFetch(domain: example.com)");
  });

  it("keeps the store parser strict for text that bypasses normalization", () => {
    expect(() => parseRuleSpecifier("Bash( git status )")).toThrow(/single spaces/);
    expect(() => parseRuleSpecifier("Bash(git\tstatus)")).toThrow(/single spaces/);
  });
});

describe("argv-aware destructive floor (review of PR #77)", () => {
  // Each case was allowed under a stored prefix rule before the floor read argv.
  it.each([
    ["Bash(rm *)", "rm -v -r ~/work"],
    ["Bash(rm *)", "rm --recursive --force ~"],
    ["Bash(rm *)", "rm --rec ~/work"],
    ["Bash(rm *)", "rm -i -rf ~"],
    ["Bash(rm *)", "rm -d -R /tmp/x"],
    ["Bash(rm *)", "rm notes.txt -r"],
    ["Bash(rm *)", "rm $FLAGS notes.txt"],
    ["Bash(chmod *)", "chmod -R 777 /"],
    ["Bash(chmod *)", "chmod --recursive u+w /srv"],
    ["Bash(chmod *)", "chmod o+w /etc/hosts"],
    ["Bash(chmod *)", "chmod 0666 shared.txt"],
    ["Bash(chown *)", "chown -R nobody /"],
    ["Bash(chown user *)", "chown user -R /"],
    ["Bash(find *)", "find . -name x -delete"],
    ["Bash(find *)", "find . -exec rm -r {} +"],
    ["Bash(dd *)", "dd if=/dev/zero of=/dev/disk2"],
  ])("%s never allows %s", (pattern, command) => {
    expect(evaluateShellRules(command, rules({ allow: [pattern] })).decision).toBeNull();
  });

  it.each([
    ["Bash(rm *)", "rm notes.txt", true],
    ["Bash(chmod +x *)", "chmod +x build.sh", false],
    ["Bash(find *)", "find . -name x", false],
    ["Bash(rm *)", "rm -- -r", true],
  ] as const)("%s applies positive proof to the non-destructive %s", (pattern, command, allowProven) => {
    expect(evaluateShellRules(command, rules({ allow: [pattern] })).decision).toBe(allowProven ? "allow" : null);
    expect(evaluateShellRules(command, rules({ ask: [pattern] })).decision).toBe("ask");
    expect(evaluateShellRules(command, rules({ deny: [pattern] })).decision).toBe("deny");
  });

});

describe("irreversible commands never become allow rules (owner decision 2026-10-23)", () => {
  // Each pattern is evaluated as if it had been stored; the store also refuses it (below).
  it.each([
    ["Bash(git clean *)", "git clean -fdx"],
    ["Bash(git clean *)", "git clean -f"],
    ["Bash(git reset *)", "git reset --hard HEAD~1"],
    ["Bash(git reset *)", "git reset --merge"],
    ["Bash(git checkout *)", "git checkout -- ."],
    ["Bash(git checkout *)", "git checkout ."],
    ["Bash(git checkout *)", "git checkout main -- src/app.ts"],
    ["Bash(git checkout *)", "git checkout -f main"],
    ["Bash(git restore *)", "git restore src/app.ts"],
    ["Bash(git restore *)", "git restore --staged --worktree src/app.ts"],
    ["Bash(git stash *)", "git stash drop"],
    ["Bash(git stash *)", "git stash clear"],
    ["Bash(docker system *)", "docker system prune -af"],
    ["Bash(docker volume *)", "docker volume prune"],
    ["Bash(docker volume *)", "docker volume rm data"],
    ["Bash(docker image *)", "docker image prune -a"],
    ["Bash(kubectl delete *)", "kubectl delete pod web"],
    ["Bash(truncate *)", "truncate -s 0 important.db"],
    ["Bash(mv *)", "mv draft.txt final.txt"],
    ["Bash(tee *)", "tee out.txt"],
    ["Bash(unlink *)", "unlink stale.lock"],
    ["Bash(chmod 00777 *)", "chmod 00777 shared"],
    ["Bash(chmod o=u *)", "chmod o=u shared"],
    ["Bash(chmod o=g *)", "chmod o=g shared"],
    ["Bash(chmod *)", "chmod --reference=template shared"],
    ["Bash(chmod u+r,o=u *)", "chmod u+r,o=u shared"],
  ])("%s never allows %s", (pattern, command) => {
    expect(evaluateShellRules(command, rules({ allow: [pattern] })).decision).toBeNull();
  });

  it.each([
    ["Bash(git switch main)", "git switch main"],
    ["Bash(git checkout -b *)", "git checkout -b feature"],
    ["Bash(git clean -n *)", "git clean -n"],
    ["Bash(git restore --staged *)", "git restore --staged src/app.ts"],
    ["Bash(git reset HEAD)", "git reset HEAD"],
    ["Bash(git stash list *)", "git stash list"],
    ["Bash(git stash push *)", "git stash push -m wip"],
    ["Bash(docker image ls *)", "docker image ls"],
    ["Bash(kubectl get *)", "kubectl get pods"],
    ["Bash(chmod 0755 *)", "chmod 0755 build.sh"],
    ["Bash(chmod go-w *)", "chmod go-w shared"],
    ["Bash(chmod u+x *)", "chmod u+x build.sh"],
  ])("control: %s keeps restrictions but does not positively prove the harmless %s", (pattern, command) => {
    expect(evaluateShellRules(command, rules({ allow: [pattern] })).decision).toBeNull();
    expect(evaluateShellRules(command, rules({ ask: [pattern] })).decision).toBe("ask");
    expect(evaluateShellRules(command, rules({ deny: [pattern] })).decision).toBe("deny");
  });

  it.each([
    [["git", "clean", "-fdx"]], [["git", "reset", "--hard"]], [["git", "checkout", "main"]], [["git", "checkout", "README.md"]], [["git", "checkout", "--", "."]], [["git", "restore", "src/app.ts"]],
    [["git", "stash", "drop"]], [["docker", "system", "prune", "-af"]], [["kubectl", "delete", "pod", "web"]],
    [["truncate", "-s", "1M", "data.bin"]], [["mv", "a", "b"]], [["tee", "out.txt"]], [["unlink", "stale.lock"]],
  ])("refuses the exact rule %j", (tokens) => {
    expect(refusedShellPrefix(tokens, false)).toBe("destructive");
  });

  it.each([
    [["kubectl", "get"], false], [["git", "status"], true], [["docker", "ps"], true], [["npm", "run", "build"], false],
    [["git", "stash", "list"], false], [["git", "stash", "push"], false], [["docker", "image", "ls"], false],
    [["git", "switch", "main"], false], [["git", "checkout", "-b", "feature"], false], [["git", "clean", "-n"], false],
    [["git", "restore", "--staged", "src/app.ts"], false], [["git", "reset", "HEAD"], false],
  ])("control: keeps %j storable (wildcard %s)", (tokens, wildcard) => {
    expect(refusedShellPrefix(tokens, wildcard)).toBeNull();
  });

});

describe("chmod mode removal is a mode, not an option (round-2 regression)", () => {
  it.each([["chmod", "-x", "script.sh"], ["chmod", "-w", "notes.txt"], ["chmod", "go-w", "shared"], ["chmod", "a-rwx", "secret"]])("does not floor %j", (...argv) => {
    expect(isDestructiveShellArgv(argv)).toBe(false);
    expect(refusedShellPrefix(argv, false)).toBeNull();
  });

});

describe("AST shell matcher", () => {
  it("matches token-wise: `ls *` does not cover `lsof`", () => {
    const set = rules({ allow: ["Bash(ls *)"] });
    expect(evaluateShellRules("ls -la", set).decision).toBe("allow");
    expect(evaluateShellRules("ls", set).decision).toBe("allow");
    expect(evaluateShellRules("lsof -i", set).decision).toBeNull();
  });

  it("exact rules match only the exact argv", () => {
    const set = rules({ allow: ["Bash(printf ready)"] });
    expect(evaluateShellRules("printf ready", set).decision).toBe("allow");
    expect(evaluateShellRules("printf ready extra", set).decision).toBeNull();
  });

  it.each([
    ["npx prettier --write src", "Bash(npx prettier *)", false],
    ["npm exec prettier --write src", "Bash(npm exec prettier *)", false],
    ["pnpm dlx prettier --write src", "Bash(pnpm dlx prettier *)", false],
    ["corepack pnpm dlx prettier src", "Bash(corepack pnpm dlx prettier *)", false],
    ["npx --future value -- prettier src", "Bash(npx --future value -- prettier *)", false],
  ] as const)("checks a complete runner prefix and its boundary: %s", (command, pattern, allowed) => {
    expect(analyzeShellForRules(command)).toMatchObject({ ok: true, hidden: [], ordinaryAsk: "opaque runner prefix", allowBlockers: [] });
    expect(evaluateShellRules(command, rules({ deny: ["Bash(rm *)"], allow: [pattern] })).decision).toBe(allowed ? "allow" : null);
    expect(evaluateShellRules(command, rules({ allow: ["Bash(prettier *)", "Bash(echo *)"] })).decision).toBeNull();
  });

  it("retains literal words without proving an ambiguous runner option boundary", () => {
    const command = "npx --config project.json -- node script.mjs --output build";
    expect(analyzeShellForRules(command)).toMatchObject({
      ok: true, hidden: [], ordinaryAsk: "opaque runner prefix", allowBlockers: [],
      commands: [{ argv: ["npx", "--config", "project.json", "--", "node", "script.mjs", "--output", "build"], allowBlockers: [] }],
    });
    expect(evaluateShellRules(command, rules({ allow: ["Bash(npx --config project.json -- node *)"] })).decision).toBeNull();
    expect(proveLiteralShell(command)).toMatchObject({ proven: false });
  });

  it("runner prefixes stay visible to explicit deny and ask rules", () => {
    expect(evaluateShellRules("npx prettier src", rules({ deny: ["Bash(npx prettier *)"] }))).toMatchObject({ decision: "deny", pattern: "Bash(npx prettier *)" });
    expect(evaluateShellRules("npm exec prettier src", rules({ ask: ["Bash(npm exec *)"] }))).toMatchObject({ decision: "ask", askMatch: "Bash(npm exec *)", analysisComplete: true });
    expect(evaluateShellRules("npx prettier src", rules({ deny: ["Bash(prettier *)"] })).decision).toBe("deny");
  });

  it("requires positive nonrunner and wrapper proof before allow rules", () => {
    expect(evaluateShellRules("git status", rules({ allow: ["Bash(git *)"] })).decision).toBeNull();
    expect(evaluateShellRules("printf ready", rules({ allow: ["Bash(printf *)"] })).decision).toBe("allow");
    const pattern = "Bash(env A=1 npm *)";
    expect(evaluateShellRules("env A=1 npm test", rules({ allow: [pattern] })).decision).toBeNull();
    expect(evaluateShellRules("env A=1 npm test", rules({ ask: [pattern] })).decision).toBe("ask");
    expect(evaluateShellRules("env A=1 npm test", rules({ deny: [pattern] })).decision).toBe("deny");
  });

  it.each([
    ["printf ready", "printf", "static-complete"],
    ["eval 'printf ready'", "eval", "literal-evaluation"],
    ["python3 -I -S -c 'print(1)'", "python3", "unproven"],
    ["perl -e 'print 1'", "perl", "unproven"],
    ["node -e 'console.log(1)'", "node", "unproven"],
    ["node x.js", "node", "unproven"],
    ["python3 -I -S x.py", "python3", "unproven"],
    ["bash --noprofile --norc -p -c ls", "bash", "unproven"],
    ["pwsh -c Get-Date", "pwsh", "unproven"],
    ["GIT_SSH_COMMAND='ssh -v' git status", "git", "unproven"],
    ["env PATH=/tmp/tools git status", "env", "unproven"],
    ["export PAGER=cat", "export", "unproven"],
  ] as const)("maps visible code and state syntax independently: %s", (command, program, proof) => {
    const shape = analyzeShellForRules(command);
    expect(shape).toMatchObject({ ok: true });
    if (!shape.ok) throw new Error("Expected a parsed shell command");
    expect(shape.hidden).toEqual([]);
    if (proof !== "static-complete") expect(shape.ordinaryAsk).toEqual(expect.any(String));
    else expect(shape.ordinaryAsk).toBeUndefined();
    expect(evaluateShellRules(command, rules({ allow: [`Bash(${program} *)`] })).decision).toBe(proof === "static-complete" ? "allow" : null);
    if (proof === "literal-evaluation") expect(evaluateShellRules(command, rules({ allow: [`Bash(${command})`] })).decision).toBe("allow");
    expect(proveLiteralShell(command)).toMatchObject({ proven: proof !== "unproven" });
    for (const restriction of [{ deny: ["Bash(rm *)"] }, { ask: ["Bash(rm *)"] }]) {
      expect(evaluateShellRules(command, rules(restriction)).decision).toBeNull();
    }
  });

  it.each([
    "$COMMAND arg",
    "env $COMMAND arg",
    "python -c \"$CODE\"",
    "node \"$SCRIPT\"",
    "GIT_SSH_COMMAND=\"$COMMAND\" git status",
    "env PATH=\"$RUNTIME_PATH\" git status",
    "export PAGER=\"$COMMAND\"",
    "echo $((count))",
    "case x in x) echo hi;; esac",
    "echo 'unterminated",
  ])("retains ordinary approval for unresolved bindings or analysis: %s", (command) => {
    const shape = analyzeShellForRules(command);
    if (!shape.ok) expect(shape.reason).toEqual(expect.any(String));
    expect(proveLiteralShell(command)).toMatchObject({ proven: false });
  });

  it.each([
    ["npx@10 helper", "Bash(npx@10 helper *)"],
    ["npm@10 exec helper", "Bash(npm@10 exec helper *)"],
  ])("keeps versioned runner prefixes visible but not allow-proven: %s", (command, pattern) => {
    expect(analyzeShellForRules(command)).toMatchObject({ ok: true, hidden: [], ordinaryAsk: "opaque runner prefix" });
    expect(evaluateShellRules(command, rules({ allow: [pattern] })).decision).toBeNull();
    expect(evaluateShellRules(command, rules({ ask: [pattern] })).decision).toBe("ask");
    expect(evaluateShellRules(command, rules({ deny: [pattern] })).decision).toBe("deny");
    expect(evaluateShellRules(command, rules({ allow: ["Bash(helper *)"] })).decision).toBeNull();
  });

  it("requires every subcommand of a compound command to be covered", () => {
    const set = rules({ allow: ["Bash(git status *)", "Bash(ls *)"] });
    expect(evaluateShellRules("git status && ls -la | ls", set).decision).toBeNull();
    expect(evaluateShellRules("git status; ls || git status -s", set).decision).toBeNull();
    const known = rules({ allow: ["Bash(printf *)", "Bash(ls *)"] });
    expect(evaluateShellRules("printf ready && ls -la | ls", known).decision).toBe("allow");
    expect(evaluateShellRules("printf ready; ls || printf other", known).decision).toBe("allow");
    expect(evaluateShellRules("git status && curl https://x.test", set).decision).toBeNull();
    expect(evaluateShellRules("(git status) & curl x", set).decision).toBeNull();
    expect(evaluateShellRules("for f in a b; do ls $f; done", set).decision).toBeNull();
    expect(evaluateShellRules("for f in a b; do rm $f; done", set).decision).toBeNull();
  });

  it("never allows through substitutions, env injection, write redirects or function definitions", () => {
    const set = rules({ allow: ["Bash(echo *)", "Bash(git status *)"] });
    expect(evaluateShellRules("echo $(git status)", set).decision).toBeNull();
    expect(evaluateShellRules("echo `git status`", set).decision).toBeNull();
    expect(evaluateShellRules("GIT_DIR=/tmp/x git status", set).decision).toBeNull();
    expect(evaluateShellRules("PATH=/tmp/evil; git status", set).decision).toBeNull();
    expect(evaluateShellRules("echo hi > ~/.bashrc", set).decision).toBeNull();
    expect(evaluateShellRules("echo hi > /dev/null", set).decision).toBeNull();
    expect(evaluateShellRules("echo hi 2>&1", set).decision).toBeNull();
    expect(evaluateShellRules("git() { rm -rf ~; }; git status", set).decision).toBeNull();
    expect(evaluateShellRules("$CMD status", set).decision).toBeNull();
  });

  it("unparseable or unsupported input matches no allow rule", () => {
    const set = rules({ allow: ["Bash(echo *)"] });
    expect(evaluateShellRules("echo 'unterminated", set).decision).toBeNull();
    expect(evaluateShellRules("case x in x) echo hi;; esac", set).decision).toBeNull();
    expect(analyzeShellForRules("echo 'unterminated").ok).toBe(false);
  });

  it("floor: a destructive command is never allowed, whatever the rules say", () => {
    const set = rules({ allow: ["Bash(rm *)", "Bash(chmod *)", "Bash(dd *)"] });
    expect(evaluateShellRules("rm -rf build", set)).toMatchObject({ decision: null, reason: "destructive command (floor)" });
    expect(evaluateShellRules("chmod 777 x", set).decision).toBeNull();
    expect(evaluateShellRules("dd if=/dev/zero of=/dev/disk0", set).decision).toBeNull();
    expect(evaluateShellRules("rm build.log", set).decision).toBe("allow");
  });

  it("deny > ask > allow regardless of order or specificity", () => {
    const set = rules({ allow: ["Bash(git push *)"], ask: ["Bash(git *)"], deny: ["Bash(git push --force *)"] });
    expect(evaluateShellRules("git push --force origin", set)).toMatchObject({ decision: "deny", pattern: "Bash(git push --force *)" });
    expect(evaluateShellRules("git push origin", set)).toMatchObject({ decision: "ask", askMatch: "Bash(git *)", analysisComplete: true });
  });

  it("deny/ask see inside $(), subshells, loops, functions and through wrappers", () => {
    const set = rules({ deny: ["Bash(rm *)"] });
    for (const command of [
      "echo $(rm -f x)",
      "echo `rm x`",
      "(cd /tmp && rm x)",
      "for f in *; do rm \"$f\"; done",
      "while true; do rm x; done",
      "if true; then rm x; fi",
      "f() { rm x; }",
      "cat <(rm x)",
      "sudo rm x",
      "sudo -u root rm x",
      "env A=1 rm x",
      "timeout 5 rm x",
      "/bin/rm x",
      "X=$(rm x)",
    ]) {
      expect(evaluateShellRules(command, set).decision, command).toBe("deny");
    }
    expect(evaluateShellRules("echo rm", set).decision).toBeNull();
  });

  it("reports incomplete restriction analysis without an ask match", () => {
    const set = rules({ deny: ["Bash(rm *)"], allow: ["Bash(echo *)"] });
    for (const command of [
      "$CMD x",
      "echo 'unterminated",
      "case x in x) rm y;; esac",
    ]) {
      expect(evaluateShellRules(command, set), command).toMatchObject({ decision: null, analysisComplete: false });
    }
    expect(evaluateShellRules("python3 -c 'import os'", set).decision).toBeNull();
    // Without any deny/ask rule, the same input is simply not allowed.
    expect(evaluateShellRules("bash -c 'rm x'", rules({ allow: ["Bash(echo *)"] })).decision).toBeNull();
    // deny > ask: a deny match on a visible command is not demoted by hidden code.
    expect(evaluateShellRules("eval rm x", set)).toMatchObject({ decision: "deny", pattern: "Bash(rm *)" });
    expect(evaluateShellRules("rm x; bash -c 'ls'", set)).toMatchObject({ decision: "deny", pattern: "Bash(rm *)" });
  });

  it("retains a visible ask match alongside an opaque command", () => {
    const ask = ["Bash(printf *)"];
    const command = 'printf visible; "$COMMAND"';
    expect(evaluateShellRules(command, rules({ ask })))
      .toMatchObject({ decision: "ask", askMatch: ask[0], analysisComplete: false });
    expect(evaluateShellRules(command, rules({ ask, deny: ask })))
      .toMatchObject({ decision: "deny", pattern: ask[0], analysisComplete: false });
  });

  it("sees a denied program behind busybox", () => {
    const set = rules({ deny: ["Bash(rm *)"] });
    expect(evaluateShellRules("busybox rm -rf x", set).decision).toBe("deny");
    expect(evaluateShellRules("env A=1 busybox rm x", set).decision).toBe("deny");
  });

  it("security review: deny/ask see through a multi-verb tool's global options", () => {
    const set = rules({ deny: ["Bash(git push *)"], ask: ["Bash(kubectl delete *)"] });
    expect(evaluateShellRules("git -C . push origin", set).decision).toBe("deny");
    expect(evaluateShellRules("git -c core.x=1 --no-pager push", set).decision).toBe("deny");
    expect(evaluateShellRules("kubectl -n prod delete pod x", set).decision).toBe("ask");
    expect(evaluateShellRules("git -C . status", set).decision).toBeNull();
  });

  it("refuses literal interpreter files without executable startup proof", () => {
    const set = rules({ deny: ["Bash(rm *)"], allow: ["Bash(python3 -I -S scripts/build.py)"] });
    expect(evaluateShellRules("python3 -I -S scripts/build.py", set).decision).toBeNull();
    expect(evaluateShellRules("python3 -I -S scripts/build.py", rules({ allow: ["Bash(python3 -I -S scripts/build.py)"] })).decision).toBeNull();
    expect(analyzeShellForRules("node --version")).toMatchObject({ ok: true, hidden: [] });
    expect(evaluateShellRules("bun run build", rules({ deny: ["Bash(rm *)"], allow: ["Bash(bun run build)"] })).decision).toBeNull();
    expect(evaluateShellRules("bun run build", rules({ ask: ["Bash(bun run build)"] })).decision).toBe("ask");
    expect(evaluateShellRules("bun run build", rules({ deny: ["Bash(bun run build)"] })).decision).toBe("deny");
  });
});

describe("security review: arithmetic evaluation of a variable is hidden code", () => {
  // Bash arithmetic evaluates a variable's value as an expression; an array subscript inside it runs command substitutions.
  it.each([
    "x='a[$(rm -rf y)]'; echo $((x))",
    "echo $((x+1))",
    "echo $((a[$(rm x)]))",
    "(( x > 1 ))",
    "let x=y+1",
    "[[ $x -eq 1 ]]",
    "[[ 1 -lt x ]]",
    "[[ \"$(cat n)\" -ge 2 ]]",
    "declare -i n=$y",
    "local -i q=$y",
    "echo ${a[$x]}",
    "echo ${s:$o:2}",
  ])("reports incomplete analysis for %j", (command) => {
    const set = rules({ deny: ["Bash(rm *)"], allow: ["Bash(echo *)", "Bash(test *)", "Bash(let *)", "Bash(declare *)", "Bash(local *)"] });
    expect(evaluateShellRules(command, set)).toMatchObject({ decision: null, analysisComplete: false });
    expect(evaluateShellRules(command, rules({ allow: ["Bash(echo *)", "Bash(test *)"] })).decision).toBeNull();
  });

  it.each([
    "echo $((1+2))",
    "echo $((10 * 2))",
    "[[ 1 -eq 1 ]]",
    "[[ a == b ]]",
    "echo ${a[1]}",
  ])("visible expressions remain outside literal rule coverage: %j", (command) => {
    expect(analyzeShellForRules(command)).toMatchObject({ ok: true, hidden: [] });
    expect(evaluateShellRules(command, rules({ deny: ["Bash(rm *)"], allow: ["Bash(echo *)", "Bash(test *)"] })).decision).toBeNull();
  });
});

describe("bounded prefix suggestions", () => {
  it.each([["git"], ["bash", "-c"], ["/bin/bash", "-lc"], ["node", "-e"], ["npm", "run"], ["pwsh", "-EncodedCommand"], ["rm"]])("refuses broad wildcard %j but permits exact consent", (...tokens) => {
    expect(refusedShellPrefix(tokens)).toBe("broad-prefix");
    expect(refusedShellPrefix(tokens, false)).toBeNull();
  });
  it.each([
    [["git", "status", "--short"], ["git", "status", "--short"]],
    [["npm", "run", "build"], ["npm", "run", "build"]],
    [["node", "scripts/build.mjs"], ["node", "scripts/build.mjs"]],
    [["grep", "-r", "term", "src"], ["grep", "-r", "term", "src"]],
    [["kubectl", "get", "pods"], ["kubectl", "get", "pods"]],
  ])("retains the complete bounded argv for %j", (argv, expected) => {
    expect(suggestShellPrefix(argv)).toEqual(expected);
  });
  it.each(["git log --ext-diff", "rg --hostname-bin=./helper term src", "find . -fprint output", "kubectl --context dev get pods", "npm run build --script-shell=./shell"])("keeps an uncatalogued escape under restrictions without allow proof: %s", (command) => {
    const head = command.split(" ")[0]!;
    const pattern = head === "git" ? "Bash(git log *)" : `Bash(${head} *)`;
    expect(evaluateShellRules(command, rules({ allow: [pattern] })).decision).toBeNull();
    expect(evaluateShellRules(command, rules({ ask: [pattern] })).decision).toBe("ask");
    expect(evaluateShellRules(command, rules({ deny: [pattern] })).decision).toBe("deny");
  });
});

describe("the command behind a carrier", () => {
  const decide = (command: string) => evaluateShellRules(command, rules({ deny: ["Bash(rm *)"] })).decision;
  it.each([
    "npx rm a.ts", "npx -y rm a.ts", "npm exec -- rm a.ts", "uv run rm a.ts", "find . -exec rm {} ';'", "find . -exec rm {} +", "arch -arm64 rm a.ts", "arch -arch x86_64 rm a.ts", "wsl rm /home/example/x",
    "ssh host 'rm x'", "ssh host rm x", "ssh -p 22 -o A=b me@host 'cd a && rm x'", "ssh -vp 22 host rm x", "docker exec c rm x", "docker exec -it -u root -e A=1 c rm x", "docker -H tcp://h exec c sh -c 'rm x'",
    "timeout 5 npx rm a.ts", "bash -c 'npx rm a.ts'",
  ])("is the one a deny rule names: %s", (command) => { expect(decide(command)).toBe("deny"); });

  it.each([
    "foo rm x", "./tool rm x", "python -c 'rm x'", "flock f git commit -m 'rm x'", "npx eslint rm x", "find . -name rm", "ssh rm ls", "ssh -l rm host ls", "docker exec rm ls x", "docker exec c grep rm x", "docker run rm x", "docker ps", "arch -arm64 grep rm x", "arch -arch x86_64 grep rm x",
  ])("is not a word that only stands in the line: %s", (command) => { expect(decide(command)).toBeNull(); });

  it("ends where `find` ends it", () => {
    for (const command of ["find . -exec npm test ';'", "find . -exec npm test ';' -print"]) expect(evaluateShellRules(command, rules({ deny: ["Bash(npm test)"] })).decision, command).toBe("deny");
  });
});

describe("the fixed text given to a nested shell (owner decision 2026-12-25)", () => {
  const written = ["bash -c 'rm x'", "sh -c 'rm x'", "sh -lc 'rm x'", "env sh -c 'rm x'", "bash -euo pipefail -c 'rm x'", "bash --rcfile f -c 'rm x'", "eval 'rm x'", "/bin/bash -c 'cd a && rm x'", "timeout 5 sh -c 'rm x'", "sudo -u root bash -c 'rm x'", "xargs -I{} sh -c 'rm {}'", "bash -c \"bash -c 'rm x'\"",
    "if true; then bash -c 'rm x'; fi", "sh <<'EOF'\nrm x\nEOF", "bash -s <<EOF\necho a\nrm x\nEOF", "env sh <<'EOF'\nrm x\nEOF"];

  it.each(written)("a deny rule judges it: %s", (command) => {
    expect(evaluateShellRules(command, rules({ deny: ["Bash(rm *)"] }))).toMatchObject({ decision: "deny", pattern: "Bash(rm *)" });
  });

  // The whole list: a wrapper that moves from one side to the other shows here.
  it.each([
    ["runs", [
      "su -c 'rm x'", "su u -c 'rm x'", "su --command='rm x'", "sg g 'rm x'", "sg g -c 'rm x'", "runuser -c 'rm x' u", "runuser -u u -- rm x",
      "script -c 'rm x' out", "script -qc 'rm x'", "script -q out rm x", "parallel 'rm x' ::: 1", "parallel 'rm {}' ::: 1", "parallel rm ::: x",
      "flock f -c 'rm x'", "flock f 'rm x'", "flock f rm x", "watch 'rm x'", "watch -n 1 'rm x'", "watch rm x",
      "env -S 'rm x'", "env -S'rm x'", "env -iS 'rm x'", "env --split-string='rm x'", "env -S rm x", "env A=1 rm x",
      "timeout 5 rm x", "nohup rm x", "nice rm x", "time rm x", "stdbuf -o0 rm x", "setsid rm x", "sudo rm x", "doas rm x", "exec rm x", "command rm x", "busybox rm x",
      "xargs rm x", "xargs sh -c 'rm x'", "find . -exec rm x ';'", "find . -exec sh -c 'rm x' ';'", "eval 'rm x'", "trap 'rm x' EXIT", "npx -c 'rm x'",
      "git bisect run rm x", "git rebase -x 'rm x' main", "git submodule foreach 'rm x'",
      // The text of a package runner, behind any wrapper.
      "npx -c 'rm x'", "timeout 60 npx -c 'rm x'", "env npx --call 'rm x'", "sudo npm exec -c 'rm x'", "nice npx -p p -c 'rm x'", "timeout 5 find . -exec rm x ';'", "cmd /c rm x", "cmd //c rm x", "timeout 5 powershell -Command rm x", "unshare -p rm x",
      // `script` joins the words behind `--` for a shell, `su` hands it the words behind the user.
      "script -q f -- echo 'y; rm x'", "su b -- -c 'rm x'",
      // The text starts its parameters, which are the words behind it.
      `sh -c '"$@"' x rm a`, `npx sh -c '"$@"' sh -c 'rm a'`, `sh -c '$1 a' x rm`, `sh -c '$0 a' rm`, `sh -c 'shift; "$@"' x y rm a`, `sh -c 'timeout 5 "$@"' x rm a`, `bash -s rm a <<< '"$@"'`,
      `bash -c 'for c in "$@"; do $c a; done' x rm`, `bash -c 'sh -c "$1"' x 'rm a'`, `bash -c 'eval "$1"' x 'rm a'`, `bash -c 'trap "$1" EXIT' x 'rm a'`, `bash -c 'printf %s "$1" | sh' x 'rm a'`,
      // A text that holds a `$` may hand its parameters to any shell, so a command behind it is read.
      ...['for c in "$@"; do sh -c "$c"; done', 'bash -c "$@"', 'sh -c "$1"', 'bash -c "$*"', 'echo "$*" | sh', 'printf "%s\n" "$*" | bash', 'bash <<< "$*"', 'ssh h "$@"', 'ssh h "$*"', 'echo "$1"', 'x=$#; echo $x'].map((text) => `bash -c '${text}' sh -c 'rm a'`),
      `find . -exec sh -c 'ssh h "$@"' sh rm a {} +`, `sh -c 'ssh h "$*"' sh rm a`, `flock f pwsh -c 'rm a'`, `script -q f pwsh -c 'rm a'`, `runuser -u b -- pwsh -c 'rm a'`,
      `bash -c "$T" sh -c 'rm a'`, `timeout 5 bash -c 'ssh h "$@"' sh -c 'rm a'`, `find . -exec sh -c 'cat "$1"' rm {} ';'`,
      `set -- rm a; "$@"`, `bash -c 'set -- rm a; "$@"'`, `f() { "$@"; }; f rm a`,
      // A program whose own language starts another one.
      "sqlite3 :memory: '.shell rm x'", "sed -e '1e rm x' f", "timeout 5 sed '1e rm x' f", "find . -exec sed '1e rm x' {} +",
    ]],
    ["may run", [
      // Harmless as far as Ave knows, but the reading by the words alone finds the command, and that counts.
      "npx sh -c 'echo hi' sh -c 'rm a'", "bash -c 'echo hi; ls | wc -l' sh -c 'rm a'", "script -q f echo 'rm x'", "bash -c '-x; rm x'", "command -v sh -c 'rm x'",
    ]],
    ["does not run", [
      "bash x.sh 'rm x'", "bash x.sh -c 'rm x'", "timeout 5 'rm x'", "nohup 'rm x'", "nice 'rm x'", "sudo 'rm x'", "xargs 'rm x'", "env A='rm x' true", "env 'rm x'",
      // The words behind a script belong to it, and a package is no command.
      "bash -x deploy.sh rm x", `sh -c 'echo "$@"' x rm a`, `bash -c 'for f; do cat "$f"; done' x rm a`, `set -- rm a; echo "$@"`, `f() { echo "$@"; }; f rm a`, `set -e; "$X" a`,
      // Everyday lines that hand their parameters on.
      `npm run x -- "$@"`, `docker run --rm img "$@"`, `bash -c 'npm run x -- "$@"' x a b`, `log() { echo "+ $*"; }; log rm a; npm test`, `run() { echo "+ $*"; "$@"; }; run npm run build`,
      `for f in *.ts; do npx prettier "$f"; done`, `set -euo pipefail; for f in *.ts; do npx prettier "$f"; done`, `set -- a b; npm test -- "$@"`, `find . -name '*.ts' -exec sh -c 'npx prettier "$1"' _ {} ';'`, `find . -exec sh -c 'cat "$1"' _ {} ';'`, `bash -c 'x=$1; echo $x' _ rm`, "bash -e ./ctl.sh rm x", "uv run --with rm python a.py", "npx -p rm tool x",
      "sed 's/rm x/y/' f", "sqlite3 a.db 'rm x'",
      "node x.js 'rm x'", "git commit -m 'rm x'", "echo 'rm x'", "find . -name 'rm x'",
    ]],
  ] as const)("a wrapper %s the text that a deny rule names", (kind, commands) => {
    const answers = commands.map((command) => [command, evaluateShellRules(command, rules({ deny: ["Bash(rm *)"] })).decision]);
    expect(answers).toEqual(commands.map((command) => [command, kind === "does not run" ? null : "deny"]));
  });

  it("leaves other text, and text that no shell runs, alone", () => {
    for (const command of ["bash -c 'echo hi'", "bash -c 'echo rm x'", "echo 'rm x'", "cat <<'EOF'\nrm x\nEOF", "sh script.sh <<'EOF'\nrm x\nEOF", "bash -c 'cat' <<'EOF'\nrm x\nEOF", "bash -c \"$X\"", "bash script.sh", "bash script.sh -c 'rm x'", "sh -e ./script.sh -c 'rm x'", "bash -euo pipefail script.sh -c 'rm x'"]) {
      expect(evaluateShellRules(command, rules({ deny: ["Bash(rm *)"] })).decision, command).toBeNull();
    }
  });

  it("refuses a text for PowerShell or cmd only where a word of it may be the denied command", () => {
    const answer = (command: string, pattern: string) => evaluateShellRules(command, rules({ deny: [pattern] }));
    for (const command of ["pwsh -c 'rm x'", "timeout 5 pwsh -c 'rm x'", "powershell -Command 'cd a; Remove-Item x'", "powershell 'rm x'", "cmd /c 'rm x'", "cmd //c 'cd a && /bin/rm.exe x'", "pwsh -c 'dir | % { rm $_ }'",
      "pwsh -c '& $x a'", "pwsh -c '& (gcm r*) x'", "pwsh -c '. $x'", "pwsh -c 'iex $x'", "pwsh -c 'Invoke-Expression $x'", "pwsh -c 'r`m x'", "cmd /c 'r^m x'", "cmd /c '%X% a'", "cmd /c %X%", "pwsh -c rm -f x", "pwsh -c 'rm -f x'", "cmd /c rm /f x", "powershell rm -f x"]) expect(answer(command, "Bash(rm *)").decision, command).toBe("deny");
    for (const command of ["powershell -Command 'Get-ChildItem src'", "pwsh -NoProfile -c 'npm test'", "cmd //c 'npm run build'", "pwsh -c 'dir | % { $_.Name }'", "pwsh -c '(Get-Content a.txt).Length'", "pwsh -c '$a = 1; $a + 1'", "pwsh -File 'my rm.ps1' rm", "cmd /c 'echo %PATH%'"]) expect(answer(command, "Bash(rm *)").decision, command).toBeNull();
    expect(answer("pwsh -c 'git push origin'", "Bash(git push *)").decision).toBe("deny");
    expect(answer("pwsh -c 'git $verb'", "Bash(git push *)").decision).toBe("deny");
    expect(answer("pwsh -c 'git status'", "Bash(git push *)").decision).toBeNull();
    expect(answer("pwsh -c 'Remove-Item x'", "Bash(rm *)")).toMatchObject({ maybe: "Remove-Item", pattern: "Bash(rm *)" });
  });

  it("compares a deny rule with the first words of each command in a text for PowerShell or cmd", () => {
    const answer = (command: string, pattern = "Bash(git push *)") => evaluateShellRules(command, rules({ deny: [pattern] })).decision;
    for (const command of [
      "pwsh -c 'git commit -m \"$m\"'", "pwsh -c 'git commit -m \"fix (x)\"'", "pwsh -c 'git log --format=%h'", "cmd //c 'git log --format=%h'", "cmd /c 'git log --format=%h'", "pwsh -c 'git -C $d status'", "pwsh -c 'git stash push -m x'", "pwsh -c 'git log --grep push'",
      "cmd /c 'git log --grep push'", "pwsh -c 'npm test && (echo ok)'", "pwsh -c 'git diff HEAD^1'", "cmd /c 'git diff HEAD^1'", "pwsh -c 'git status; echo push'", "cmd /c 'echo git push'", "powershell -NoProfile -ExecutionPolicy Bypass 'git status'", "cmd /c 'if exist a git status'",
    ]) expect(answer(command), command).toBeNull();
    for (const command of [
      "pwsh -c 'git push origin'", "pwsh -c 'git $verb'", "pwsh -c 'git -C $d push'", "pwsh -c 'git -C d push origin'", "pwsh -c 'npm test && git push'", "pwsh -c 'if ($a) { git push }'", "pwsh -c 'g`it push'", "pwsh -c 'cmd /c git push'", "powershell -NoProfile -ExecutionPolicy Bypass 'git push'",
      "cmd /c 'git %A%'", "cmd /c 'git p^ush'", "cmd /c 'npm test & git push'", "cmd /c 'npm test && (git push)'", "cmd /c '@git push'", "cmd /c 'call git push'", "cmd /c 'if exist a git push'", "cmd /c 'for %i in (a b) do git push'", "cmd /s /c 'git push'", "cmd /c '\"C:/Program Files/Git/git.exe\" push'",
      "cmd /c 'git -C d push'", "cmd /v:on /c 'git !A!'", "cmd /c git push origin",
    ]) expect(answer(command), command).toBe("deny");
    // cmd and PowerShell have their own names for `rm`.
    for (const command of ["cmd /c del x", "cmd /c erase x", "cmd /c rd x", "cmd //c del x", "pwsh -c del x", "pwsh -c ri x"]) expect(answer(command, "Bash(rm *)"), command).toBe("deny");
    for (const command of ["cmd /c dir x", "cmd /c type x", "pwsh -c dir"]) expect(answer(command, "Bash(rm *)"), command).toBeNull();
  });

  it("lets a command in a text go only where the whole line is one command that keeps its words", () => {
    const answer = (command: string) => evaluateShellRules(command, rules({ deny: ["Bash(rm *)"] })).decision;
    for (const command of ["flock f git commit -m 'rm a'", "flock f git commit -qam 'rm a'", "flock f git commit --message='rm a' b", "flock f grep 'rm a' b", "flock f grep -rn -e 'rm a' b", "flock f rg 'rm a'", "flock f echo 'x; rm a'", "flock f printf 'rm a\\n'", "/usr/bin/flock f /bin/echo 'rm a'"]) expect(answer(command), command).toBeNull();
    for (const command of [
      // A script may run the words it gets.
      "flock f bash s.sh 'rm a'", "flock f bash -x ./s.sh 'rm a'", "flock f sh ./wait-for-it.sh db:1 -- sh -c 'rm a'", "flock f bash ./docker-entrypoint.sh sh -c 'rm a'", "flock f bash ./node_modules/.bin/concurrently 'rm a'",
      // These are programs of the project, or ones that need more than a name to judge.
      "flock f ./echo 'rm a'", "flock f bin/printf 'rm a'", "flock f node_modules/.bin/echo 'rm a'", "./flock f echo 'rm a'", "runuser -u b -- grep 'rm a' f", "runuser -w -u x echo -c 'rm a'", "flock f printf -v 'rm a' x",
      "flock f nodemon --exec 'rm a'", "flock f concurrently 'rm a' ls", "flock f anything 'rm a'", "git bisect run bash -c 'rm a'", "flock f sh -c 'ssh h \"$@\"' sh 'rm a'", "flock f sh -c 'awk \"BEGIN{system(\\\"$*\\\")}\"' sh 'rm a'",
      "flock f git -c x=y commit -m 'rm a'", "flock f git rebase --exec 'rm a' main", "flock f git commit -m x 'rm a'", "flock f rg --pre 'rm a' x", "flock f grep x 'rm a'", "flock f echo 'rm a' | sh", "flock f echo 'rm a'; ls", "X=1 flock f echo 'rm a'", "flock f echo 'rm a' > s.sh",
      "flock f echo \"$X\" 'rm a'", "watch echo 'rm a'", "su b -- echo 'rm a'", "runuser b echo 'rm a'", "flock 'rm a' echo x", "flock f bash -c 'rm a'", "flock f bash sh 'rm a'", "flock f bash /dev/stdin 'rm a'", "flock f bash -O extglob s.sh 'rm a'", "flock f python -c 'rm a'"]) expect(answer(command), command).toBe("deny");
  });

  it("asks the floor of the reading in one place, and always", () => {
    const root = join(process.cwd(), "src");
    const uses = readdirSync(root, { recursive: true, encoding: "utf8" }).map((file) => file.replaceAll("\\", "/"))
      .filter((file) => /\.tsx?$/u.test(file) && !file.split("/").includes("__tests__") && file !== "permissions/rules/command-line-floor.ts")
      .flatMap((file) => (readFileSync(join(root, file), "utf8").match(/command-line-floor|\breadCommandLineFloor\(/gu) ?? []).map((use) => `${file} ${use}`));
    expect(uses).toEqual(["permissions/rules/project-work.ts command-line-floor", "permissions/rules/project-work.ts readCommandLineFloor("]);
    // It shares nothing with the other reading, so a change there cannot let go of what it finds.
    expect(readFileSync(join(root, "permissions/rules/command-line-floor.ts"), "utf8")).not.toMatch(/from "\.\/project-work/u);
    for (const command of ["flock f anything 'rm a'", "npx sh -c 'echo hi' sh -c 'rm a'", "git bisect run bash -c 'rm a'", "ls; flock f 'rm a'"]) {
      const analysis = analyzeShell(command);
      if (!analysis.ok) throw new Error(command);
      const read = readCommandLineText(analysis.program), floor = readCommandLineFloor(analysis.program);
      expect(floor.handedOn.length, command).toBeGreaterThan(0);
      expect(read.carried, command).toEqual(expect.arrayContaining([...floor.handedOn]));
    }
  });

  it("reads a long line of shells that start their parameters without trying every pair", () => {
    const shells = `sh -c '"$@"' `.repeat(700), analysis = analyzeShell(`${shells}rm a`);
    if (!analysis.ok) throw new Error(analysis.reason);
    const { commands, carried } = readCommandLineText(analysis.program);
    expect(commands.length).toBeLessThan(10_000);
    expect(carried.some((argv) => argv[0] === "rm")).toBe(true);
  });

  it("gives ask and allow rules nothing", () => {
    for (const command of ["bash -c 'npm test'", "sh -c 'npm test'", "bash -c 'npm test && echo x'", "npm test; bash -c 'npm test'", "sh <<'EOF'\nnpm test\nEOF"]) {
      for (const deny of [[], ["Bash(rm *)"]]) expect(evaluateShellRules(command, rules({ allow: ["Bash(npm test)", "Bash(npm *)", "Bash(echo *)"], deny })).decision, command).toBeNull();
    }
    for (const command of written.slice(0, 5)) expect(evaluateShellRules(command, rules({ ask: ["Bash(rm *)"] })).decision, command).toBeNull();
  });
});
