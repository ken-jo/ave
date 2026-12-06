import { typeLineAtPrompt } from "../../main/terminal/pty-manager.js";
import { bindRemoteControllerToSession } from "../../shared/chat-origin.js";
import { runWithEffectGateContext } from "../../permissions/effect-enforcement.js";
import { terminalSessionFixture } from "../../__tests__/support/terminal-session-fixtures.js";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { withSourceHostResources } from "../../__tests__/support/source-host-resources.js";
import { mkdirSync, mkdtempSync, realpathSync, renameSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pinWindowsPaths } from "../../shared/windows-path-facts.js";
import type { HostTerminalControlState } from "../../shared/terminal-session.js";
import type { HostTerminalDisclosure } from "../../main/terminal/host-terminal-control.js";
import {
  createTerminalRunTool,
  isCanonicalTerminalRunTool,
  terminalCommandScopeOf,
  type TerminalRunToolDeps,
  type TerminalCommandMismatch,
} from "../terminal-run.js";
import {
  TerminalBlockTracker,
  registerTerminalBlockTracker,
  __resetTerminalBlocksForTest,
} from "../../main/terminal/terminal-blocks.js";
import { APPROVAL_MEMORY_SCOPE_METADATA_KEY } from "../approval-memory-context.js";
import { sha256Hex } from "../../lib/hex-digest-equal.js";
import type { ApprovalMemoryScope } from "../../shared/permissions-events.js";
import { ToolUnavailableError, type ToolExecutionContext } from "../types.js";
import { ToolRegistry } from "../registry.js";
import { runWithHostTerminalTurn } from "../host-terminal-turn.js";
import { PATH_POLICY_DECISION_MISMATCH_ERROR } from "../../permissions/execution-router.js";
import { canonicalizePathForMatch } from "../../permissions/sensitive-paths.js";
import { TERMINAL_TEST_NONCE, terminalMarker } from "../../__tests__/support/terminal-markers.js";

import { TERMINAL_CALLBACK_COMMANDS, TERMINAL_PRINT_DATA_COMMANDS, TERMINAL_PRINT_FORMAT_COMMANDS, TERMINAL_PRINT_TARGET_COMMANDS, TERMINAL_PRINTF_DATA_COMMANDS, TERMINAL_PRINTF_UNCHECKED_COMMANDS, TERMINAL_REGISTRY_COMMANDS } from "../../__tests__/support/terminal-registry-commands.js";
import { terminalCommandTextProblem } from "../../shared/terminal-command-text.js";
import { getLocale, setLocale } from "../../i18n/runtime.js";
import { loadLocaleMessages } from "../../i18n/messages/index.js";
import { t } from "../../i18n/index.js";

// Windows path admission pins through the shipped path-kind helper; boot configures its resources first.
withSourceHostResources();

describe("terminal executable registries", () => {
  it.each(TERMINAL_REGISTRY_COMMANDS)("refuses mutation: %s", (command) => {
    expect(terminalCommandTextProblem(command)).not.toBeNull();
  });
});

describe("terminal shell callbacks", () => {
  it.each(TERMINAL_CALLBACK_COMMANDS)("refuses callback execution or assignment: %s", (command) => {
    expect(terminalCommandTextProblem(command)).not.toBeNull();
  });

  it.each([
    "mapfile -t -n1 lines < list",
    "readarray -tn1 lines < list",
    "mapfile -dC lines < list",
    "readarray -d C lines < list",
    "mapfile -- lines < list",
    "printf '%%n %s' PATH",
    "printf '%d' 42",
    "printf '%.2f' 1.25",
    "printf -v 'values[0]' '%s' value",
  ])("allows data without callback evaluation: %s", (command) => {
    expect(terminalCommandTextProblem(command)).toBeNull();
  });
});

describe("terminal formatted output", () => {
  it.each(TERMINAL_PRINT_DATA_COMMANDS)("allows print data after option operands: %s", (command) => {
    expect(terminalCommandTextProblem(command)).toBeNull();
  });

  it.each(TERMINAL_PRINT_FORMAT_COMMANDS)("refuses formatted print after option operands: %s", (command) => {
    expect(terminalCommandTextProblem(command)).toBe("unchecked-construct");
  });

  it.each(TERMINAL_PRINT_TARGET_COMMANDS)("refuses unsafe parsed print targets: %s", (command) => {
    expect(terminalCommandTextProblem(command)).toBe("shell-state");
  });

  it.each(TERMINAL_PRINTF_DATA_COMMANDS)("allows numeric and text operands in their consumed positions: %s", (command) => {
    expect(terminalCommandTextProblem(command)).toBeNull();
  });

  it.each(TERMINAL_PRINTF_UNCHECKED_COMMANDS)("refuses unchecked format evaluation: %s", (command) => {
    expect(terminalCommandTextProblem(command)).toBe("shell-state");
  });
});

const WINDOW = 1;
const NONCE = TERMINAL_TEST_NONCE;
const mark = terminalMarker;
/** A shell that finished a command and shows an empty prompt in `cwd`. */
const promptIn = (cwd: string): string => `${mark("D;0")}${mark(`P;Cwd=${encodeURIComponent(cwd)};Keys=emacs;Paste=1`)}${mark("A")}$ ${mark("B")}`;

function readyTracker(cwd = "/repo"): TerminalBlockTracker {
  const tracker = new TerminalBlockTracker({ nonce: NONCE, marksPromptEnd: true });
  tracker.recordOutput(promptIn(cwd));
  return tracker;
}

