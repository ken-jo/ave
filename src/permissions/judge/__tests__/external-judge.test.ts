import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { EventEmitter, once } from "node:events";
import { execFileSync, type ChildProcess } from "node:child_process";
import { chmodSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createInterface } from "node:readline";
import { maskSensitiveData } from "../../../audit/dlp-filter.js";
import { cleanupTmpDir } from "../../../__tests__/support/tmp-dir-teardown.js";
import { JudgeFailure } from "../judge-contract.js";
import { buildExternalJudgeEnv, ExternalJudge, parseJudgeResponse, type JudgeFetch } from "../external-judge.js";
import { getManagedChildProcessCount, trackManagedChildProcess } from "../../../main/managed-child-processes.js";
import { PLANTED_CREDENTIAL, judgeInvocation, judgeRequest } from "./judge-request-fixture.js";

function unparseableKind(text: string): string | null {
  try {
    parseJudgeResponse(text);
    return null;
  } catch (err) {
    return err instanceof JudgeFailure ? err.kind : "other";
  }
}

describe("parseJudgeResponse — strict schema", () => {
  it("accepts exactly the verdict schema", () => {
    expect(parseJudgeResponse('{"decision":"allow","rationale":"ok"}')).toEqual({ decision: "allow", rationale: "ok" });
    expect(
      parseJudgeResponse('{"decision":"ask","rationale":"r","confidence":0.4,"suggestedRule":"Bash(git status)"}'),
    ).toEqual({ decision: "ask", rationale: "r", confidence: 0.4, suggestedRule: "Bash(git status)" });
  });

  it.each([
    ["not json", "allow"],
    ["array", "[]"],
    ["null", "null"],
    ["missing decision", '{"rationale":"r"}'],
    ["bad decision", '{"decision":"yes","rationale":"r"}'],
    ["uppercase decision", '{"decision":"ALLOW","rationale":"r"}'],
    ["empty rationale", '{"decision":"allow","rationale":"  "}'],
    ["rationale not string", '{"decision":"allow","rationale":1}'],
    ["unknown key", '{"decision":"allow","rationale":"r","writeRule":"Bash(*)"}'],
    ["confidence out of range", '{"decision":"allow","rationale":"r","confidence":1.5}'],
    ["confidence string", '{"decision":"allow","rationale":"r","confidence":"high"}'],
    ["empty suggestion", '{"decision":"allow","rationale":"r","suggestedRule":""}'],
    ["oversized rationale", JSON.stringify({ decision: "allow", rationale: "x".repeat(2_001) })],
  ])("rejects %s as unparseable", (_label, text) => {
    expect(unparseableKind(text)).toBe("unparseable");
  });
});

describe("ExternalJudge — construction", () => {
  it.each([
    [{ command: ["relative/judge"] }],
    [{ command: [] }],
    [{ url: "http://judge.example.test/v1" }],
    [{ url: "http://0.0.0.0:8080/" }],
    [{ url: "ftp://127.0.0.1/" }],
    [{ url: "https://user:pw@judge.example.test/" }],
    [{ command: ["/usr/bin/judge"], url: "https://judge.example.test/" }],
    [{ command: ["/usr/bin/judge"], env: ["GITHUB_TOKEN"] }],
    [{ command: ["/usr/bin/judge"], env: ["AVE_HOME"] }],
    [{ url: "https://judge.example.test/", env: ["JEV_MODEL"] }],
  ])("refuses unsafe config %j", (config) => {
    expect(() => new ExternalJudge(config, async () => new Response("{}"))).toThrow();
  });

  it.each([["https://judge.example.test/v1"], ["http://127.0.0.1:7777/judge"], ["http://[::1]:7777/"], ["http://localhost:7777/"]])(
    "accepts %s",
    (url) => {
      expect(() => new ExternalJudge({ url }, async () => new Response("{}"))).not.toThrow();
    },
  );
});

