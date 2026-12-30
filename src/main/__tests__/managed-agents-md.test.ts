import { chmodSync, linkSync, mkdirSync, readFileSync, readdirSync, statSync, writeFileSync } from "node:fs";
import { basename, dirname, join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { INVALID_MANAGED_AGENTS_MARKER_CASES } from "../../__tests__/support/managed-agents-marker-fixtures.js";
import { useTempDirs as registerTempDirs } from "../../__tests__/test-helpers.js";
import { committedDirectorySyncError } from "../../lib/atomic-file.js";
import { MemoryManager } from "../../memory/memory-manager.js";
import { AVE_HOME_INPUT_MAX_BYTES, readAveHomeInputSync } from "../../shared/ave-home-trust.js";
import * as appVersion from "../../shared/app-version.js";
import * as authority from "../../shared/ave-home-authority.js";
import { configureHostResources } from "../host-resources.js";
import { seedAveHomeDocs } from "../seed-ave-home-docs.js";

const stage = vi.hoisted(() => ({ beforeUnlink: vi.fn<(name: string) => void>() }));

vi.mock("node:fs", async (importOriginal) => {
  const actual = await importOriginal<typeof import("node:fs")>();
  return {
    ...actual,
    unlinkSync: (...args: Parameters<typeof actual.unlinkSync>) => {
      const name = String(args[0]);
      if (basename(name).startsWith(".AGENTS.md.") && name.endsWith(".tmp")) stage.beforeUnlink(name);
      actual.unlinkSync(...args);
    },
  };
});

const fixture = registerTempDirs("ave-managed-agents-");
const begin = "<!-- AVE:BEGIN MANAGED build=1.2.3 -->";
const end = "<!-- AVE:END MANAGED -->";
const body = "# Ave Runtime Assistant Contract\n\nRuntime rules.\n";
const block = (newline = "\n") => (`${begin}\n${body}${end}`).replaceAll("\n", newline);
let path: string;

beforeEach(() => {
  const root = fixture();
  const resources = join(root, "resources");
  mkdirSync(resources);
  writeFileSync(join(resources, "AGENTS.md"), body);
  configureHostResources({ resourcePath: resources, isPackaged: false });
  const home = join(root, "home");
  mkdirSync(home);
  vi.stubEnv("AVE_HOME", home);
  path = join(home, "AGENTS.md");
  vi.spyOn(appVersion, "getAveAppVersion").mockReturnValue("1.2.3");
});

afterEach(() => {
  stage.beforeUnlink.mockReset();
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
});

describe("managed home instructions", () => {
  it.each(["absent", "empty"])("publishes just the block for an %s document", async (shape) => {
    if (shape === "empty") writeFileSync(path, "");
    expect(await seedAveHomeDocs()).toMatchObject({ agentsRefreshStatus: null });
    expect(readFileSync(path, "utf8")).toBe(`${block()}\n`);
  });

  it("prepends after the BOM while preserving unmarked user bytes", async () => {
    const user = "안녕하세요\r\n# Preferences\nLast line";
    writeFileSync(path, `\ufeff${user}`);
    await seedAveHomeDocs();
    expect(readFileSync(path)).toEqual(Buffer.from(`\ufeff${block()}\n${user}`));
    await seedAveHomeDocs();
    expect(readFileSync(path)).toEqual(Buffer.from(`\ufeff${block()}\n${user}`));
  });

  it.each(INVALID_MANAGED_AGENTS_MARKER_CASES)("refuses invalid marker text (%s) and preserves the file bytes", async (_shape, text) => {
    writeFileSync(path, text);
    vi.mocked(appVersion.getAveAppVersion).mockReturnValue("2.0.0");
    expect(await seedAveHomeDocs()).toMatchObject({ agentsRefreshStatus: "invalid-markers" });
    expect(readFileSync(path)).toEqual(Buffer.from(text));
  });

  it.each([
    ["bare CR throughout", "\r"],
    ["bare CR at the opening marker and LF afterward", "\n"],
  ])("refuses startup refresh and Roles save with %s and preserves the file bytes", async (_shape, bodyNewline) => {
    const text = `${begin}\rManaged instructions${bodyNewline}${end}`;
    const bytes = Buffer.from(text);
    writeFileSync(path, bytes);
    expect(readAveHomeInputSync(path).status).toBe("trusted");
    vi.mocked(appVersion.getAveAppVersion).mockReturnValue("2.0.0");
    expect(await seedAveHomeDocs()).toMatchObject({ agentsRefreshStatus: "invalid-markers" });
    expect(readFileSync(path)).toEqual(bytes);

    const memory = new MemoryManager({ aveDir: dirname(path) });
    const read = memory.getAgentsMdEditorDocument();
    if (!read.ok) throw new Error("Could not read the editor fixture");
    const draft = `${begin}\nUpdated managed instructions\n${end}`;
    expect(await memory.updateAgentsMdIfUnchanged(read.document.baseline, draft))
      .toEqual({ ok: false, error: "agents-doc-invalid-markers" });
    expect(readFileSync(path)).toEqual(bytes);
  });

  it("refreshes a block after an unclosed list-item fence", async () => {
    const example = "- Example\r\n\r\n  ~~~md\r\n  Sample\r\n\r\n";
    writeFileSync(path, `${example}${block()}\nUser instructions`);
    vi.mocked(appVersion.getAveAppVersion).mockReturnValue("2.0.0");
    expect(await seedAveHomeDocs()).toMatchObject({ agentsRefreshStatus: null });
    expect(readFileSync(path)).toEqual(Buffer.from(`${example}${block().replace("1.2.3", "2.0.0")}\nUser instructions`));
  });

  it("preserves the bytes and mtime of the current build", async () => {
    const current = `\ufeff${block().replace("Runtime rules.", "Local edits.")}\r\n# User`;
    writeFileSync(path, current);
    const before = statSync(path, { bigint: true });
    const create = vi.spyOn(authority, "createAveHomeAuthorityFileIf");
    const replace = vi.spyOn(authority, "replaceAveHomeAuthorityFileIfAsync");
    await seedAveHomeDocs();
    expect(create).not.toHaveBeenCalled();
    expect(replace).not.toHaveBeenCalled();
    expect(readFileSync(path)).toEqual(Buffer.from(current));
    expect(statSync(path, { bigint: true }).mtimeNs).toBe(before.mtimeNs);
  });

  it("replaces only the managed span using its original newline and EOF shape", async () => {
    const user = "\ufeffFirst line\nLast user line\r\n";
    writeFileSync(path, user + block("\r\n").replace("Runtime rules.", "Prior build rules."));
    vi.mocked(appVersion.getAveAppVersion).mockReturnValue("2.0.0");
    await seedAveHomeDocs();
    expect(readFileSync(path)).toEqual(Buffer.from(user + block("\r\n").replace("1.2.3", "2.0.0")));
  });

  it("keeps both exterior byte slices around a terminated managed block", async () => {
    const prefix = "\ufeff먼저\nTitle\r\n";
    const suffix = "다음 줄\n終端\r\nEOF";
    const prior = block("\r\n").replace("Runtime rules.", "Prior build rules.");
    writeFileSync(path, `${prefix}${prior}\r\n${suffix}`);
    vi.mocked(appVersion.getAveAppVersion).mockReturnValue("2.0.0");
    expect(await seedAveHomeDocs()).toMatchObject({ agentsRefreshStatus: null });
    const replacement = block("\r\n").replace("1.2.3", "2.0.0");
    const expected = `${prefix}${replacement}\r\n${suffix}`;
    expect(readFileSync(path)).toEqual(Buffer.from(expected));
  });

  it("restores a removed block at startup", async () => {
    await seedAveHomeDocs();
    const user = "Instructions from the user.";
    writeFileSync(path, user);
    await seedAveHomeDocs();
    expect(readFileSync(path, "utf8")).toBe(`${block()}\n${user}`);
  });

  it("refuses a refresh whose proposed bytes exceed the trust read limit", async () => {
    const user = "한".repeat(Math.floor(AVE_HOME_INPUT_MAX_BYTES / 3));
    writeFileSync(path, user);
    const before = statSync(path, { bigint: true });
    expect(await seedAveHomeDocs()).toMatchObject({ agentsRefreshStatus: "too-large" });
    expect(statSync(path, { bigint: true }).mtimeNs).toBe(before.mtimeNs);
    expect(readFileSync(path, "utf8") === user).toBe(true);
  });

  it("refuses a read-only target without changing it", async () => {
    const user = "Keep these instructions.";
    writeFileSync(path, user);
    chmodSync(path, 0o400);
    const before = statSync(path, { bigint: true });
    try {
      expect(await seedAveHomeDocs()).toMatchObject({ agentsRefreshStatus: "read-only" });
      expect(readFileSync(path, "utf8")).toBe(user);
      expect(statSync(path, { bigint: true }).mtimeNs).toBe(before.mtimeNs);
    } finally {
      chmodSync(path, 0o600);
    }
  });

  it("refuses the final publication after a competing write", async () => {
    writeFileSync(path, "Original user text.\n");
    const replace = authority.replaceAveHomeAuthorityFileIfAsync;
    const replacement = "Competing user text.\n";
    vi.spyOn(authority, "replaceAveHomeAuthorityFileIfAsync").mockImplementationOnce(
      (file, content, precondition, mode) => replace(file, content, precondition, mode, () => {
        writeFileSync(path, replacement);
      }),
    );
    expect(await seedAveHomeDocs()).toMatchObject({ agentsRefreshStatus: "changed" });
    expect(readFileSync(path, "utf8")).toBe(replacement);
  });

  it.runIf(process.platform === "win32")("retries stage cleanup after publication and refreshes the resulting file", async () => {
    stage.beforeUnlink.mockImplementationOnce(() => {
      expect(statSync(path).nlink).toBe(2);
      throw Object.assign(new Error("Transient stage lock"), { code: "EBUSY" });
    });
    expect(await seedAveHomeDocs()).toMatchObject({ agentsRefreshStatus: null });
    expect(stage.beforeUnlink).toHaveBeenCalledTimes(2);
    expect(statSync(path).nlink).toBe(1);
    expect(readdirSync(dirname(path))).toEqual(["AGENTS.md"]);
    vi.mocked(appVersion.getAveAppVersion).mockReturnValue("2.0.0");
    expect(await seedAveHomeDocs()).toMatchObject({ agentsRefreshStatus: null });
    expect(readFileSync(path, "utf8")).toBe(`${block().replace("1.2.3", "2.0.0")}\n`);
  });

  it("reports an unresolved cleanup failure as a committed publication", async () => {
    stage.beforeUnlink.mockImplementation(() => {
      expect(statSync(path).nlink).toBe(2);
      throw Object.assign(new Error("Stage cleanup failed"), { code: "EIO" });
    });
    expect(await seedAveHomeDocs()).toMatchObject({ agentsRefreshStatus: "cleanup-warning" });
    expect(stage.beforeUnlink).toHaveBeenCalledOnce();
    expect(readFileSync(path, "utf8")).toBe(`${block()}\n`);
    expect(statSync(path).nlink).toBe(2);
  });

  it("refuses a linked target", async () => {
    const original = join(dirname(path), "source.md");
    writeFileSync(original, "User instructions.\n");
    linkSync(original, path);
    expect(await seedAveHomeDocs()).toMatchObject({ agentsRefreshStatus: "blocked" });
    expect(readFileSync(original, "utf8")).toBe("User instructions.\n");
    expect(statSync(path).nlink).toBe(2);
  });

  it("keeps the original and drops the candidate when the post-flush hook fails", async () => {
    const original = "User instructions.\n";
    writeFileSync(path, original);
    const replace = authority.replaceAveHomeAuthorityFileIfAsync;
    vi.spyOn(authority, "replaceAveHomeAuthorityFileIfAsync").mockImplementationOnce(
      (name, text, precondition, mode) => replace(name, text, precondition, mode, () => {
        throw new Error("Injected staging failure");
      }),
    );
    expect(await seedAveHomeDocs()).toMatchObject({ agentsRefreshStatus: "blocked" });
    expect(readFileSync(path, "utf8")).toBe(original);
    expect(readdirSync(dirname(path))).toEqual(["AGENTS.md"]);
  });

  it("maps a tagged directory-sync error to a durability warning after replacement", async () => {
    const original = "User instructions.\n";
    writeFileSync(path, original);
    const replace = authority.replaceAveHomeAuthorityFileIfAsync;
    vi.spyOn(authority, "replaceAveHomeAuthorityFileIfAsync").mockImplementationOnce(
      async (name, text, precondition, mode) => {
        await replace(name, text, precondition, mode);
        throw committedDirectorySyncError(new Error("Injected directory sync failure"));
      },
    );
    expect(await seedAveHomeDocs()).toMatchObject({ agentsRefreshStatus: "durability-warning" });
    expect(readFileSync(path, "utf8")).toBe(`${block()}\n${original}`);
  });

  it("refuses an invalid packaged body", async () => {
    const resourcePath = join(fixture(), "invalid");
    mkdirSync(resourcePath);
    writeFileSync(join(resourcePath, "AGENTS.md"), Buffer.from([0xff, 0xff]));
    configureHostResources({ resourcePath, isPackaged: true });
    writeFileSync(path, "Original");
    expect(await seedAveHomeDocs()).toMatchObject({ agentsRefreshStatus: "invalid-package" });
    expect(readFileSync(path, "utf8")).toBe("Original");
  });

  it.each([
    ["orphaned", begin],
    ["duplicate", `${begin}\n${end}\n${begin}\n${end}`],
    ["reversed", `${end}\n${begin}\n`],
    ["nested", `${begin}\n${begin}\n${end}\n${end}\n`],
    ["mixed closing delimiters", `${begin}\r\nManaged\r\n ${end}\r\nUser instructions 한글\r\n${end}`],
    ["malformed", `<!-- AVE:BEGIN MANAGED build=? -->\n${end}\n`],
  ])("refuses invalid marker text (%s) and preserves the source", async (_shape, text) => {
    writeFileSync(path, text);
    expect(await seedAveHomeDocs()).toMatchObject({ agentsRefreshStatus: "invalid-markers" });
    expect(readFileSync(path)).toEqual(Buffer.from(text));
  });
});
