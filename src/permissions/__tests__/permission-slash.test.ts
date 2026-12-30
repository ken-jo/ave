import { useConfigurationOwner as installConfigurationOwnerFixture } from "../../__tests__/support/configuration-owner.js";

installConfigurationOwnerFixture();

import { afterEach, describe, it, expect, vi } from "vitest";
import { existsSync, mkdirSync, readFileSync, writeFileSync, chmodSync } from "node:fs";
import { join } from "node:path";
import {
  parsePermissionDirCommand,
  dispatchPermissionSlash,
  dispatchPermissionDirCommand,
  dispatchPermissionHooksCommand,
  dispatchPermissionReviewerCommand,
  dispatchPermissionReviewerCommandWithRewire,
} from "../permission-slash.js";
import {
  readPermissionSettings,
  writePermissionSettings,
  addAllowedDirectoryPersist,
  normalizePermissionSettings,
} from "../permission-settings-store.js";
import { validateDirectoryAddition } from "../allowed-directories.js";
import { PermissionTestResources } from "./test-resources.js";

// Only ever named in a fault; `normalizePermissionSettings` reads no file.
const SETTINGS_PATH = "/nonexistent/settings.json";

const resources = new PermissionTestResources();

const tmpSettingsPath = resources.tmpFilePaths("ave-perm-slash-", "settings.json");

afterEach(async () => {
  await resources.cleanup();
});

describe("parsePermissionDirCommand", () => {
  it("parses 'allow <path>'", () => {
    const r = parsePermissionDirCommand("allow /Users/example/work");
    expect(r).toEqual({ verb: "allow", path: "/Users/example/work", session: false, acknowledgeWarnings: false });
  });

  it("parses quoted paths with spaces", () => {
    const r = parsePermissionDirCommand('allow "/Users/example/My Project"');
    expect(r).toEqual({ verb: "allow", path: "/Users/example/My Project", session: false, acknowledgeWarnings: false });
  });

  it("parses 'allow <path> --session'", () => {
    const r = parsePermissionDirCommand("allow /Users/example/work --session");
    expect(r).toEqual({ verb: "allow", path: "/Users/example/work", session: true, acknowledgeWarnings: false });
  });

  it("parses 'allow --session <path>' (flag before path)", () => {
    const r = parsePermissionDirCommand("allow --session /Users/example/work");
    expect(r).toEqual({ verb: "allow", path: "/Users/example/work", session: true, acknowledgeWarnings: false });
  });

  it("parses 'allow --ack-warnings <path>'", () => {
    const r = parsePermissionDirCommand("allow --ack-warnings /Users/example/work");
    expect(r).toEqual({ verb: "allow", path: "/Users/example/work", session: false, acknowledgeWarnings: true });
  });

  it("parses 'deny <path>'", () => {
    const r = parsePermissionDirCommand("deny /tmp/staging");
    expect(r).toEqual({ verb: "deny", path: "/tmp/staging", session: false, acknowledgeWarnings: false });
  });

  it("parses 'list'", () => {
    const r = parsePermissionDirCommand("list");
    expect(r).toEqual({ verb: "list", path: "", session: false, acknowledgeWarnings: false });
  });

  it("rejects empty input", () => {
    const r = parsePermissionDirCommand("");
    expect(r).toMatchObject({ ok: false });
  });

  it("rejects unknown verb", () => {
    const r = parsePermissionDirCommand("toggle /foo");
    expect(r).toMatchObject({ ok: false });
  });

  it("rejects 'list' with extra arg", () => {
    const r = parsePermissionDirCommand("list /foo");
    expect(r).toMatchObject({ ok: false });
  });

  it("rejects 'allow' without path", () => {
    const r = parsePermissionDirCommand("allow");
    expect(r).toMatchObject({ ok: false });
  });

  it("rejects 'deny --session'", () => {
    const r = parsePermissionDirCommand("deny /tmp/foo --session");
    expect(r).toMatchObject({ ok: false });
  });

  it("rejects 'deny --ack-warnings'", () => {
    const r = parsePermissionDirCommand("deny /tmp/foo --ack-warnings");
    expect(r).toMatchObject({ ok: false });
  });

  it("rejects 'allow' with multiple paths", () => {
    const r = parsePermissionDirCommand("allow /foo /bar");
    expect(r).toMatchObject({ ok: false });
  });

  it("rejects unterminated quoted paths", () => {
    const r = parsePermissionDirCommand('allow "/foo');
    expect(r).toMatchObject({ ok: false });
  });
});