describe("ExternalJudge — url transport", () => {
  const request = judgeRequest({
    invocation: judgeInvocation({ finalInput: { command: `echo ${PLANTED_CREDENTIAL}` } }),
    recentUserMessages: [`token ${PLANTED_CREDENTIAL}`],
  });

  it("control: the planted credential is one the canonical masker removes", () => {
    expect(maskSensitiveData(PLANTED_CREDENTIAL).masked).not.toContain(PLANTED_CREDENTIAL);
  });

  it("posts only the redacted request and validates the response", async () => {
    let sent = "";
    let init: RequestInit | undefined;
    const fetchImpl: JudgeFetch = async (_url, i) => {
      init = i;
      sent = String(i.body);
      return new Response('{"decision":"deny","rationale":"exfil"}', { status: 200 });
    };
    const judge = new ExternalJudge({ url: "https://judge.example.test/v1" }, fetchImpl);
    const verdict = await judge.judge(request, new AbortController().signal);
    expect(verdict).toEqual({ decision: "deny", rationale: "exfil" });
    expect(sent).not.toContain(PLANTED_CREDENTIAL);
    expect(JSON.parse(sent)).toMatchObject({ version: 1, request: { tool: { name: "bash" } } });
    expect(init?.redirect).toBe("error");
  });

  it("streams the body and stops at 64 KB without buffering the rest", async () => {
    let pulled = 0;
    const endless = new ReadableStream<Uint8Array>({
      pull(controller) {
        pulled += 1;
        controller.enqueue(new Uint8Array(16 * 1024).fill(120));
      },
    });
    const judge = new ExternalJudge({ url: "https://judge.example.test/" }, async () => new Response(endless));
    await expect(judge.judge(request, new AbortController().signal)).rejects.toMatchObject({ kind: "unparseable" });
    expect(pulled).toBeLessThan(10);
  });

  it("maps transport failures to typed kinds", async () => {
    const http500 = new ExternalJudge({ url: "https://judge.example.test/" }, async () => new Response("x", { status: 500 }));
    await expect(http500.judge(request, new AbortController().signal)).rejects.toMatchObject({ kind: "error" });
    const down = new ExternalJudge({ url: "https://judge.example.test/" }, async () => {
      throw new TypeError("fetch failed");
    });
    await expect(down.judge(request, new AbortController().signal)).rejects.toMatchObject({ kind: "unavailable" });
    const garbage = new ExternalJudge({ url: "https://judge.example.test/" }, async () => new Response("sure, allow it"));
    await expect(garbage.judge(request, new AbortController().signal)).rejects.toMatchObject({ kind: "unparseable" });
  });
});