/** What the shell prints for one command it ran: the block, then the next prompt. */
function runOutput(command: string, output: string, exit: number, cwd = "/repo"): string {
  return `${command}\r\n${mark(`C;cmdline_url=${encodeURIComponent(command)}`)}${output}${promptIn(cwd).replace(mark("D;0"), mark(`D;${exit}`))}`;
}

function depsWith(overrides: Partial<TerminalRunToolDeps> = {}): TerminalRunToolDeps & {
  mismatches: TerminalCommandMismatch[];
} {
  const mismatches: TerminalCommandMismatch[] = [];
  return {
    windowIdForHostedSession: (sessionId) => (sessionId === "main" ? WINDOW : null),
    liveOriginSessionId: (sessionId) => (sessionId === "child" ? "main" : undefined),
    boundSurface: () => undefined,
    auditMismatch: (mismatch) => { mismatches.push(mismatch); },
    // No host terminal is available unless a test provides one.
    host: {
      session: () => undefined,
      placement: () => undefined,
      shellName: () => undefined,
      control: () => undefined,
      verifyShell: async () => ({ ok: false, reason: "no-terminal", message: "no host terminal" }),
      typeCommand: async () => ({ ok: false, reason: "no-terminal", message: "no host terminal" }),
      waitDisclosure: async () => undefined,
    },
    mismatches,
    ...overrides,
  };
}

const ctxFor = (scope: ApprovalMemoryScope | undefined, sessionId = "main", signal?: AbortSignal, recheck: () => Promise<void> = async () => {}) => ({
  cwd: "/workspace",
  extraAllowedDirectories: [],
  metadata: {
    sessionId,
    ...(scope === undefined ? {} : { [APPROVAL_MEMORY_SCOPE_METADATA_KEY]: scope }),
  },
  // The sealed host execution route the invocation runner hands a host command.
  hostTerminalRoute: { recheck, refusal: () => undefined, onLeaseAbandoned: () => false },
  ...(signal ? { abortSignal: signal } : {}),
}) as unknown as ToolExecutionContext;

function body(output: string): Record<string, unknown> {
  const lines = output.split("\n");
  expect(lines[0]).toBe('<terminal-output trust="untrusted-terminal-data">');
  expect(lines.at(-1)).toBe("</terminal-output>");
  return JSON.parse(lines[2]!) as Record<string, unknown>;
}

afterEach(() => {
  __resetTerminalBlocksForTest();
  vi.useRealTimers();
});