it("inspects display commands asynchronously and reads rollback state at the synchronous boundary", async () => {
  const store = await import("../permission-settings-store.js");
  const settings = normalizePermissionSettings({ permissions: {} }, SETTINGS_PATH);
  const inspect = vi.spyOn(store, "inspectPermissionSettings").mockResolvedValue(settings);
  const read = vi.spyOn(store, "readPermissionSettings").mockReturnValue(settings);
  const show = { verb: "show", value: "" } as const;
  const rewire = vi.fn(async () => {});
  try {
    const listed = await dispatchPermissionDirCommand(
      { verb: "list", path: "", session: false, acknowledgeWarnings: false }, SETTINGS_PATH,
    );
    expect(listed).toMatchObject({ ok: true, verb: "list", userAdditions: [] });
    const displayed = await dispatchPermissionReviewerCommandWithRewire(show, rewire, SETTINGS_PATH);
    expect(displayed).toMatchObject({ ok: true, verb: "show", settings: settings.permissions.reviewer });
    expect(inspect.mock.calls).toEqual([[SETTINGS_PATH], [SETTINGS_PATH]]);
    expect(read).not.toHaveBeenCalled();
    expect(rewire).not.toHaveBeenCalled();

    expect(await dispatchPermissionReviewerCommand(show, SETTINGS_PATH)).toEqual(displayed);
    expect(read).toHaveBeenCalledExactlyOnceWith(SETTINGS_PATH);
    expect(inspect).toHaveBeenCalledTimes(2);
  } finally {
    inspect.mockRestore();
    read.mockRestore();
  }
});

describe("dispatchPermissionDirCommand — allow", () => {
  it("persists a valid directory to settings.json", async () => {
    const path = tmpSettingsPath();
    const validation = validateDirectoryAddition("/Users/example/work");
    expect(validation.ok).toBe(true);
    const r = await dispatchPermissionDirCommand(
      { verb: "allow", path: "/Users/example/work", session: false, acknowledgeWarnings: false },
      path,
    );
    expect(r).toMatchObject({ ok: true, verb: "allow", sessionOnly: false });
    const onDisk = readPermissionSettings(path);
    expect(onDisk.permissions.additionalDirectories).toContain(
      validation.ok ? validation.canonicalPath : "",
    );
  });

  it("rejects sensitive path", async () => {
    const path = tmpSettingsPath();
    const r = await dispatchPermissionDirCommand(
      { verb: "allow", path: "/etc/shadow", session: false, acknowledgeWarnings: false },
      path,
    );
    expect(r).toMatchObject({ ok: false });
  });

  it("--session does NOT persist to disk", async () => {
    const path = tmpSettingsPath();
    const validation = validateDirectoryAddition("/Users/example/work");
    expect(validation.ok).toBe(true);
    const r = await dispatchPermissionDirCommand(
      { verb: "allow", path: "/Users/example/work", session: true, acknowledgeWarnings: false },
      path,
    );
    expect(r).toMatchObject({
      ok: true,
      sessionOnly: true,
      sessionDirectory: validation.ok ? validation.canonicalPath : "",
    });
    const onDisk = readPermissionSettings(path);
    expect(onDisk.permissions.additionalDirectories).toEqual([]);
  });

  it("requires explicit acknowledgement before persisting adjacency warnings (.git)", async () => {
    const path = tmpSettingsPath();
    const r = await dispatchPermissionDirCommand(
      { verb: "allow", path: "/Users/example/work/proj/.git", session: false, acknowledgeWarnings: false },
      path,
    );
    expect(r).toMatchObject({ ok: false, requiresAcknowledgement: true });
    if (!r.ok) {
      expect(r.warnings.some((w) => w.includes(".git"))).toBe(true);
    }
    const onDisk = readPermissionSettings(path);
    expect(onDisk.permissions.additionalDirectories).toEqual([]);
  });

  it("persists adjacency-warning paths only after acknowledgement", async () => {
    const path = tmpSettingsPath();
    const validation = validateDirectoryAddition("/Users/example/work/proj/.git");
    expect(validation.ok).toBe(true);
    const r = await dispatchPermissionDirCommand(
      { verb: "allow", path: "/Users/example/work/proj/.git", session: false, acknowledgeWarnings: true },
      path,
    );
    expect(r).toMatchObject({ ok: true, verb: "allow" });
    const onDisk = readPermissionSettings(path);
    expect(onDisk.permissions.additionalDirectories).toContain(
      validation.ok ? validation.canonicalPath : "",
    );
  });
});

