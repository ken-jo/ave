// `ave <domain> <verb>` is derived from the app command table: parsing, help, output and exit codes.
import { describe, expect, it, vi } from "vitest";
import type { AppCommandApi, AppCommandRequest, AppCommandResult } from "../../api/app-command-runner.js";
import { APP_COMMANDS } from "../../contract/app-commands.js";
import {
  CLI_EXIT_NO_ANSWER,
  CLI_EXIT_OK,
  CLI_EXIT_REFUSED,
  CLI_EXIT_UNREACHABLE,
  CLI_EXIT_USAGE,
  CLI_GLOBAL_OPTIONS,
  cliHelp,
  parseCliArgs,
  runCli,
} from "../commands.js";

function fakeApi(answer: (req: AppCommandRequest) => AppCommandResult<string>) {
  const run = vi.fn(async (req: AppCommandRequest) => answer(req));
  const api: AppCommandApi<string> = { run };
  return { api, run, connect: vi.fn(async () => api) };
}

describe("parseCliArgs", () => {
  it("maps positionals, a rest argument and named options onto the row's arguments", () => {
    expect(parseCliArgs(["conversation", "send", "hello", "there"])).toMatchObject({
      kind: "run", args: { text: "hello there" }, caller: { via: "cli" },
    });
    expect(parseCliArgs(["conversation", "list", "--limit", "5", "--project=/work/app"])).toMatchObject({
      kind: "run", args: { limit: 5, project: "/work/app" },
    });
    expect(parseCliArgs(["permission", "set-mode", "auto", "--caller-agent", "claude-code", "--caller-title", "tidy up"])).toMatchObject({
      kind: "run", args: { mode: "auto" }, caller: { via: "cli", claimedAgent: "claude-code", claimedTitle: "tidy up" },
    });
    // `--title` is the rename command's own argument, not the caller's claim.
    expect(parseCliArgs(["conversation", "rename", "abc", "--title", "Q3"])).toMatchObject({
      kind: "run", args: { id: "abc", title: "Q3" }, caller: { via: "cli" },
    });
  });

  it("keeps its own option names out of every command's arguments", () => {
    for (const row of APP_COMMANDS) {
      for (const arg of row.args) expect(CLI_GLOBAL_OPTIONS as readonly string[], `${row.id} ${arg.name}`).not.toContain(arg.name);
    }
  });

  it("reads a JSON argument as JSON, and plain text as a string", () => {
    expect(parseCliArgs(["settings", "set", "chat.autoCompact", "false"])).toMatchObject({ args: { key: "chat.autoCompact", value: false } });
    expect(parseCliArgs(["settings", "set", "appearance.zoomLevel", "2"])).toMatchObject({ args: { value: 2 } });
    expect(parseCliArgs(["settings", "set", "appearance.mode", "dark"])).toMatchObject({ args: { value: "dark" } });
    expect(parseCliArgs(["settings", "set", "appearance.mode", "\"dark\""])).toMatchObject({ args: { value: "dark" } });
  });

  it("reads a list argument as a list and a flag without a value", () => {
    expect(parseCliArgs(["conversation", "delete", "c1", "c2", "--with-schedules"])).toMatchObject({
      kind: "run", args: { ids: ["c1", "c2"], "with-schedules": true },
    });
    expect(parseCliArgs(["conversation", "delete", "--with-schedules", "c1"])).toMatchObject({ args: { ids: ["c1"], "with-schedules": true } });
    expect(parseCliArgs(["conversation", "delete", "c1"])).toMatchObject({ args: { ids: ["c1"] } });
    expect(parseCliArgs(["conversation", "delete", "c1", "--with-schedules=maybe"])).toMatchObject({ kind: "usage-error" });
    expect(parseCliArgs(["conversation", "delete"])).toMatchObject({ kind: "usage-error", message: "missing argument: ids" });
    expect(cliHelp("ave", "conversation", "delete")).toContain("Usage: ave conversation delete [--with-schedules] <ids...>");
  });

  it("keeps words after -- as positionals, even when they look like options", () => {
    expect(parseCliArgs(["conversation", "send", "--", "--json", "is", "literal"])).toMatchObject({
      kind: "run", args: { text: "--json is literal" }, json: false,
    });
  });

  it("waits as long as the row says (past the five-minute card, through a turn) and a minute otherwise, unless told", () => {
    expect(parseCliArgs(["permission", "set-mode", "auto"])).toMatchObject({ timeoutMs: 330_000 });
    expect(parseCliArgs(["conversation", "send", "hi"])).toMatchObject({ timeoutMs: 1_800_000 });
    expect(parseCliArgs(["permission", "mode"])).toMatchObject({ timeoutMs: 60_000 });
    expect(parseCliArgs(["permission", "mode", "--timeout", "2.5"])).toMatchObject({ timeoutMs: 2_500 });
  });

  it("reports usage errors locally with the command's help", () => {
    const cases: [string[], string][] = [
      [["nope"], "unknown command: nope"],
      [["conversation"], "conversation needs a verb"],
      [["conversation", "nope"], "unknown command: conversation nope"],
      [["conversation", "show"], "missing argument: id"],
      [["conversation", "list", "--limit", "many"], "limit must be a number"],
      [["conversation", "list", "--colour", "red"], "unknown option: --colour"],
      [["permission", "mode", "extra"], "unexpected argument: extra"],
      [["permission", "mode", "--timeout", "0"], "--timeout must be a positive number of seconds, at most 2147483"],
      [["permission", "mode", "--timeout", "2147484"], "--timeout must be a positive number of seconds, at most 2147483"],
      [["permission", "mode", "--caller-agent"], "--caller-agent needs a value"],
    ];
    for (const [argv, message] of cases) {
      expect(parseCliArgs(argv), argv.join(" ")).toMatchObject({ kind: "usage-error", message });
    }
  });

  it("answers help for everything, a domain and a command", () => {
    expect(parseCliArgs([])).toMatchObject({ kind: "help" });
    expect(parseCliArgs(["help"])).toMatchObject({ kind: "help" });
    const one = parseCliArgs(["permission", "set-mode", "--help"]);
    expect(one.kind === "help" ? one.text : "").toContain("Usage: ave permission set-mode <mode>");
    expect(one.kind === "help" ? one.text : "").toContain("Asks for approval in Ave first");
  });
});