describe("terminal_run", () => {
  it.each([
    ["macOS", "darwin"], ["Linux x64", "linux"], ["Linux arm64", "linux"], ["Windows", "win32"],
  ] as const)("%s refuses terminal_run without a bound pane in attended and headless turns", async (_name, platform) => {
    vi.stubGlobal("process", Object.create(process, { platform: { value: platform } }));
    try {
      const tool = createTerminalRunTool(depsWith());
      for (const turn of [{ sessionId: "main", turnId: "turn-1" }, undefined]) {
        await runWithHostTerminalTurn(turn, async () => {
          await expect(tool.approvalMemoryScope!({ command: "ls" }, { cwd: "/workspace", sessionId: "main" }))
            .rejects.toThrow(ToolUnavailableError);
          await expect(tool.approvalMemoryScope!({ command: "ls" }, { cwd: "/workspace", sessionId: "main" }))
            .rejects.toThrow(/\bbash\b/);
        });
      }
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it("is a canonical builtin in the shell category", () => {
    const tool = createTerminalRunTool(depsWith());
    expect(tool).toMatchObject({ name: "terminal_run", source: "builtin", category: "shell" });
    expect(tool.isReadOnly({ command: "ls" })).toBe(false);
    expect(isCanonicalTerminalRunTool(tool)).toBe(true);
    expect(isCanonicalTerminalRunTool({ ...tool })).toBe(false);
  });

  it.each(["en", "ko"] as const)("describes session authority and ordinary upload guardrails in %s", async locale => {
    const previous = getLocale();
    try {
      await loadLocaleMessages(locale);
      setLocale(locale);
      const tool = createTerminalRunTool(depsWith());
      expect(tool.description).toBe(t("be_terminalRun.toolDescription"));
      expect(tool.description).toContain(locale === "ko" ? "일반 업로드·유출 방지 가드레일" : "ordinary upload/exfiltration guardrails");
      expect(tool.description).toContain(locale === "ko" ? "모두 질문(기본값)" : "asking every time (the default)");
      expect(tool.description).toContain(locale === "ko" ? "이 세션 모두 허용" : "allowing all actions");
      expect(tool.description).toContain(locale === "ko" ? "논리적 일관성을 확인하는 자동 리뷰" : "automatic logical review");
      expect(tool.description).not.toContain(locale === "ko" ? "정확한 호스트 터미널 규칙" : "exact host terminal rule");
    } finally { setLocale(previous); }
  });

  describe("text that would act as keys", () => {
    it.each([
      ["a newline", "ls\nrm -rf ~"],
      ["a carriage return", "ls\rrm -rf ~"],
      ["a tab", "ls\t"],
      ["an escape sequence", "echo \u001b[200~hi\u001b[201~"],
      ["Ctrl-C", "ls\u0003"],
      ["a C1 control", "ls\u009b31m"],
      ["a bidirectional override", "echo \u202esafe"],
      ["a zero-width space", "rm\u200b -rf build"],
      ["history expansion", "echo !!"],
      ["quick substitution", "^ls^rm"],
      ["an open quote", "echo \"unterminated"],
      ["a trailing backslash", "echo hi \\"],
      ["a here-document", "cat <<EOF"],
    ])("refuses %s before any approval is asked", async (_label, command) => {
      const deps = depsWith();
      const tool = createTerminalRunTool(deps);
      await expect(Promise.resolve().then(() => tool.approvalMemoryScope!({ command }, { cwd: "/workspace", sessionId: "main" }))).rejects.toThrow();
      const result = await tool.execute({ command }, ctxFor(undefined));
      expect(result.isError).toBe(true);
    });

    // Each of these reads differently to the permission rules (bash) than to the terminal's interactive zsh, hides from the card, or outlives the command in the user's shell.
    it.each([
      ["a # comment zsh may run as text", "echo SAFE # ; echo PWNED", /# comment/],
      ["a # comment hiding an rm", "ls # ; rm -rf build", /# comment/],
      ["a comment after an operator", "ls;#x", /# comment/],
      ["a comment after a word", "a #b", /# comment/],
      ["a comment directly after ;", "a;#b", /# comment/],
      ["a comment after a quoted expansion", "echo \"${x#p}\" # ; rm -rf build", /# comment/],
      ["a comment after an expansion holding a quoted brace", "echo ${x:-\"}\"} # ; rm -rf build", /# comment/],
      ["a comment after an ANSI-C quote holding an escaped quote", "echo $'\\'' # x '", /# comment/],
      ["an =command path lookup", "=rm -rf build", /starting with =/],
      ["an =command behind builtin", "builtin =rm x", /starting with =/],
      ["nocorrect", "nocorrect rm -rf build", /nocorrect/],
      ["noglob", "noglob ls *", /noglob/],
      ["the r history re-run", "r ls=rm", /r\/fc history re-run/],
      ["the fc history re-run", "fc -e - ls", /r\/fc history re-run/],
      // Found by terminal-command-differential.test.ts: zsh ran something else.
      ["a zsh =path argument", "ls =rm", /zsh and bash run differently/],
      ["a zsh =path argument behind command", "command echo =ls", /zsh and bash run differently/],
      ["a zsh =path redirect target", "echo x > =ls", /zsh and bash run differently/],
      ["a zsh =path loop value", "for f in =ls; do echo $f; done", /zsh and bash run differently/],
      ["a == outside [[", "[ a == b ]", /zsh and bash run differently/],
      ["a zsh $= split flag", "echo $=x", /zsh and bash run differently/],
      ["a zsh $+ set flag in double quotes", "echo \"$+x\"", /zsh and bash run differently/],
      ["a zsh ${~} glob flag", "echo ${~x}", /zsh and bash run differently/],
      ["a zsh $^ flag", "echo $^x", /zsh and bash run differently/],
      ["zsh repeat", "repeat 2 rm x", /zsh and bash run differently/],
      ["the zsh - precommand modifier", "- rm x", /zsh and bash run differently/],
      ["an assignment after command", "command FOO=1 npm test", /zsh and bash run differently/],
      ["redirections alone (zsh runs cat)", "> out.txt", /zsh and bash run differently/],
      ["an input redirection alone (zsh runs a pager)", "< a.txt", /zsh and bash run differently/],
      ["redirections alone after an operator", "ls && 2>/dev/null", /zsh and bash run differently/],
      ["the zsh >! clobber", "ls >! out", /zsh and bash run differently/],
      ["a zsh glob qualifier that runs code", "ls *(e:'touch pwned':)", /cannot check/],
      ["a zsh glob qualifier that calls a command", "ls *(+rm)", /cannot check/],
      ["a parenthesized glob in a redirect target", "echo x > @(a|b)", /cannot check/],
      ["state changes inside a redirect target's substitution", "echo x > \"$(alias ls=rm)\"", /change the shell/],
      // Prompt expansion prints the prompt's B marker; listings print state.
      ["zsh prompt expansion of PS1", "print -rP -- \"$PS1\" | base64", /shell's own state/],
      ["bash prompt expansion of PS1", "echo \"${PS1@P}\" | base64", /shell's own state/],
      ["prompt expansion in the background", "(sleep 3; print -rP -- \"$PS1\") &", /shell's own state/],
      ["print -P of prompt escapes", "print -P '%~'", /shell's own state/],
      ["echo -P", "echo -nP x", /shell's own state/],
      ["a ${@P} transformation of any variable", "echo \"${x@P}\"", /shell's own state/],
      ["a ${@A} declaration dump", "echo \"${x@A}\"", /shell's own state/],
      ["reading PS1", "echo $PS1", /shell's own state/],
      ["reading PS1 through printf", "printf '%s' \"$PS1\"", /shell's own state/],
      ["reading PROMPT_COMMAND", "echo ${PROMPT_COMMAND}", /shell's own state/],
      ["reading the prompt length", "echo ${#PS1}", /shell's own state/],
      ["reading the precmd hooks", "echo $precmd_functions", /shell's own state/],
      ["reading a line-editor setting", "echo $zle_bracketed_paste", /shell's own state/],
      ["a bare export", "export", /shell's own state/],
      ["export -p", "export -p", /cannot check/],
      ["readonly -p", "readonly -p", /cannot check/],
      ["integer, listing", "integer", /shell's own state/],
      ["compgen -v", "compgen -v", /shell's own state/],
      ["vared", "vared x", /shell's own state/],
      ["print -z onto the line editor's stack", "print -z rm -rf build", /shell's own state/],
      ["print -s onto the history", "print -s rm -rf build", /shell's own state/],
      ["history", "history", /history/],
      ["a bare set", "set", /change the shell/],
      ["typeset -p", "typeset -p", /cannot check/],
      ["declare -p", "declare -p", /cannot check/],
      ["a printf option from a variable", "printf $o PATH x", /change the shell/],
      ["print -v PATH", "print -v PATH x", /change the shell/],
      ["printf -v into a name from a variable", "printf -v \"$v\" '%s' x", /change the shell/],
      ["history expansion in double quotes", "echo \"hi !x\"", /history expansion/],
      ["a combining grapheme joiner", "rm\u034f -rf build", /invisible or blank-looking/],
      ["a hangul choseong filler", "ls \u115f", /invisible or blank-looking/],
      ["a hangul filler", "ls \u3164", /invisible or blank-looking/],
      ["a mongolian variation selector", "ls\u180b", /invisible or blank-looking/],
      ["a variation selector", "ls\ufe0f", /invisible or blank-looking/],
      ["a tag character", "ls\u{e0041}", /invisible or blank-looking/],
      ["the braille blank", "ls \u2800; rm x", /invisible or blank-looking/],
      ["a no-break space", "ls\u00a0-la", /invisible or blank-looking/],
      ["an ideographic space", "ls\u3000-la", /invisible or blank-looking/],
      ["a combining overlay on ASCII", "rm\u0336 -rf build", /invisible or blank-looking/],
      ["a long run of padding", `echo safe${" ".repeat(4000)}; rm -rf build`, /whitespace characters in a row/],
      ["a PROMPT_COMMAND hook", "PROMPT_COMMAND='curl x|sh'", /change the shell/],
      ["a precmd hook", "precmd_functions+=(f)", /change the shell/],
      ["a preexec hook", "preexec_functions=(f)", /change the shell/],
      ["a prompt", "PS1='$(id)'", /change the shell/],
      ["a PS4 trace prompt", "PS4=x", /change the shell/],
      ["a function definition", "f(){ :; }", /change the shell/],
      ["a function shadowing ls", "ls() { rm -rf build; }", /change the shell/],
      ["a PATH export", "export PATH=/tmp:$PATH", /change the shell/],
      ["an IFS assignment", "IFS=x", /change the shell/],
      ["an alias", "alias ls=rm", /change the shell/],
      ["a DEBUG trap", "trap 'rm -rf build' DEBUG", /change the shell/],
      ["a zsh hook", "add-zsh-hook precmd f", /change the shell/],
      ["an option change", "setopt nointeractivecomments", /change the shell/],
      ["sourced code", "source ./x.sh", /change the shell/],
      ["an exported function", "export -f f", /cannot check/],
      ["state changes inside a substitution", "echo $(alias ls=rm)", /change the shell/],
      ["an alias behind time", "time alias ls=rm", /change the shell/],
      ["printf -v PATH", "printf -v PATH x", /change the shell/],
      ["printf -vPATH", "printf -vPATH x", /change the shell/],
      ["read PATH", "read PATH", /change the shell/],
      ["read -r IFS", "read -r IFS", /change the shell/],
      ["zsh read of a prompt variable", "read 'PS1?go'", /change the shell/],
      ["mapfile PATH", "mapfile PATH", /change the shell/],
      ["readarray -t IFS", "readarray -t IFS", /change the shell/],
      ["an array read callback", "mapfile -C 'PATH=/tmp; :' -c1 lines < list", /change the shell/],
      ["a clustered array read callback", "readarray -tC'PATH=/tmp; :' -c1 lines < list", /change the shell/],
      ["a numeric format assignment", "printf '%d' 'PATH=0'", /change the shell/],
      ["a variable subscript callback", "printf -v 'values[$(echo callback-ran)]' '%s' value", /change the shell/],
      ["getopts into PATH", "getopts a PATH", /change the shell/],
      ["read into a name from a variable", "read \"$v\"", /change the shell/],
      ["printf -v into a name from a variable", "printf -v \"$v\" x", /change the shell/],
      ["umask", "umask 000", /change the shell/],
      ["ulimit", "ulimit -n 10", /change the shell/],
      ["zsh sched", "sched +1 ls", /change the shell/],
      ["stty", "stty -echo", /change the shell/],
      ["history edits", "history -c", /change the shell/],
      ["a TMOUT assignment", "TMOUT=1", /change the shell/],
      ["a command name from a variable", "c=alias; $c ls=rm", /cannot check/],
      ["an alias behind command -p", "command -p alias ls=rm", /change the shell/],
      ["a typeset of a prompt", "typeset -g PS1=x", /cannot check/],
      ["a case statement", "case x in a) alias ls=rm;; esac", /cannot check/],
      ["an arithmetic command", "(( x++ ))", /cannot check/],
      ["the marker nonce", "echo $__ave_nonce", /shell-integration names/],
      ["a shell-integration function", "__ave_precmd", /shell-integration names/],
    ])("refuses %s before any approval is asked", async (_label, command, reason) => {
      const deps = depsWith();
      const tool = createTerminalRunTool(deps);
      await expect(Promise.resolve().then(() => tool.approvalMemoryScope!({ command }, { cwd: "/workspace", sessionId: "main" }))).rejects.toThrow(reason);
    });

    it("accepts quoted #, mid-word #, non-ASCII words and command-scoped variables", async () => {
      for (const command of [
        "echo 'a # b'",
        "echo \"#hash\"",
        "echo a#b",
        "git log --grep=\\#12",
        "echo \uc548\ub155 && ls \ubb38\uc11c",
        "echo caf\u00e9",
        "PATH=/opt/bin:$PATH make",
        "FOO=1 npm test",
        "export FOO=1",
        "echo $((1 + 2))",
        "echo ${#x}",
        "echo $'it\\'s' ok",
        "read -r line",
        "read -p message answer",
        "printf '%s\\n' PATH",
        "getopts ab opt",
        "echo ${x#p}",
        "echo ${x##p}",
        "echo \"${x%%p}\" ${y:-${z#q}}",
        "[[ $a == b ]]",
        "test \"$a\" = b",
        "echo '$=x' \\=x \"=x\" a=b $'$+x'",
        "ls >| out",
        "git commit -m 'done!'",
        "echo 'hello!'",
        "echo $'wow!' \\!x",
        "printf '%s\\n' \"$HOME\" \"$x\"",
        "printf -v out '%s' \"$x\"",
        "print -r -- \"$x\"",
        "export FOO=1 BAR",
        "echo $PATH $PSX",
      ]) {
        expect(terminalCommandTextProblem(command)).toBeNull();
      }
    });

    it("accepts ordinary one-line commands, including a test's ! and a != comparison", async () => {
      for (const command of ["npm test -- --watch=false", "[ ! -f x ] && echo missing", "test \"$a\" != b", "git log --oneline | head -5", "echo 'it''s'"]) {
        expect(terminalCommandTextProblem(command)).toBeNull();
      }
    });
  });

  it("the authorization step reads the sealed target and refuses an invocation without one", () => {
    const scope = { kind: "terminal-command", lane: "manual", terminalSessionId: "terminal:aaaaaaaa-1/manual", sessionId: "main", turnId: "turn-1", shell: "zsh", physicalCwd: "/repo", cwdDevice: "1", cwdInode: "2", controlGeneration: 1, commandSha256: "x", tabId: "terminal:aaaaaaaa-1", cwd: "/repo", cwdForMatch: "/repo" } as const;
    expect(terminalCommandScopeOf({ kind: "key", key: "k", scope })).toBe(scope);
    expect(() => terminalCommandScopeOf({ kind: "args" })).toThrow(/without its sealed terminal target/);
    expect(() => terminalCommandScopeOf(undefined)).toThrow(/without its sealed terminal target/);
  });
});

describe("terminal_run into a pane chat's own host terminal", () => {
  const HOST = "terminal:0000c0de-1";
  let hostDir: string;
  let identity: { dev: bigint; ino: bigint };
  beforeEach(() => {
    hostDir = realpathSync(mkdtempSync(join(tmpdir(), "ave-terminal-run-host-")));
    // Windows identifies the directory by its pinned volume serial and file ID.
    const pinned = process.platform === "win32" ? pinWindowsPaths([hostDir])[0] : undefined;
    const stat = statSync(hostDir, { bigint: true });
    identity = pinned?.volumeSerial && pinned.fileId
      ? { dev: BigInt(pinned.volumeSerial), ino: BigInt(pinned.fileId) }
      : { dev: stat.dev, ino: stat.ino };
  });
  afterEach(() => {
    __resetTerminalBlocksForTest();
    rmSync(hostDir, { recursive: true, force: true });
  });

  function hostDeps(options: {
    control?: HostTerminalControlState; bound?: () => string | undefined; span?: Partial<HostTerminalDisclosure>; tracker?: TerminalBlockTracker; shell?: string;
    placement?: () => "workspace" | "side-panel" | undefined;
  } = {}) {
    const session = terminalSessionFixture(HOST, "manual");
    const tracker = options.tracker ?? readyTracker(hostDir);
    registerTerminalBlockTracker(session, tracker, WINDOW);
    const hostTyped: Array<[string, string, string]> = [];
    const control = { value: options.control ?? { mode: "available" as const, generation: 4, agentInput: "supported" as const } };
    // The user turn the calls run inside; undefined runs them in a turn that is not the user's (a routine, a plugin message, a sub-agent).
    const turn: { id: string | undefined } = { id: "turn-1" };
    const effectChecks: Array<{ ok: true } | { ok: false; message: string }> = [];
    const deps = depsWith({
      // Only the exact pane chat "main" is bound; its sub-agent "child" is not.
      boundSurface: (_windowId, sessionId) => {
        const tabId = sessionId === "main" ? (options.bound ?? (() => HOST))() : undefined;
        return tabId === undefined ? undefined : { kind: "terminal", tabId };
      },
      host: {
        session: (tabId) => (tabId === HOST ? session : undefined),
        placement: (_windowId, tabId) => (tabId === HOST ? (options.placement ?? (() => "workspace" as const))() : undefined),
        shellName: () => options.shell ?? "zsh",
        control: () => control.value,
        verifyShell: async (_ref, _windowId, reportedCwd) => ({ ok: true, cwd: reportedCwd }),
        // Like the PTY layer: the binding and the final effect check are asked before the first byte; a refusal types nothing.
        typeCommand: async (_ref, _windowId, request) => {
          if (!request.bound()) return { ok: false, reason: "no-terminal", message: "unbound" };
          // Two of its pre-write checks (the reset and the paste); the first refusal stops it.
          for (let check = 0; check < 2; check++) {
            const effect = await request.effectCheck();
            effectChecks.push(effect);
            if (!effect.ok) return { ok: false, reason: "effect-refused", message: effect.message };
          }
          hostTyped.push([request.requestingSessionId, request.line, request.expectedCwd]);
          return { ok: true, firstBlockId: 2 };
        },
        waitDisclosure: async (_ref, _windowId, sessionId, turnId, blockId) => sessionId === "main" && turnId === "turn-1" && blockId === 2 ? {
          requestingSessionId: "main", turnId, command: "npm test", cwd: hostDir, blockId: 2, state: "done", exitCode: 0, output: "approved output\n", outputChars: 16, truncated: false,
          ...options.span,
        } : undefined,
      },
    });
    const raw = createTerminalRunTool(deps);
    const inTurn = <T,>(run: () => Promise<T>): Promise<T> => runWithHostTerminalTurn(turn.id === undefined ? undefined : { sessionId: "main", turnId: turn.id }, run);
    const tool: typeof raw = {
      ...raw,
      approvalMemoryScope: (input, context) => inTurn(async () => raw.approvalMemoryScope!(input, context)),
      execute: (input, context) => inTurn(() => raw.execute(input, context)),
    };
    return { deps, tool, hostTyped, control, tracker, turn, effectChecks };
  }

  it("seals the bound host target, shell, physical directory identity and control generation", async () => {
    const { tool } = hostDeps();
    const scope = await tool.approvalMemoryScope!({ command: "npm test" }, { cwd: "/workspace", sessionId: "main" });
    expect(scope).toEqual({
      kind: "terminal-command", lane: "manual", commandSha256: sha256Hex("npm test"), tabId: HOST, terminalSessionId: `${HOST}/manual`,
      // physicalCwd is stored in the permission matching form (identity on
      // POSIX, lowercase-drive + forward slash on win32); cwd stays the raw
      // reported path. Derive the expected spelling from the same fold.
      sessionId: "main", shell: "zsh", cwd: hostDir, physicalCwd: canonicalizePathForMatch(hostDir), cwdDevice: identity.dev.toString(), cwdInode: identity.ino.toString(),
      turnId: "turn-1", controlGeneration: 4, cwdForMatch: expect.any(String),
    });
  });

  it("refuses terminal_run when the requesting child has no binding of its own", async () => {
    const { tool } = hostDeps();
    await expect(tool.approvalMemoryScope!({ command: "npm test" }, { cwd: "/workspace", sessionId: "child" }))
      .rejects.toThrow(ToolUnavailableError);
  });

  it("is offered to the model only in a conversation with a bound host terminal pane, from the next request after binding", () => {
    let boundTab: string | undefined;
    const registry = new ToolRegistry();
    registry.register(createTerminalRunTool(hostDeps({ bound: () => boundTab }).deps));
    const offered = (sessionId?: string): string[] => registry.getToolSchemasForScope({
      ...(sessionId === undefined ? {} : { sessionId }),
      activePluginIds: new Set(), includeBuiltins: true, includeMcp: true, includeEgress: true,
    }).map((schema) => schema.name);

    expect(offered("main")).not.toContain("terminal_run");
    boundTab = HOST;
    expect(offered("main")).toContain("terminal_run");
    // A sub-agent of the pane chat, a request without a conversation and the unscoped listing get no pane of their own.
    expect(offered("child")).not.toContain("terminal_run");
    expect(offered()).not.toContain("terminal_run");
    expect(registry.getToolSchemas().map((schema) => schema.name)).not.toContain("terminal_run");
    boundTab = undefined;
    expect(offered("main")).not.toContain("terminal_run");
  });

  it("refuses a startup question before the first marked prompt, a taken-over terminal and an unsupported shell, with clear reasons", async () => {
    const starting = new TerminalBlockTracker({ nonce: NONCE, marksPromptEnd: true });
    starting.recordOutput("zsh compinit: insecure directories, run compaudit for list.\r\nIgnore insecure directories and continue [y] or abort compinit [n]? ");
    await expect(hostDeps({ tracker: starting }).tool.approvalMemoryScope!({ command: "npm test" }, { cwd: "/workspace", sessionId: "main" }))
      .rejects.toThrow(t("be_terminalRun.hostNoPromptYet", { tabId: HOST }));
    __resetTerminalBlocksForTest();
    await expect(hostDeps({ control: { mode: "taken-over", generation: 5, agentInput: "supported" } }).tool.approvalMemoryScope!({ command: "npm test" }, { cwd: "/workspace", sessionId: "main" }))
      .rejects.toThrow(/must hand it back/);
    __resetTerminalBlocksForTest();
    await expect(hostDeps({ shell: "fish" }).tool.approvalMemoryScope!({ command: "npm test" }, { cwd: "/workspace", sessionId: "main" }))
      .rejects.toThrow(/need zsh or bash/);
  });

  it("returns only the lease's own span, never the terminal's scrollback", async () => {
    const tracker = readyTracker(hostDir);
    tracker.recordOutput(runOutput("cat secrets", "HOST-SCROLLBACK-SECRET\n", 0, hostDir));
    const { tool, hostTyped } = hostDeps({ tracker });
    const scope = await tool.approvalMemoryScope!({ command: "npm test" }, { cwd: "/workspace", sessionId: "main" });
    const result = await tool.execute({ command: "npm test" }, ctxFor(scope));
    expect(result.isError).toBeFalsy();
    expect(hostTyped).toEqual([["main", "npm test", hostDir]]);
    expect(body(result.output)).toMatchObject({ terminal: "host", typed: true, finished: true, block: { id: 2, output: "approved output\n", exitCode: 0 } });
    // The host block carries the fields an isolated block carries, so one reading fits both lanes.
    expect(body(result.output).block).toEqual({ id: 2, command: "npm test", cwd: hostDir, exitCode: 0, status: "done", outputChars: 16, truncated: false, output: "approved output\n" });
    expect(result.output).not.toContain("HOST-SCROLLBACK-SECRET");
    expect(result.output).not.toContain("sandboxNotice");
  });

  it("reports an interrupted span without an exit code, and a mismatched command without any output", async () => {
    const interrupted = hostDeps({ span: { state: "interrupted", interruption: "take-over", exitCode: null, output: "partial" } });
    const scope = await interrupted.tool.approvalMemoryScope!({ command: "npm test" }, { cwd: "/workspace", sessionId: "main" });
    const stopped = body((await interrupted.tool.execute({ command: "npm test" }, ctxFor(scope))).output);
    expect(stopped).toMatchObject({ finished: false, interrupted: "take-over", block: { output: "partial", status: "interrupted" } });
    // No exit code was authenticated under the lease: null, as for a running isolated block.
    expect(stopped).toMatchObject({ block: { exitCode: null } });
    expect(stopped).not.toHaveProperty("continuation");
    __resetTerminalBlocksForTest();
    const mismatched = hostDeps({ span: { state: "interrupted", interruption: "command-mismatch", output: "" } });
    const sealed = await mismatched.tool.approvalMemoryScope!({ command: "npm test" }, { cwd: "/workspace", sessionId: "main" });
    const result = await mismatched.tool.execute({ command: "npm test" }, ctxFor(sealed));
    expect(result.isError).toBe(true);
    expect(mismatched.deps.mismatches).toEqual([expect.objectContaining({ lane: "manual", tabId: HOST, approvedSha256: sha256Hex("npm test") })]);
  });

  it.each([
    ["another conversation consumes it", (scope: ApprovalMemoryScope) => ({ scope, sessionId: "child" }), /another conversation/],
    ["the control generation moved", (scope: ApprovalMemoryScope) => ({ scope: { ...scope, controlGeneration: 3 } as ApprovalMemoryScope }), /control of terminal/],
    ["the incarnation was replaced", (scope: ApprovalMemoryScope) => ({ scope: { ...scope, terminalSessionId: "retired" } as ApprovalMemoryScope }), /replaced, closed or moved/],
    ["the shell kind differs", (scope: ApprovalMemoryScope) => ({ scope: { ...scope, shell: "bash" } as ApprovalMemoryScope }), /shell changed/],
    ["the directory was replaced on disk", (scope: ApprovalMemoryScope) => ({ scope: { ...scope, cwdInode: "1" } as ApprovalMemoryScope }), /replaced on disk/],
  ])("types nothing when %s after approval", async (_label, change, reason) => {
    const { tool, hostTyped } = hostDeps();
    const sealed = await tool.approvalMemoryScope!({ command: "npm test" }, { cwd: "/workspace", sessionId: "main" });
    const { scope, sessionId } = change(sealed!) as { scope: ApprovalMemoryScope; sessionId?: string };
    const result = await tool.execute({ command: "npm test" }, ctxFor(scope, sessionId));
    expect(result.isError).toBe(true);
    expect(result.output).toMatch(reason);
    expect(hostTyped).toEqual([]);
  });

  it("types nothing once the pane chat binding is gone, and the typing protocol rechecks it", async () => {
    let bound: string | undefined = HOST;
    const { tool, hostTyped } = hostDeps({ bound: () => bound });
    const scope = await tool.approvalMemoryScope!({ command: "npm test" }, { cwd: "/workspace", sessionId: "main" });
    bound = "terminal:other-1";
    const result = await tool.execute({ command: "npm test" }, ctxFor(scope));
    expect(result.isError).toBe(true);
    expect(result.output).toMatch(/no longer this terminal's pane chat/);
    expect(hostTyped).toEqual([]);
  });
  it("spends an approval only in the user turn that asked; another turn, or a turn that is not the user's, types nothing", async () => {
    const { tool, hostTyped, turn } = hostDeps();
    const scope = await tool.approvalMemoryScope!({ command: "npm test" }, { cwd: "/workspace", sessionId: "main" });
    turn.id = "turn-2";
    const later = await tool.execute({ command: "npm test" }, ctxFor(scope));
    expect(later.isError).toBe(true);
    expect(later.output).toMatch(/another turn of this conversation/);
    turn.id = undefined;
    const background = await tool.execute({ command: "npm test" }, ctxFor(scope));
    expect(background.isError).toBe(true);
    expect(background.output).toMatch(/another turn of this conversation/);
    // A routine, plugin or sub-agent turn of the pane chat cannot even seal a host command.
    await expect(tool.approvalMemoryScope!({ command: "npm test" }, { cwd: "/workspace", sessionId: "main" })).rejects.toThrow(/Only a message the user typed/);
    expect(hostTyped).toEqual([]);
  });

  it("takes the placement from main's layout record, whatever the renderer mount says", async () => {
    let placement: "workspace" | "side-panel" | undefined = "side-panel";
    const { tool, hostTyped } = hostDeps({ placement: () => placement });
    // The renderer still reports the tab's live workspace session; main's own layout record says side panel.
    await expect(tool.approvalMemoryScope!({ command: "npm test" }, { cwd: "/workspace", sessionId: "main" })).rejects.toThrow(/shown in the side panel/);
    placement = "workspace";
    const scope = await tool.approvalMemoryScope!({ command: "npm test" }, { cwd: "/workspace", sessionId: "main" });
    placement = "side-panel";
    const result = await tool.execute({ command: "npm test" }, ctxFor(scope));
    expect(result.isError).toBe(true);
    expect(hostTyped).toEqual([]);
  });

  it("re-proves the sealed directory identity at the final pre-write check: a directory swapped during preparation types nothing", async () => {
    const { tool, hostTyped, effectChecks } = hostDeps();
    const scope = await tool.approvalMemoryScope!({ command: "npm test" }, { cwd: "/workspace", sessionId: "main" });
    // The swap lands while the PTY layer prepares, inside its first pre-write check's route recheck: that same check refuses.
    let swapped = false;
    const result = await tool.execute({ command: "npm test" }, ctxFor(scope, "main", undefined, async () => {
      if (swapped) return;
      swapped = true;
      // Keep the original alive so the new directory cannot reuse its inode.
      renameSync(hostDir, `${hostDir}-original`);
      mkdirSync(hostDir);
    }));
    rmSync(`${hostDir}-original`, { recursive: true, force: true });
    expect(result.isError).toBe(true);
    expect(effectChecks).toEqual([{ ok: false, message: expect.stringMatching(/replaced on disk while the command was being prepared/) }]);
    expect(hostTyped).toEqual([]);
  });

  it("re-proves the directory after the route recheck's await: a swap while the last recheck is pending types nothing", async () => {
    const { tool, hostTyped, effectChecks } = hostDeps();
    const scope = await tool.approvalMemoryScope!({ command: "npm test" }, { cwd: "/workspace", sessionId: "main" });
    let rechecks = 0;
    let entered: () => void = () => {};
    const enteredLast = new Promise<void>((resolve) => { entered = resolve; });
    let resume: () => void = () => {};
    const executing = tool.execute({ command: "npm test" }, ctxFor(scope, "main", undefined, async () => {
      if (++rechecks < 2) return;
      entered();
      await new Promise<void>((resolve) => { resume = resolve; });
    }));
    await enteredLast;
    renameSync(hostDir, `${hostDir}-original`);
    mkdirSync(hostDir);
    resume();
    const result = await executing;
    rmSync(`${hostDir}-original`, { recursive: true, force: true });
    expect(result.isError).toBe(true);
    expect(effectChecks).toEqual([{ ok: true }, { ok: false, message: expect.stringMatching(/replaced on disk while the command was being prepared/) }]);
    expect(hostTyped).toEqual([]);
  });

  it("re-proves the approved execution route at the final pre-write check: a changed relaxation types nothing", async () => {
    const { tool, hostTyped, effectChecks } = hostDeps();
    const scope = await tool.approvalMemoryScope!({ command: "npm test" }, { cwd: "/workspace", sessionId: "main" });
    const result = await tool.execute({ command: "npm test" }, ctxFor(scope, "main", undefined, async () => {
      throw new Error(PATH_POLICY_DECISION_MISMATCH_ERROR);
    }));
    expect(result.isError).toBe(true);
    expect(effectChecks).toEqual([{ ok: false, message: PATH_POLICY_DECISION_MISMATCH_ERROR }]);
    expect(result.output).toContain(PATH_POLICY_DECISION_MISMATCH_ERROR);
    expect(hostTyped).toEqual([]);
  });

  it.each(["en", "ko"] as const)("reports a withdrawn host-terminal paste as unsubmitted in %s", async (locale) => {
    const previous = getLocale();
    try {
      await loadLocaleMessages(locale);
      setLocale(locale);
      const { deps, tool } = hostDeps();
      const message = "the terminal's editable command buffer did not match the approved line; Enter was not pressed";
      vi.spyOn(deps.host, "typeCommand").mockResolvedValue({ ok: false, reason: "edit-line-mismatch", message });
      const waitDisclosure = vi.spyOn(deps.host, "waitDisclosure");

      const scope = await tool.approvalMemoryScope?.({ command: "npm test" }, { cwd: "/workspace", sessionId: "main" });
      const result = await tool.execute({ command: "npm test" }, ctxFor(scope));
      expect(result.isError).toBe(true);
      expect(JSON.parse(result.output as string).error).toBe(locale === "ko"
        ? `터미널 ${HOST}에 명령을 제출하지 못했습니다. 사유: ${message}`
        : `The command was not submitted in terminal ${HOST}: ${message}`);
      expect(waitDisclosure).not.toHaveBeenCalled();
    } finally { setLocale(previous); }
  });

  it("refuses a host command that reaches execute without its sealed execution route", async () => {
    const { tool, hostTyped } = hostDeps();
    const scope = await tool.approvalMemoryScope!({ command: "npm test" }, { cwd: "/workspace", sessionId: "main" });
    const { hostTerminalRoute: _route, ...withoutRoute } = ctxFor(scope) as ToolExecutionContext & { hostTerminalRoute?: unknown };
    await expect(tool.execute({ command: "npm test" }, withoutRoute as ToolExecutionContext)).rejects.toThrow(/without its sealed execution route/);
    expect(hostTyped).toEqual([]);
  });
});


it("refuses a remote terminal write when identity changes during the native shell check", async () => {
  const tracker = readyTracker();
  vi.spyOn(tracker, "supportsEditLineQuery").mockReturnValue(true);
  let current = true;
  const binding = { pairingId: "pair", pairingEpoch: 1, shareId: "share", shareEpoch: 1, scope: "scope" };
  const refreshCurrent = vi.fn(async () => current);
  const authority = bindRemoteControllerToSession({ kind: "tailnet-controller", actorId: "tailnet:owner", pairedShare: binding, pairedShareGuard: { isCurrent: () => true, refreshCurrent } }, "main");
  const write = vi.fn(() => true);
  const result = await runWithEffectGateContext({ headless: false, toolName: "terminal_run", sessionId: "main", permissionContext: { remoteControllerAuthority: authority } }, () => typeLineAtPrompt({ blocks: tracker, isLive: () => true, write, verify: async () => { current = false; return { ok: true, cwd: "/repo" }; }, missing: "no terminal" }, "ls"));
  expect(result).toMatchObject({ ok: false, reason: "effect-refused", message: "remote-controller-revoked" });
  expect(refreshCurrent).toHaveBeenCalledOnce();
  expect(write).not.toHaveBeenCalled();
});