describe("dispatchPermissionDirCommand — deny", () => {
  it("removes a directory from settings.json", async () => {
    const path = tmpSettingsPath();
    await addAllowedDirectoryPersist("/Users/example/work", path);
    await addAllowedDirectoryPersist("/Users/example/Documents", path);

    const r = await dispatchPermissionDirCommand(
      { verb: "deny", path: "/Users/example/work", session: false, acknowledgeWarnings: false },
      path,
    );
    expect(r).toMatchObject({ ok: true, verb: "deny" });
    const onDisk = readPermissionSettings(path);
    expect(onDisk.permissions.additionalDirectories).not.toContain("/Users/example/work");
    expect(onDisk.permissions.additionalDirectories).toContain("/Users/example/Documents");
  });
});

describe("dispatchPermissionDirCommand — injected workspace lifecycle", () => {
  it("delegates allow with the permission-slash source and returns lifecycle persistence", async () => {
    const directory = resources.makeTmpDir("ave-perm-lifecycle-allow-");
    const validation = validateDirectoryAddition(directory);
    expect(validation.ok).toBe(true);
    const persisted = [directory, join(directory, "other")];
    const allowDirectory = vi.fn(async () => persisted);
    const denyDirectory = vi.fn(async () => [] as string[]);

    const result = await dispatchPermissionDirCommand(
      { verb: "allow", path: directory, session: false, acknowledgeWarnings: false },
      undefined,
      { allowDirectory, denyDirectory },
    );

    expect(allowDirectory).toHaveBeenCalledWith(
      validation.ok ? validation.canonicalPath : directory,
      "permission-slash",
    );
    expect(result).toEqual({
      ok: true,
      verb: "allow",
      persisted,
      sessionOnly: false,
      warnings: [],
    });
  });

  it("delegates deny with the permission-slash source and returns lifecycle persistence", async () => {
    const directory = resources.makeTmpDir("ave-perm-lifecycle-deny-");
    const persisted = [join(directory, "remaining")];
    const allowDirectory = vi.fn(async () => [] as string[]);
    const denyDirectory = vi.fn(async () => persisted);

    const result = await dispatchPermissionDirCommand(
      { verb: "deny", path: directory, session: false, acknowledgeWarnings: false },
      undefined,
      { allowDirectory, denyDirectory },
    );

    expect(denyDirectory).toHaveBeenCalledWith(directory, "permission-slash");
    expect(result).toEqual({ ok: true, verb: "deny", persisted });
  });

  it("returns a stable structured error when lifecycle allow rejects", async () => {
    const directory = resources.makeTmpDir("ave-perm-lifecycle-allow-fail-");
    const allowDirectory = vi.fn(async () => {
      throw new Error("private allow failure");
    });
    const denyDirectory = vi.fn(async () => [] as string[]);

    const result = await dispatchPermissionDirCommand(
      { verb: "allow", path: directory, session: false, acknowledgeWarnings: false },
      undefined,
      { allowDirectory, denyDirectory },
    );

    expect(allowDirectory).toHaveBeenCalledWith(
      expect.any(String),
      "permission-slash",
    );
    expect(result).toEqual({ ok: false, error: "workspace lifecycle update failed" });
  });

  it("returns a stable structured error when lifecycle deny rejects", async () => {
    const directory = resources.makeTmpDir("ave-perm-lifecycle-deny-fail-");
    const allowDirectory = vi.fn(async () => [] as string[]);
    const denyDirectory = vi.fn(async () => {
      throw new Error("private deny failure");
    });

    const result = await dispatchPermissionDirCommand(
      { verb: "deny", path: directory, session: false, acknowledgeWarnings: false },
      undefined,
      { allowDirectory, denyDirectory },
    );

    expect(denyDirectory).toHaveBeenCalledWith(directory, "permission-slash");
    expect(result).toEqual({ ok: false, error: "workspace lifecycle update failed" });
  });

  it("fails closed for persistent mutations when the host lifecycle is unavailable", async () => {
    const directory = resources.makeTmpDir("ave-perm-lifecycle-missing-");

    const allowResult = await dispatchPermissionDirCommand({
      verb: "allow",
      path: directory,
      session: false,
      acknowledgeWarnings: false,
    });
    const denyResult = await dispatchPermissionDirCommand({
      verb: "deny",
      path: directory,
      session: false,
      acknowledgeWarnings: false,
    });

    expect(allowResult).toEqual({
      ok: false,
      error: "workspace lifecycle update failed",
    });
    expect(denyResult).toEqual({
      ok: false,
      error: "workspace lifecycle update failed",
    });
  });
});
describe("dispatchPermissionDirCommand — list", () => {
  it("returns defaults + user additions + effective scope", async () => {
    const path = tmpSettingsPath();
    await addAllowedDirectoryPersist("/Users/example/Documents", path);
    const r = await dispatchPermissionDirCommand(
      { verb: "list", path: "", session: false, acknowledgeWarnings: false },
      path,
    );
    expect(r).toMatchObject({ ok: true, verb: "list" });
    if (r.ok && r.verb === "list") {
      expect(r.userAdditions).toContain("/Users/example/Documents");
      // effective = defaults ∪ user-additions
      expect(r.effective.length).toBeGreaterThanOrEqual(r.defaults.length);
    }
  });
});