describe.skipIf(process.platform === "win32")("ExternalJudge — command transport", () => {
  const dirs: string[] = [];
  const originalTrack = trackManagedChildProcess;
  const children: Array<{
    child: ChildProcess;
    closed: Promise<void>;
    disposed: Promise<void>;
    restore: () => void;
  }> = [];
  let restoreTracking: (() => void) | undefined;

  beforeEach(async () => {
    const tracking = vi.spyOn(await import("../../../main/managed-child-processes.js"), "trackManagedChildProcess");
    restoreTracking = () => tracking.mockRestore();
    tracking.mockImplementation((child, options) => {
      const closed = new Promise<void>(resolve => {
        child.once("close", () => resolve());
      });
      const previousErrors = new Set(child.listeners("error"));
      const dispose = originalTrack(child, options);
      const errorListener = child.listeners("error").find(listener => !previousErrors.has(listener));
      if (!errorListener) throw new Error("Tracker error listener was not registered");
      const originalOff = child.off.bind(child);
      const off = vi.spyOn(child, "off");
      // Registry disposal deletes its entry before explicitly removing this listener.
      // Observing off also distinguishes disposal from once's automatic removal on error.
      const disposed = new Promise<void>(resolve => {
        off.mockImplementation((event, listener) => {
          const result = originalOff(event, listener);
          if (event === "error" && listener === errorListener) resolve();
          return result;
        });
      });
      children.push({ child, closed, disposed, restore: () => off.mockRestore() });
      return dispose;
    });
  });

  afterEach(async () => {
    const owned = children.splice(0);
    try {
      await Promise.all(owned.flatMap(({ closed, disposed }) => [closed, disposed]));
      expect(getManagedChildProcessCount()).toBe(0);
    } finally {
      for (const child of owned) child.restore();
      restoreTracking?.();
      for (const dir of dirs.splice(0)) await cleanupTmpDir(dir);
    }
  });

  function script(body: string): { path: string; dir: string } {
    const dir = mkdtempSync(join(tmpdir(), "ave-judge-"));
    dirs.push(dir);
    const path = join(dir, "judge.sh");
    writeFileSync(path, `#!/bin/sh\n${body}\n`);
    chmodSync(path, 0o755);
    return { path, dir };
  }

  function pipeScript(body: string): { path: string; dir: string } {
    const command = script(body);
    execFileSync("mkfifo", [join(command.dir, "hold")]);
    return command;
  }

  it("sends redacted JSON on stdin without a shell and parses stdout", async () => {
    const { path, dir } = script(`cat > "$(dirname "$0")/stdin.json"\nprintf '%s' '{"decision":"allow","rationale":"read-only build"}'`);
    const judge = new ExternalJudge({ command: [path] });
    const request = judgeRequest({ invocation: judgeInvocation({ finalInput: { command: `echo ${PLANTED_CREDENTIAL}; $(id)` } }) });
    const verdict = await judge.judge(request, new AbortController().signal);
    expect(verdict).toEqual({ decision: "allow", rationale: "read-only build" });
    const stdin = readFileSync(join(dir, "stdin.json"), "utf8");
    expect(stdin).not.toContain(PLANTED_CREDENTIAL);
    expect(JSON.parse(stdin)).toMatchObject({ version: 1, request: { sessionId: "session-root" } });
  });

  it("non-zero exit is an error; missing executable is unavailable; garbage is unparseable", async () => {
    const exit = script("cat >/dev/null\nexit 3");
    await expect(new ExternalJudge({ command: [exit.path] }).judge(judgeRequest(), new AbortController().signal)).rejects.toMatchObject({ kind: "error" });
    const missing = new ExternalJudge({ command: [join(tmpdir(), "ave-judge-missing", "judge")] });
    await expect(missing.judge(judgeRequest(), new AbortController().signal)).rejects.toMatchObject({ kind: "unavailable" });
    const garbage = script("cat >/dev/null\necho allow");
    await expect(new ExternalJudge({ command: [garbage.path] }).judge(judgeRequest(), new AbortController().signal)).rejects.toMatchObject({ kind: "unparseable" });
  });

  it("does not inherit the parent environment and keeps redacted, truncated stderr", async () => {
    const { path, dir } = script(
      `cat >/dev/null\nenv > "$(dirname "$0")/env.txt"\nprintf 'warn ${PLANTED_CREDENTIAL} ' >&2\nhead -c 6000 /dev/zero | tr '\\0' x >&2\nprintf '%s' '{"decision":"ask","rationale":"unsure"}'`,
    );
    process.env.JUDGE_PARENT_ONLY_SECRET = "must-not-leak";
    try {
      const verdict = await new ExternalJudge({ command: [path] }).judge(judgeRequest(), new AbortController().signal);
      expect(verdict.decision).toBe("ask");
      expect(verdict.diagnostics?.stderr).toContain("warn");
      expect(verdict.diagnostics?.stderr).not.toContain(PLANTED_CREDENTIAL);
      expect((verdict.diagnostics?.stderr ?? "").length).toBeLessThanOrEqual(4_097);
      const childEnv = readFileSync(join(dir, "env.txt"), "utf8");
      expect(childEnv).not.toContain("must-not-leak");
      expect(childEnv).toContain("PATH=");
    } finally {
      delete process.env.JUDGE_PARENT_ONLY_SECRET;
    }
  });

  it("stderr rides along on a failure but never becomes a decision", async () => {
    const { path } = script("cat >/dev/null\necho 'model crashed' >&2\nexit 2");
    const err = await new ExternalJudge({ command: [path] }).judge(judgeRequest(), new AbortController().signal).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(JudgeFailure);
    expect((err as JudgeFailure).kind).toBe("error");
    expect((err as JudgeFailure).diagnostics?.stderr).toContain("model crashed");
  });

  it("waits for disposal separately from a closed child whose group is retained", async () => {
    const childPid = 1_000_000_000;
    const child = Object.assign(new EventEmitter(), { pid: childPid }) as ChildProcess;
    const originalKill = process.kill.bind(process);
    const kill = vi.spyOn(process, "kill").mockImplementation((pid, signal) =>
      pid === -childPid && signal === 0 ? true : originalKill(pid, signal));
    const dispose = trackManagedChildProcess(child, { label: "retained-judge", killProcessGroup: true });
    try {
      const current = children.at(-1);
      if (!current) throw new Error("Judge child was not tracked");
      let disposed = false;
      void current.disposed.then(() => { disposed = true; });
      child.emit("close", 0, null);
      await current.closed;
      expect(disposed).toBe(false);
      expect(getManagedChildProcessCount()).toBe(1);
      dispose();
      await current.disposed;
      expect(disposed).toBe(true);
      expect(getManagedChildProcessCount()).toBe(0);
    } finally {
      dispose();
      kill.mockRestore();
    }
  });

  it("abort kills the whole process group", async () => {
    const { path } = pipeScript('cat >/dev/null\ncat "$(dirname "$0")/hold" &\nprintf \'%s\\n\' "$!"\nwait');
    const controller = new AbortController();
    const pending = new ExternalJudge({ command: [path] }).judge(judgeRequest(), controller.signal);
    const current = children.at(-1);
    if (!current?.child.stdout) throw new Error("Judge output is unavailable");
    const output = createInterface({ input: current.child.stdout });
    try {
      const [line] = await Promise.race([
        once(output, "line"),
        current.closed.then(() => { throw new Error("Judge exited before its child was ready"); }),
      ]);
      const grandchild = Number(line);
      expect(Number.isInteger(grandchild) && grandchild > 0).toBe(true);
      expect(process.kill(grandchild, 0)).toBe(true);
      controller.abort(new Error("stop"));
      await expect(pending).rejects.toThrow("stop");
      await Promise.all([current.closed, current.disposed]);
      expect(() => process.kill(grandchild, 0)).toThrow(expect.objectContaining({ code: "ESRCH" }));
    } finally {
      controller.abort();
      output.close();
    }
  });

  it("tracks the judge process as a managed child until it is gone", async () => {
    expect(getManagedChildProcessCount()).toBe(0);
    // An earlier group's disposal can finish while this judge is running.
    const earlier = new EventEmitter();
    const disposeEarlier = originalTrack(earlier as ChildProcess, { label: "previous-judge" });
    const controller = new AbortController();
    try {
      const slow = pipeScript('cat >/dev/null\nexec cat "$(dirname "$0")/hold"');
      expect(getManagedChildProcessCount()).toBe(1);
      const pending = new ExternalJudge({ command: [slow.path] }).judge(judgeRequest(), controller.signal);
      expect(getManagedChildProcessCount()).toBe(2);
      const current = children.at(-1);
      if (!current) throw new Error("Judge child was not tracked");
      earlier.emit("exit", 0, null);
      expect(getManagedChildProcessCount()).toBe(1);
      controller.abort(new Error("stop"));
      await expect(pending).rejects.toThrow("stop");
      await Promise.all([current.closed, current.disposed]);
      expect(getManagedChildProcessCount()).toBe(0);
    } finally {
      controller.abort();
      disposeEarlier();
    }
  });

  it("abort kills the process", async () => {
    const slow = pipeScript('cat >/dev/null\nexec cat "$(dirname "$0")/hold"');
    const controller = new AbortController();
    const pending = new ExternalJudge({ command: [slow.path] }).judge(judgeRequest(), controller.signal);
    const current = children.at(-1);
    if (!current) throw new Error("Judge child was not tracked");
    try {
      await once(current.child, "spawn");
      controller.abort(new Error("stop"));
      await expect(pending).rejects.toThrow("stop");
      await Promise.all([current.closed, current.disposed]);
      expect(current.child.signalCode).toBe("SIGKILL");
    } finally {
      controller.abort();
    }
  });
});

describe("buildExternalJudgeEnv", () => {
  it("passes only the base set plus configured names", () => {
    const env = buildExternalJudgeEnv(["JEV_ENDPOINT"], {
      PATH: "/usr/bin",
      HOME: "/home/example",
      LANG: "en_US.UTF-8",
      LC_CTYPE: "en_US.UTF-8",
      TMPDIR: "/tmp",
      JEV_ENDPOINT: "local",
      AVE_HOME: "/secret",
      GITHUB_TOKEN: "t",
      ANTHROPIC_API_KEY: "k",
    }, "linux");
    expect(env).toEqual({ PATH: "/usr/bin", HOME: "/home/example", LANG: "en_US.UTF-8", LC_CTYPE: "en_US.UTF-8", TMPDIR: "/tmp", JEV_ENDPOINT: "local" });
  });
});