describe("cliHelp", () => {
  it("lists every table row, marking card and in-Ave-only rows", () => {
    const text = cliHelp("ave");
    for (const row of APP_COMMANDS) expect(text).toContain(`${row.domain} ${row.verb}`);
    expect(text).toMatch(/permission set-mode\s+.*\(asks in Ave\)/);
    expect(text).toMatch(/routine list\s+.*\(in Ave only\)/);
    expect(text).toMatch(/conversation send\s+.*\(starts a turn\)/);
    expect(cliHelp("ave", "conversation", "send")).toContain("Starts an agent turn in Ave");
  });
});

describe("runCli", () => {
  it("prints data and exits 0", async () => {
    const { connect, run } = fakeApi(() => ({ ok: true, data: { mode: "plan" } }));
    const out = await runCli(["permission", "mode"], { connect });
    expect(out).toEqual({ stdout: `${JSON.stringify({ mode: "plan" }, null, 2)}\n`, stderr: "", exitCode: CLI_EXIT_OK });
    expect(run).toHaveBeenCalledWith({ command: "permission.mode", args: {}, origin: "cli", caller: { via: "cli" } });
    expect(connect).toHaveBeenCalledWith({ timeoutMs: 60_000 });
  });

  it("says only that the card was not approved, and exits 1", async () => {
    const { connect } = fakeApi(() => ({ ok: false, error: "external-mutation-denied" }));
    const out = await runCli(["permission", "set-mode", "auto"], { connect });
    expect(out).toEqual({ stdout: "", stderr: "permission set-mode: not approved in Ave\n", exitCode: CLI_EXIT_REFUSED });
  });

  it("points app-only commands at the place in Ave", async () => {
    const { connect } = fakeApi(() => ({ ok: false, error: "change-in-app", where: "Open Routines in Ave." }));
    const out = await runCli(["routine", "list"], { connect });
    expect(out).toEqual({ stdout: "", stderr: "routine list: not available from outside Ave. Open Routines in Ave.\n", exitCode: CLI_EXIT_REFUSED });
  });

  it("prints the refusal as JSON on stdout with --json, keeping the exit code", async () => {
    const { connect } = fakeApi(() => ({ ok: false, error: "change-in-app", where: "Open Routines in Ave." }));
    const out = await runCli(["routine", "list", "--json"], { connect });
    expect(JSON.parse(out.stdout)).toEqual({ ok: false, error: "change-in-app", where: "Open Routines in Ave." });
    expect(out.exitCode).toBe(CLI_EXIT_REFUSED);
  });

  it("exits 3 when Ave is not reachable or rejects the secret", async () => {
    expect((await runCli(["permission", "mode"], { connect: async () => null })).exitCode).toBe(CLI_EXIT_UNREACHABLE);
    const { connect } = fakeApi(() => ({ ok: false, error: "unauthorized" }));
    expect((await runCli(["permission", "mode"], { connect })).exitCode).toBe(CLI_EXIT_UNREACHABLE);
  });

  it("exits 4 when no answer came: gave up waiting, or an answer it does not understand", async () => {
    for (const [error, text] of [["client-timeout", "gave up waiting"], ["unexpected-response", "does not understand"]] as const) {
      const { connect } = fakeApi(() => ({ ok: false, error }));
      const out = await runCli(["permission", "mode"], { connect });
      expect(out.exitCode, error).toBe(CLI_EXIT_NO_ANSWER);
      expect(out.stderr).toContain(text);
      const json = await runCli(["permission", "mode", "--json"], { connect });
      expect(JSON.parse(json.stdout)).toEqual({ ok: false, error });
      expect(json.exitCode).toBe(CLI_EXIT_NO_ANSWER);
    }
  });

  it("exits 2 on a usage error without connecting", async () => {
    const { connect } = fakeApi(() => ({ ok: true, data: null }));
    const out = await runCli(["permission", "set-mode"], { connect });
    expect(out.exitCode).toBe(CLI_EXIT_USAGE);
    expect(out.stderr).toContain("error: missing argument: mode");
    expect(connect).not.toHaveBeenCalled();
  });
});