describe("readPermissionSettings — settings persistence", () => {
  it("returns empty default when file does not exist", () => {
    const path = tmpSettingsPath();
    const r = readPermissionSettings(path);
    expect(r.permissions.additionalDirectories).toEqual([]);
  });

  it("round-trips additionalDirectories", async () => {
    const path = tmpSettingsPath();
    await writePermissionSettings(
      { additionalDirectories: ["/Users/example/a", "/Users/example/b"] },
      path,
    );
    const r = readPermissionSettings(path);
    expect(r.permissions.additionalDirectories).toEqual([
      "/Users/example/a",
      "/Users/example/b",
    ]);
  });

  it("preserves unrelated top-level keys on write", async () => {
    const path = tmpSettingsPath();
    writeFileSync(
      path,
      JSON.stringify({ otherKey: "preserve me", permissions: {} }),
      "utf-8",
    );
    await writePermissionSettings({ additionalDirectories: ["/foo"] }, path);
    const raw = JSON.parse(readFileSync(path, "utf-8"));
    expect(raw.otherKey).toBe("preserve me");
    expect(raw.permissions.additionalDirectories).toEqual(["/foo"]);
  });

  it("falls back to defaults on malformed JSON", () => {
    const path = tmpSettingsPath();
    writeFileSync(path, "{not-json", "utf-8");
    const r = readPermissionSettings(path);
    expect(r.permissions.additionalDirectories).toEqual([]);
  });
});

describe("normalizePermissionSettings — canonical permissions", () => {
  it("ignores non-SOT 'allowedDirectories' entries", () => {
    const r = normalizePermissionSettings({
      permissions: { allowedDirectories: ["/legacy/dir"] },
    }, SETTINGS_PATH);
    expect(r.permissions.additionalDirectories).toEqual([]);
  });

  it("uses canonical 'additionalDirectories' when both keys are present", () => {
    const r = normalizePermissionSettings({
      permissions: {
        additionalDirectories: ["/new/dir"],
        allowedDirectories: ["/legacy/dir"],
      },
    }, SETTINGS_PATH);
    expect(r.permissions.additionalDirectories).toEqual(["/new/dir"]);
  });

  it("returns empty when neither key is present", () => {
    const r = normalizePermissionSettings({ permissions: {} }, SETTINGS_PATH);
    expect(r.permissions.additionalDirectories).toEqual([]);
  });
});

    // Preserve the inert allowedDirectories alias on writes; readers ignore it and only the canonical key grants authority.
describe("writePermissionSettings — the retired alias is inert, not honoured", () => {
  it("carries a legacy allowedDirectories key through a re-save without granting it", async () => {
    const path = tmpSettingsPath();
    writeFileSync(
      path,
      JSON.stringify({
        permissions: {
          allowedDirectories: ["/legacy"],
          someOtherKey: 42,
        },
      }),
      "utf-8",
    );
    await writePermissionSettings({ additionalDirectories: ["/new"] }, path);
    const raw = JSON.parse(readFileSync(path, "utf-8"));
    expect(raw.permissions.additionalDirectories).toEqual(["/new"]);
    // Untouched keys survive a persist — the alias is now just one of them.
    expect(raw.permissions.allowedDirectories).toEqual(["/legacy"]);
    expect(raw.permissions.someOtherKey).toBe(42);
    // And it grants nothing: only the canonical key reaches the reader.
    expect(readPermissionSettings(path).permissions.additionalDirectories).toEqual(["/new"]);
  });

  it("preserves an invalid reviewer setting until an explicit mode repair", async () => {
    const path = tmpSettingsPath();
    writeFileSync(
      path,
      JSON.stringify({ permissions: { reviewer: { mode: "nonsense-from-a-hand-edit" } } }),
      "utf-8",
    );
    await addAllowedDirectoryPersist("/new", path);
    const raw = JSON.parse(readFileSync(path, "utf-8"));
    expect(raw.permissions.reviewer.mode).toBe("nonsense-from-a-hand-edit");
    expect(raw.permissions.additionalDirectories).toHaveLength(1);
    const settings = readPermissionSettings(path);
    expect(settings.fault).toMatchObject({ kind: "reviewer-mode-invalid" });
    expect(settings.permissions.reviewer.mode).toBe("disabled");
  });
});

// FU2 — slash `/permission hooks accept|disable|reject` must broadcast `broadcastPermissionConfigChanged` so the renderer PermissionsTab quarantine banner live-refreshes (parity with the IPC hook-trust handlers in `ipc/domains/permissions.ts`). `list` is a read-only no-op and must NOT broadcast; failed commands must NOT broadcast. The broadcast decision in `conversation-loop.ts` is gated purely on the `dispatchPermissionHooksCommand` result shape (`result.ok` + `result.verb !== "list"`). This suite drives the real dispatcher against a temp hook fixture and asserts that exact predicate so a regression in the dispatcher's discriminator is caught here.
describe("dispatchPermissionHooksCommand — renderer broadcast gating (FU2)", () => {
  function hooksFixture() {
    const tmpDir = resources.makeTmpDir("ave-hook-trust-bcast-");
    const hooksDir = join(tmpDir, "hooks");
    const disabledDir = join(hooksDir, ".disabled");
    const lockfilePath = join(hooksDir, ".lockfile.json");
    mkdirSync(disabledDir, { recursive: true });
    return { hooksDir, disabledDir, lockfilePath };
  }

  function quarantineHook(disabledDir: string, fileName: string): void {
    const p = join(disabledDir, fileName);
    writeFileSync(p, "#!/bin/sh\necho '{\"action\":\"deny\",\"reason\":\"x\"}'");
    chmodSync(p, 0o755);
  }

  // Mirrors the conversation-loop gate exactly: broadcast iff the command succeeded AND mutated trust state (accept/disable/reject), never on `list`.
  function maybeBroadcast(
    result: Awaited<ReturnType<typeof dispatchPermissionHooksCommand>>,
    broadcast: () => void,
  ): void {
    if (!result.ok) return;
    if (result.verb === "list") return;
    broadcast();
  }

  it("broadcasts on a successful 'accept' (trust-state mutation)", async () => {
    const opts = hooksFixture();
    quarantineHook(opts.disabledDir, "perm-policy.sh");
    const broadcast = vi.fn();

    const result = await dispatchPermissionHooksCommand(
      { verb: "hooks", sub: "accept", name: "perm-policy.sh" },
      opts,
    );

    expect(result).toMatchObject({ ok: true, verb: "accept" });
    maybeBroadcast(result, broadcast);
    expect(broadcast).toHaveBeenCalledTimes(1);
  });

  it("does NOT broadcast on 'list' (read-only no-op)", async () => {
    const opts = hooksFixture();
    quarantineHook(opts.disabledDir, "perm-policy.sh");
    const broadcast = vi.fn();

    const result = await dispatchPermissionHooksCommand(
      { verb: "hooks", sub: "list" },
      opts,
    );

    expect(result).toMatchObject({ ok: true, verb: "list" });
    maybeBroadcast(result, broadcast);
    expect(broadcast).not.toHaveBeenCalled();
  });

  it("stops a trusted hook on 'disable', and deletes it on 'reject' only after that", async () => {
    const opts = hooksFixture();
    quarantineHook(opts.disabledDir, "perm-policy.sh");
    const run = (sub: "accept" | "disable" | "reject") => dispatchPermissionHooksCommand({ verb: "hooks", sub, name: "perm-policy.sh" }, opts);
    const running = () => existsSync(join(opts.hooksDir, "perm-policy.sh"));
    await run("accept");
    expect(await run("reject")).toEqual({ ok: false, error: expect.stringContaining("disable it first") });
    expect(running()).toBe(true);

    expect(await run("disable")).toMatchObject({ ok: true, verb: "disable" });
    expect(running()).toBe(false);
    expect(existsSync(join(opts.disabledDir, "perm-policy.sh"))).toBe(true);

    expect(await run("reject")).toMatchObject({ ok: true, verb: "reject" });
    expect(existsSync(join(opts.disabledDir, "perm-policy.sh"))).toBe(false);
  });

  it("does NOT broadcast on a failed command (no-op mutation)", async () => {
    const opts = hooksFixture();
    const broadcast = vi.fn();

    // No such quarantined hook → accept fails.
    const result = await dispatchPermissionHooksCommand(
      { verb: "hooks", sub: "accept", name: "perm-missing.sh" },
      opts,
    );

    expect(result.ok).toBe(false);
    maybeBroadcast(result, broadcast);
    expect(broadcast).not.toHaveBeenCalled();
  });
});

describe("/permission — a command that is not exactly right changes nothing", () => {
  const outcome = (command: string) => dispatchPermissionSlash(`/permission ${command}`, "user-keyboard");

  it.each([
    ["mode", /missing mode/],
    ["mode allow auto", /unknown extra argument\(s\): auto/],
    ["rules", /usage: \/permission rules/],
    ["rules list extra", /usage: \/permission rules/],
    ["rules add", /add requires action allow\|deny/],
    ["rules add ask bash(ls)", /add requires action allow\|deny/],
    ["rules remove deny", /remove requires a pattern/],
    // An unquoted pattern with a space must not become a shorter, broader rule.
    ["rules add allow bash(git status)", /add takes a single pattern/],
    ["rules add allow 'bash(git status)", /unterminated quoted argument/],
    ["hooks", /usage: \/permission hooks/],
    ["hooks list extra", /list takes no extra arguments/],
    ["hooks accept", /accept requires a hook name/],
    ["hooks accept one.sh two.sh", /accept requires a hook name/],
    ["hooks trust one.sh", /unknown subcommand 'trust'/],
    ["reviewer show extra", /show takes no extra arguments/],
    ["grant everything", /unknown subcommand 'grant'/],
  ])("refuses '/permission %s'", (command, error) => {
    expect(outcome(command)).toEqual({ kind: "parse-error", error: expect.stringMatching(error) });
  });

  it("keeps a quoted rule pattern whole", () => {
    expect(outcome('rules add deny "bash(git push *)"')).toEqual({
      kind: "rules", needsModal: false, cmd: { verb: "rules", sub: "add", action: "deny", pattern: "bash(git push *)" },
    });
  });

  it("reads an escaped quote inside a quoted path as part of the path", () => {
    expect(outcome('dir allow "/Users/example/a \\"b\\" c"')).toMatchObject({ kind: "dir", cmd: { verb: "allow", path: '/Users/example/a "b" c' } });
    expect(outcome('dir allow "/Users/example/a\\')).toEqual({ kind: "parse-error", error: "unterminated escape in quoted argument" });
  });

  it("refuses text that only starts like the command", () => {
    expect(dispatchPermissionSlash("/permissions mode allow", "user-keyboard")).toMatchObject({ kind: "parse-error" });
  });
});

describe("/allow — the dispatcher's trust-origin gate covers it too", () => {
  // `/allow` shares `dispatchPermissionSlash` specifically so it inherits this boundary. Agent output, tool results, plugin text and remote-controller messages all reach the composer; none of them may submit an approval sentence on the user's behalf.
  it.each(["llm-tool-arg", "plugin-emitted", "app-emitted", "unknown"] as const)(
    "refuses a %s origin and hands back inert text",
    (origin) => {
      const outcome = dispatchPermissionSlash("/allow 이 폴더 계속 허용", origin);
      expect(outcome.kind).toBe("rejected-non-user-origin");
      if (outcome.kind !== "rejected-non-user-origin") return;
      // The leading slash is stripped, so the echo cannot re-enter as a command.
      expect(outcome.sanitized.startsWith("/")).toBe(false);
    },
  );

  it("carries the sentence through untouched from user-keyboard input", () => {
    const sentence = "  이 폴더는 앞으로 계속 열어도 돼  ";
    const outcome = dispatchPermissionSlash(`/allow ${sentence}`, "user-keyboard");
    expect(outcome.kind).toBe("allow");
    if (outcome.kind !== "allow") return;
    // Nothing tokenizes, path-matches or negation-scans it here. The parser's only job is to hand the words to a selector that can pick a scope but cannot author one.
    expect(outcome.cmd.sentence).toBe(sentence.trim());
    expect(outcome.needsModal).toBe(false);
  });

  it("asks for a sentence rather than proposing anything on a bare /allow", () => {
    const outcome = dispatchPermissionSlash("/allow", "user-keyboard");
    expect(outcome.kind).toBe("parse-error");
  });

  it("does not swallow a command that merely starts with the same letters", () => {
    const outcome = dispatchPermissionSlash("/allowlist show", "user-keyboard");
    expect(outcome.kind).toBe("parse-error");
    if (outcome.kind !== "parse-error") return;
    expect(outcome.error).toContain("/permission");
  });
});
