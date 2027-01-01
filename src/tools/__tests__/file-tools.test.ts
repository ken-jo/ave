import fsPromises from "node:fs/promises";
import { useConfigurationOwner } from "../../__tests__/support/configuration-owner.js";
import { canCreateSymlinks } from "../../__tests__/support/symlink-capability.js";
import { describe, it, expect, beforeEach, afterEach, beforeAll, afterAll, vi } from "vitest";
import { cleanupTmpDir } from "../../__tests__/support/tmp-dir-teardown.js";
import { execFileSync } from "node:child_process";
import {
  chmodSync,
  existsSync,
  linkSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  renameSync,
  rmSync,
  statSync,
  symlinkSync,
  truncateSync,
  utimesSync,
  writeFileSync,
} from "node:fs";
import crypto, { randomUUID } from "node:crypto";
import { syncBuiltinESMExports } from "node:module";
import { homedir, tmpdir } from "node:os";
import { join, resolve } from "node:path";

import { configureHostResources } from "../../main/host-resources.js";
import * as heldFiles from "../../main/browser/browser-download-files.js";
import { withOwnedWrites } from "../../main/terminal/changed-file-evidence.js";
import { buildImagePreparationEntry, imageFixturePath } from "../../__tests__/support/image-preparation-runtime.js";
import { IMAGE_PREPARATION_POLICY } from "../../shared/image-preparation-policy.js";
import {
  MAX_TOOL_RESULT_TOKENS,
  MIN_TOOL_RESULT_TOKENS,
  toolResultTokenCap,
  trimOversizedToolResult as trimAt,
} from "../../shared/tool-result-trim.js";
import { getPreflightThreshold, getUsableContext } from "../../shared/context-budget.js";
import { budgetTokens } from "../../shared/token-estimate.js";
import { ConversationHistory } from "../../engine/conversation-history.js";
import { prepareMarkedToolResultsForWire } from "../../engine/wire-serialize.js";
import type { GenericMessage } from "../../engine/llm/types.js";

const imageRuntime = vi.hoisted(() => ({ directory: "" }));
vi.mock("../../main/main-paths.js", async (original) => ({
  ...await original<typeof import("../../main/main-paths.js")>(),
  get mainDir() { return imageRuntime.directory; },
}));

import { ToolRegistry } from "../registry.js";
import {
  ApplyPatchInputSchema,
  ApplyPatchTool,
  collectFiles,
  globAlternatives,
  createFileTools,
  DeleteFileTool,
  EditFileTool,
  GlobFilesTool,
  GrepFilesTool,
  ListFilesTool,
  MoveFileTool,
  MultiEditTool,
  ReadFileTool,
  ViewImageTool,
  WriteFileTool,
  withProjectWriteRoots,
  isFileCopyCheckpointSupported,
} from "../file-tools.js";
import { allowKeyMaterialInspectionUnder, canonicalizePathForMatch, caseFoldForMatch } from "../../permissions/sensitive-paths.js";
import type { ToolExecutionContext } from "../base.js";
import {
  dispatchPermissionDirCommand,
  parsePermissionDirCommand,
} from "../../permissions/permission-slash.js";
import { parseJsonRecord as parse } from "../../__tests__/test-helpers.js";
import { fileReadKey, recordFileRead, sha256Hex } from "../file-read-state.js";
import { imageInputRecoveryMessage } from "../../shared/model-capability-settings.js";
import { translate } from "../../i18n/translate.js";

let workDir: string;
let sessionId: string;

function ctx(): ToolExecutionContext {
  return { cwd: workDir, extraAllowedDirectories: [], metadata: { sessionId } };
}

// A context without a round's cap gets the smallest cap; the older read_file cases pin that.
const trimOversizedToolResult = (content: string) => trimAt(content, MIN_TOOL_RESULT_TOKENS);

function capForWindow(window: number): number {
  return toolResultTokenCap({ usableContext: getUsableContext(window), preflight: getPreflightThreshold(window) });
}

function cappedCtx(capTokens: number): ToolExecutionContext {
  return { ...ctx(), toolResultTokenCap: capTokens };
}

// Source-like 40-character lines.
function sourceFile(name: string, count: number): void {
  const lines = Array.from({ length: count }, (_, i) =>
    `  const v${String(i).padStart(5, "0")} = compute(${String(i).padStart(5, "0")}); //`);
  writeFileSync(join(workDir, name), `${lines.join("\n")}\n`);
}

// Record the session read required before mutation.
async function readFirst(path: string): Promise<void> {
  const read = await new ReadFileTool().execute({ path, offset: 0, limit: 50 }, ctx());
  expect(read.isError, read.output).toBe(false);
}

function readLines(output: string): string[] {
  return output.split("\n").slice(1).map((line) => line.replace(/^ *\d+\t/, ""));
}

// list_files / glob_files text: a root header line, then one entry per line with its path first.
function listingRows(output: string): string[] {
  return output.split("\n").slice(1).filter((line) => line.length > 0).map((line) => line.split("\t")[0]);
}

beforeEach(() => {
  sessionId = randomUUID();
  workDir = mkdtempSync(join(tmpdir(), "ave-file-tools-"));
  mkdirSync(join(workDir, "src", "nested"), { recursive: true });
  writeFileSync(join(workDir, "src", "a.ts"), "alpha\nneedle one\nomega\n", "utf8");
  writeFileSync(join(workDir, "src", "nested", "b.ts"), "beta\nneedle two\n", "utf8");
  writeFileSync(join(workDir, "README.md"), "# Ave\nneedle docs\n", "utf8");
});

afterEach(async () => {
  await cleanupTmpDir(workDir);
});

useConfigurationOwner();

describe("view_image tool", () => {
  beforeAll(async () => {
    configureHostResources({ resourcePath: resolve("resources"), isPackaged: false });
    imageRuntime.directory = await buildImagePreparationEntry("file-image-runtime");
  });
  afterAll(async () => { await cleanupTmpDir(imageRuntime.directory); });

  it.each(["png", "jpeg", "gif", "webp"])("decodes a valid %s file and returns a bounded visual copy", async (format) => {
    const bytes = readFileSync(imageFixturePath(`grid.${format}`));
    writeFileSync(join(workDir, "image.data"), bytes);
    const res = await new ViewImageTool().execute({ path: "image.data", maxDimension: 4 }, ctx());
    expect(res.isError, res.output).toBe(false);
    expect(res.image).toMatchObject({ mimeType: "image/png", width: 4, height: 2 });
    expect(Buffer.from(res.image!.data, "base64").length).toBe(res.image?.bytes);
    expect(parse(res.output)).toMatchObject({ loaded: true, originalFormat: format, originalWidth: 8, originalHeight: 4, resized: true });
    expect(readFileSync(join(workDir, "image.data"))).toEqual(bytes);
  });

  it("rejects a truncated header that used to pass as an image", async () => {
    writeFileSync(join(workDir, "fake.png"), readFileSync(imageFixturePath("grid.png")).subarray(0, 12));
    const res = await new ViewImageTool().execute({ path: "fake.png" }, ctx());
    expect(res.isError).toBe(true);
    expect(res.image).toBeUndefined();
    expect(res.output).toContain("invalid-image");
  });

  it("reports unsupported input separately from size recovery, including oversized files", async () => {
    writeFileSync(join(workDir, "unsupported.ppm"), "P6\n8 4\n255\n");
    truncateSync(join(workDir, "unsupported.ppm"), IMAGE_PREPARATION_POLICY.maxInputBytes + 1);
    const res = await new ViewImageTool().execute({ path: "unsupported.ppm" }, ctx());
    expect(res.isError).toBe(true);
    expect(res.output).toContain("unsupported-image");
    expect(res.output).toContain("PNG, JPEG, GIF and WebP");
    expect(res.output).toContain("Convert");
    expect(res.image).toBeUndefined();
  });

  it("limits original file reads independently of the output byte budget", async () => {
    writeFileSync(join(workDir, "big.png"), readFileSync(imageFixturePath("grid.png")));
    truncateSync(join(workDir, "big.png"), IMAGE_PREPARATION_POLICY.maxInputBytes + 1);
    const res = await new ViewImageTool().execute({ path: "big.png", maxBytes: 128 }, ctx());
    expect(res.isError).toBe(true);
    expect(res.output).toContain("image-input-limit");
    expect(res.output).toContain("derived output");
    expect(res.image).toBeUndefined();
  });

  it("rejects a path outside the allowed scope (same guard as read_file)", async () => {
    const res = await new ViewImageTool().execute({ path: "../sneak.png" }, ctx());
    expect(res.isError).toBe(true);
    expect(res.image).toBeUndefined();
  });

  it("is registered by createFileTools", () => {
    expect(createFileTools().map((t) => t.name)).toContain("view_image");
  });
});

describe("file native tools", () => {
  it("rejects an automatic write after an admitted parent is replaced with an external symlink", async () => {
    const outside = mkdtempSync(join(tmpdir(), "ave-file-outside-"));
    try {
      const roots = [caseFoldForMatch(canonicalizePathForMatch(workDir))];
      renameSync(join(workDir, "src"), join(workDir, "original-src"));
      symlinkSync(outside, join(workDir, "src"), "junction");
      const result = await withProjectWriteRoots(roots, () => new WriteFileTool().execute(
        { path: "src/escaped.txt", content: "must not escape" },
        { ...ctx(), extraAllowedDirectories: [outside] },
      ));
      expect(result.isError).toBe(true);
      expect(result.output).toContain("escaped project roots");
      expect(existsSync(join(outside, "escaped.txt"))).toBe(false);
    } finally {
      await cleanupTmpDir(outside);
    }
  });

  it("admits only bounded regular files for recoverable copy operations", async () => {
    expect(await isFileCopyCheckpointSupported("README.md", workDir)).toBe(true);
    expect(await isFileCopyCheckpointSupported("src", workDir)).toBe(false);
    expect(await isFileCopyCheckpointSupported("missing.txt", workDir)).toBe(false);
  });

  describe.each([
    ["edit_file", EditFileTool],
    ["multi_edit", MultiEditTool],
  ] as const)("%s literal replacement content", (name, ToolClass) => {
    describe.each([false, true])("replaceAll=%s", (replaceAll) => {
      it.each([
        ["matched text token", "$&"],
        ["dollar token", "$$"],
        ["prefix token", "$`"],
        ["suffix token", "$'"],
        ["ordinary text", "updated text"],
      ])("stores the %s as supplied", async (_label, newText) => {
        const path = join(workDir, "literal-replacement.txt");
        writeFileSync(path, "before alpha after\n");
        await readFirst(path);
        const replacement = { oldText: "alpha", newText, replaceAll };
        const result = await new ToolClass().execute(
          name === "edit_file" ? { path, ...replacement } : { path, replacements: [replacement] },
          ctx(),
        );
        expect(result.isError).toBe(false);
        expect(parse(result.output).replacements).toBe(1);
        expect(readFileSync(path, "utf8")).toBe(`before ${newText} after\n`);
      });
    });

    it("stores literal replacement tokens at every match", async () => {
      const path = join(workDir, "literal-global.txt");
      writeFileSync(path, "before alpha middle alpha after\n");
      await readFirst(path);
      const newText = "$& $$ $` $'";
      const replacement = { oldText: "alpha", newText, replaceAll: true };
      const result = await new ToolClass().execute(
        name === "edit_file" ? { path, ...replacement } : { path, replacements: [replacement] },
        ctx(),
      );
      expect(result.isError).toBe(false);
      expect(parse(result.output).replacements).toBe(2);
      expect(readFileSync(path, "utf8")).toBe(`before ${newText} middle ${newText} after\n`);
    });

    it.each(["missing", "ambiguous"] as const)("does not write when the match is %s", async (kind) => {
      const path = join(workDir, "literal-rejected.txt");
      const source = "before alpha middle alpha after\n";
      writeFileSync(path, source);
      await readFirst(path);
      const replacement = { oldText: kind === "missing" ? "absent" : "alpha", newText: "$&" };
      const result = await new ToolClass().execute(
        name === "edit_file" ? { path, ...replacement } : { path, replacements: [replacement] },
        ctx(),
      );
      expect(result.isError).toBe(true);
      expect(result.output).toContain(kind === "missing" ? "oldText not found" : "matched 2 times");
      if (kind === "missing") {
        expect(result.output).toContain("Re-read the target range");
        expect(result.output).not.toContain("replaceAll");
      } else {
        expect(result.output).toContain("Include surrounding lines to target one match. Use replaceAll=true only to change every match.");
      }
      expect(readFileSync(path, "utf8")).toBe(source);
    });
  });

  describe.each([
    ["edit_file", EditFileTool],
    ["multi_edit", MultiEditTool],
  ] as const)("%s text copied from a numbered read", (name, ToolClass) => {
    it.each([
      ["lf", "\n"],
      ["crlf", "\r\n"],
      ["cr", "\r"],
    ])("edits a %s file from the read lines and keeps its separator", async (_label, separator) => {
      const path = join(workDir, "round-trip.txt");
      writeFileSync(path, `before${separator}alpha${separator}beta${separator}after${separator}`);
      const read = await new ReadFileTool().execute({ path, offset: 1, limit: 2 }, ctx());
      expect(read.isError).toBe(false);
      const oldText = readLines(read.output).join("\n");
      expect(oldText).toBe("alpha\nbeta");
      const replacement = { oldText, newText: "updated\nentry" };
      const edit = await new ToolClass().execute(
        name === "edit_file" ? { path, ...replacement } : { path, replacements: [replacement] },
        ctx(),
      );
      expect(edit.isError, edit.output).toBe(false);
      expect(readFileSync(path, "utf8"))
        .toBe(`before${separator}updated${separator}entry${separator}after${separator}`);
    });

    it("accepts text that still carries the read line-number prefixes", async () => {
      const path = join(workDir, "prefixed.txt");
      writeFileSync(path, "one\ntwo\nthree\n");
      const read = await new ReadFileTool().execute({ path, offset: 0, limit: 10 }, ctx());
      const copied = read.output.split("\n").slice(2, 4).join("\n");
      expect(copied).toBe("     2\ttwo\n     3\tthree");
      const replacement = { oldText: copied, newText: "     2\tTWO\n     3\tTHREE" };
      const edit = await new ToolClass().execute(
        name === "edit_file" ? { path, ...replacement } : { path, replacements: [replacement] },
        ctx(),
      );
      expect(edit.isError, edit.output).toBe(false);
      expect(readFileSync(path, "utf8")).toBe("one\nTWO\nTHREE\n");
    });

    it("keeps exact matching for a file with mixed separators", async () => {
      const path = join(workDir, "mixed.txt");
      const source = "alpha\r\nbeta\ngamma\n";
      writeFileSync(path, source);
      await readFirst(path);
      const replacement = { oldText: "alpha\nbeta", newText: "updated" };
      const edit = await new ToolClass().execute(
        name === "edit_file" ? { path, ...replacement } : { path, replacements: [replacement] },
        ctx(),
      );
      expect(edit.isError).toBe(true);
      expect(edit.output).toContain("oldText not found");
      expect(readFileSync(path, "utf8")).toBe(source);
    });
  });

  describe.each([
    ["edit_file", EditFileTool, { oldText: "alpha", newText: "beta" }],
    ["multi_edit", MultiEditTool, { replacements: [{ oldText: "alpha", newText: "beta" }] }],
    ["write_file", WriteFileTool, { content: "beta\n" }],
  ] as const)("%s read-before-edit guard", (_name, ToolClass, change) => {
    it("refuses an existing file this session has not read", async () => {
      const path = join(workDir, "guarded.txt");
      writeFileSync(path, "alpha\n");
      const result = await new ToolClass().execute({ path, ...change }, ctx());
      expect(result.isError).toBe(true);
      expect(result.output).toContain("read it with read_file in this session first");
      expect(readFileSync(path, "utf8")).toBe("alpha\n");
    });

    it("refuses a file read by another session", async () => {
      const path = join(workDir, "guarded.txt");
      writeFileSync(path, "alpha\n");
      await readFirst(path);
      const other = { ...ctx(), metadata: { sessionId: randomUUID() } };
      const result = await new ToolClass().execute({ path, ...change }, other);
      expect(result.isError).toBe(true);
      expect(readFileSync(path, "utf8")).toBe("alpha\n");
    });

    it("refuses an existing file when the invocation has no session", async () => {
      const path = join(workDir, "guarded.txt");
      writeFileSync(path, "alpha\n");
      const result = await new ToolClass().execute(
        { path, ...change },
        { cwd: workDir, extraAllowedDirectories: [], metadata: {} },
      );
      expect(result.isError).toBe(true);
      expect(result.output).toContain("requires a session");
    });

    it("refuses a file that changed after it was read", async () => {
      const path = join(workDir, "guarded.txt");
      writeFileSync(path, "alpha\n");
      await readFirst(path);
      writeFileSync(path, "alpha changed elsewhere\n");
      const result = await new ToolClass().execute({ path, ...change }, ctx());
      expect(result.isError).toBe(true);
      expect(result.output).toContain("changed after it was read");
      expect(result.output).toContain("Read it again with read_file before changing it.");
      expect(readFileSync(path, "utf8")).toBe("alpha changed elsewhere\n");
    });

    it("admits a file whose modification time changed but whose bytes did not", async () => {
      const path = join(workDir, "guarded.txt");
      writeFileSync(path, "alpha\n");
      await readFirst(path);
      utimesSync(path, new Date(0), new Date(0));
      const result = await new ToolClass().execute({ path, ...change }, ctx());
      expect(result.isError, result.output).toBe(false);
    });

    it("admits a second change after its own write without another read", async () => {
      const path = join(workDir, "guarded.txt");
      writeFileSync(path, "alpha\nother\n");
      await readFirst(path);
      const first = await new ToolClass().execute({ path, ...change }, ctx());
      expect(first.isError, first.output).toBe(false);
      const second = await new EditFileTool().execute({ path, oldText: "beta", newText: "gamma" }, ctx());
      expect(second.isError, second.output).toBe(false);
      expect(readFileSync(path, "utf8")).toContain("gamma");
    });
  });

  it("write_file creates a new file without a prior read and may then change it", async () => {
    const created = await new WriteFileTool().execute({ path: "fresh/new.txt", content: "one\n" }, ctx());
    expect(created.isError, created.output).toBe(false);
    const edited = await new EditFileTool().execute(
      { path: "fresh/new.txt", oldText: "one", newText: "two" },
      ctx(),
    );
    expect(edited.isError, edited.output).toBe(false);
    expect(readFileSync(join(workDir, "fresh", "new.txt"), "utf8")).toBe("two\n");
  });

  it("read_file returns a header and numbered lines for the window", async () => {
    const result = await new ReadFileTool().execute(
      { path: "src/a.ts", offset: 1, limit: 1 },
      ctx(),
    );

    expect(result.isError).toBe(false);
    expect(result.output).toBe(`${join(workDir, "src", "a.ts")} (lines 2-2 of 3)\n     2\tneedle one`);
    expect(result.metadata).toMatchObject({ lineCount: 1, totalLines: 3, truncated: true });
  });

  it("read_file explains an image refusal: view_image, and the image-input setting when that tool is absent", async () => {
    // PNG signature followed by an IHDR chunk header: binary, not text.
    writeFileSync(join(workDir, "pic.png"), Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0, 0, 0x0d, 0x49, 0x48, 0x44, 0x52, 0, 0, 0, 1]));
    const result = await new ReadFileTool().execute({ path: "pic.png" }, ctx());
    expect(result.isError).toBe(true);
    expect(result.output).toContain("read_file refused binary file");
    expect(result.output).toContain("read_file reads text only");
    expect(result.output).toContain("view_image");
    expect(result.output).toContain("does not accept image input");
    expect(result.output).toContain(imageInputRecoveryMessage((key, vars) => translate("en", key, vars)));
    writeFileSync(join(workDir, "blob.bin"), Buffer.from([0, 1, 2, 3, 0, 0, 0xff]));
    const other = await new ReadFileTool().execute({ path: "blob.bin" }, ctx());
    expect(other.output).not.toContain("view_image");
  });

  it("read_file reports an empty file and an offset past the end", async () => {
    writeFileSync(join(workDir, "empty.txt"), "");
    const empty = await new ReadFileTool().execute({ path: "empty.txt" }, ctx());
    expect(empty.output).toBe(`${join(workDir, "empty.txt")} (empty file)`);
    const past = await new ReadFileTool().execute({ path: "src/a.ts", offset: 10 }, ctx());
    expect(past.isError).toBe(false);
    expect(past.output).toContain("no lines at offset 10; the file has 3 lines");
  });

  it.runIf(process.platform === "win32")("read_file names an added folder's file with a capital drive letter and keeps ctx.cwd", async () => {
    // An added folder's root reaches ctx.cwd in its comparison spelling, with a lowercase drive letter.
    const context = { ...ctx(), cwd: workDir.charAt(0).toLowerCase() + workDir.slice(1) };
    const read = await new ReadFileTool().execute({ path: "src/a.ts" }, context);
    expect(read.isError, read.output).toBe(false);
    expect(read.output.split("\n")[0]).toMatch(/^[A-Z]:\\/u);
    expect(read.output.split("\n")[0]).toContain(`${workDir.charAt(0).toUpperCase()}${workDir.slice(1)}`);
    expect(context.cwd.charAt(0)).toBe(workDir.charAt(0).toLowerCase());
  });

  it("read_file returns a 1,500-line file in one call at a 200K window's cap, and the history sends it whole", async () => {
    const cap = capForWindow(200_000);
    expect(cap).toBe(MAX_TOOL_RESULT_TOKENS);
    sourceFile("big.ts", 1_500);
    const result = await new ReadFileTool().execute({ path: "big.ts" }, cappedCtx(cap));
    expect(result.isError, result.output).toBe(false);
    expect(result.metadata).toMatchObject({ lineCount: 1_500, totalLines: 1_500, truncated: false });
    expect(result.output).not.toContain("Stopped at the result size limit");
    // The smallest cap pages the same file, as every read did before the cap was raised.
    const paged = await new ReadFileTool().execute({ path: "big.ts" }, ctx());
    expect(Number(paged.metadata?.lineCount)).toBeLessThan(400);

    const history = new ConversationHistory();
    history.setToolResultCaps({ perResult: cap, perRound: cap });
    history.append({ role: "assistant", content: "", toolCalls: [{ id: "t-read", name: "read_file", input: { path: "big.ts" } }] });
    history.appendToolResult({ role: "tool_result", toolUseId: "t-read", toolName: "read_file", content: result.output });
    const row = history.getMessages()[1] as Extract<GenericMessage, { role: "tool_result" }>;
    expect(row.meta?.truncated).toBeUndefined();
    const wire = prepareMarkedToolResultsForWire([...history.getMessages()])[1] as Extract<GenericMessage, { role: "tool_result" }>;
    expect(wire.content).toBe(result.output);
  });

  it("read_file still stops at the cap and names the offset to continue from", async () => {
    sourceFile("huge.ts", 5_000);
    const result = await new ReadFileTool().execute({ path: "huge.ts", limit: 5_000 }, cappedCtx(MAX_TOOL_RESULT_TOKENS));
    expect(result.isError, result.output).toBe(false);
    const shown = Number(result.metadata?.lineCount);
    expect(shown).toBeGreaterThan(1_500);
    expect(shown).toBeLessThan(5_000);
    expect(budgetTokens(result.output)).toBeLessThanOrEqual(MAX_TOOL_RESULT_TOKENS);
    expect(result.output.split("\n").slice(-1)[0]).toBe(
      `[Stopped at the result size limit after line ${shown}; continue with offset=${shown}.]`,
    );
    const next = await new ReadFileTool().execute({ path: "huge.ts", offset: shown, limit: 5_000 }, cappedCtx(MAX_TOOL_RESULT_TOKENS));
    expect(next.output).toContain(`(lines ${shown + 1}-`);
  });

  it("read_file keeps a small-context model's result under that model's cap", async () => {
    sourceFile("big.ts", 1_500);
    for (const window of [32_000, 8_000]) {
      const cap = capForWindow(window);
      expect(cap).toBeLessThan(MAX_TOOL_RESULT_TOKENS);
      const result = await new ReadFileTool().execute({ path: "big.ts" }, cappedCtx(cap));
      expect(result.isError, result.output).toBe(false);
      expect(budgetTokens(result.output)).toBeLessThanOrEqual(cap);
      expect(trimAt(result.output, cap).truncated).toBeUndefined();
      expect(result.metadata).toMatchObject({ truncated: true, totalLines: 1_500 });
      expect(Number(result.metadata?.lineCount)).toBeLessThan(1_500);
    }
  });

  it("read_file leaves room under the cap for a hook note the host appends, so the read is not stubbed", async () => {
    sourceFile("huge.ts", 5_000);
    for (const cap of [MAX_TOOL_RESULT_TOKENS, capForWindow(32_000), MIN_TOOL_RESULT_TOKENS]) {
      const result = await new ReadFileTool().execute({ path: "huge.ts", limit: 5_000 }, cappedCtx(cap));
      expect(result.metadata).toMatchObject({ truncated: true });
      // The same shape invocation-execution appends after a tool returns.
      const withNote = `${result.output}\n\n[Hook Feedback]\n${"check the lint output before editing. ".repeat(4)}` +
        `\n\n[Pre-Hook Note]\n${"this file is generated; edit the source instead. ".repeat(3)}`;
      expect(trimAt(withNote, cap).truncated).toBeUndefined();
    }
  });

  it("read_file refuses a cap outside the floor and ceiling", async () => {
    const result = new ReadFileTool().execute({ path: "src/a.ts" }, cappedCtx(MAX_TOOL_RESULT_TOKENS + 1));
    await expect(result).rejects.toThrow(/tool result cap must be an integer/);
  });

  it("read_file returns the lines that fit and the offset to continue from", async () => {
    const lines = Array.from({ length: 400 }, (_, index) => `line ${index + 1} ${"content ".repeat(12)}`);
    expect(trimOversizedToolResult(lines.join("\n")).truncated).toBeDefined();
    writeFileSync(join(workDir, "long.txt"), `${lines.join("\n")}\n`);
    const result = await new ReadFileTool().execute({ path: "long.txt", offset: 10 }, ctx());

    expect(result.isError, result.output).toBe(false);
    expect(trimOversizedToolResult(result.output).truncated).toBeUndefined();
    const shown = Number(result.metadata?.lineCount);
    expect(shown).toBeGreaterThan(0);
    expect(shown).toBeLessThan(390);
    expect(result.output).toContain(`(lines 11-${10 + shown} of 400)`);
    expect(result.output).toContain("    11\tline 11");
    expect(result.output.split("\n").slice(-1)[0]).toBe(
      `[Stopped at the result size limit after line ${10 + shown}; continue with offset=${10 + shown}.]`,
    );
    expect(result.metadata).toMatchObject({ truncated: true, totalLines: 400 });

    const next = await new ReadFileTool().execute({ path: "long.txt", offset: 10 + shown }, ctx());
    expect(next.isError).toBe(false);
    expect(next.output).toContain(`\tline ${11 + shown}`);
  });

  it("read_file keeps every line in a window that fits the result budget", async () => {
    const lines = Array.from({ length: 400 }, (_, index) => `line ${index + 1}`);
    writeFileSync(join(workDir, "long.txt"), `${lines.join("\n")}\n`);
    const result = await new ReadFileTool().execute({ path: "long.txt", offset: 10 }, ctx());

    expect(result.isError, result.output).toBe(false);
    expect(trimOversizedToolResult(result.output).truncated).toBeUndefined();
    expect(result.metadata).toMatchObject({ lineCount: 390, totalLines: 400, truncated: false });
    expect(result.output).toContain("(lines 11-400 of 400)");
    expect(result.output).toContain("   400\tline 400");
    expect(result.output).not.toContain("Stopped at the result size limit");
  });

  it("read_file cuts a very long line, says how to read the rest, and admits edits", async () => {
    const wide = "word ".repeat(20_000);
    writeFileSync(join(workDir, "wide.txt"), `${wide}\nnext\n`);
    const read = await new ReadFileTool().execute({ path: "wide.txt" }, ctx());
    expect(read.isError, read.output).toBe(false);
    expect(trimOversizedToolResult(read.output).truncated).toBeUndefined();
    expect(read.output).toContain(`[line 1 cut: showing 2000 of ${wide.length} characters; read the rest with: ` +
      `sed -n '1p' '${join(workDir, "wide.txt")}' | cut -c2001-]`);
    expect(read.output).toContain("     2\tnext");
    expect(read.metadata).toMatchObject({ lineCount: 2, linesCut: 1, totalLines: 2 });
    const edit = await new EditFileTool().execute(
      { path: "wide.txt", oldText: "word", newText: "w", replaceAll: true },
      ctx(),
    );
    expect(edit.isError, edit.output).toBe(false);
    expect(readFileSync(join(workDir, "wide.txt"), "utf8")).toBe(`${"w ".repeat(20_000)}\nnext\n`);
  });

  it("read_file cuts a long first line further when the default cut still exceeds the limit", async () => {
    writeFileSync(join(workDir, "dense.txt"), `${"가".repeat(30_000)}\n`);
    const read = await new ReadFileTool().execute({ path: "dense.txt" }, ctx());
    expect(read.isError, read.output).toBe(false);
    expect(trimOversizedToolResult(read.output).truncated).toBeUndefined();
    expect(read.output).toContain("[line 1 cut: showing ");
    expect(read.output).toContain("of 30000 characters");
  });

  it("a partial read admits an edit anywhere in the unchanged file", async () => {
    writeFileSync(join(workDir, "partial.txt"), "first\nsecond\nthird\n");
    const read = await new ReadFileTool().execute({ path: "partial.txt", offset: 0, limit: 1 }, ctx());
    expect(read.isError).toBe(false);
    const edit = await new EditFileTool().execute(
      { path: "partial.txt", oldText: "third", newText: "3rd" },
      ctx(),
    );
    expect(edit.isError, edit.output).toBe(false);
  });

  it("list_files returns depth-limited directory entries", async () => {
    const result = await new ListFilesTool().execute(
      { path: ".", depth: 2, limit: 20 },
      ctx(),
    );

    expect(result.isError).toBe(false);
    const [header, ...lines] = result.output.split("\n");
    expect(header).toBe(workDir);
    expect(lines).toEqual(expect.arrayContaining([
      `README.md\t${statSync(join(workDir, "README.md")).size}`,
      "src/",
      `src/a.ts\t${statSync(join(workDir, "src", "a.ts")).size}`,
    ]));
    expect(result.output).not.toContain(join(workDir, "src"));
    expect(result.metadata).toMatchObject({ path: workDir, truncated: false });
  });

  it("list_files adds a modification time only when asked", async () => {
    const plain = await new ListFilesTool().execute({ path: ".", depth: 1, limit: 20 }, ctx());
    expect(plain.output.split("\n").slice(1).every((line) => line.split("\t").length <= 2)).toBe(true);
    const timed = await new ListFilesTool().execute({ path: ".", depth: 1, limit: 20, includeMtime: true }, ctx());
    const readme = timed.output.split("\n").find((line) => line.startsWith("README.md\t"));
    const mtime = new Date(Math.trunc(statSync(join(workDir, "README.md")).mtimeMs / 1000) * 1000).toISOString().replace(".000Z", "Z");
    expect(readme).toBe(`README.md\t${statSync(join(workDir, "README.md")).size}\t${mtime}`);
    // The walk stats files only, so a directory keeps both placeholders.
    expect(timed.output.split("\n")).toContain("src/\t-\t-");
  });

  // Windows file names cannot hold a tab or a double quote.
  it.skipIf(process.platform === "win32")("list_files and glob_files write a name holding a tab or a leading quote as a JSON string", async () => {
    writeFileSync(join(workDir, "evil\tname.ts"), "x", "utf8");
    writeFileSync(join(workDir, "\"quoted.ts"), "x", "utf8");
    const listed = await new ListFilesTool().execute({ path: ".", depth: 1, limit: 50 }, ctx());
    expect(listed.output.split("\n")).toEqual(expect.arrayContaining([`${JSON.stringify("evil\tname.ts")}\t1`, `${JSON.stringify("\"quoted.ts")}\t1`]));
    const globbed = await new GlobFilesTool().execute({ path: ".", pattern: "*.ts", limit: 50 }, ctx());
    expect(listingRows(globbed.output)).toEqual(expect.arrayContaining([JSON.stringify("evil\tname.ts"), JSON.stringify("\"quoted.ts")]));
  });

  it("glob_files matches paths without reading file contents", async () => {
    const result = await new GlobFilesTool().execute(
      { path: ".", pattern: "src/**/*.ts", limit: 20 },
      ctx(),
    );

    expect(result.isError).toBe(false);
    const [header] = result.output.split("\n");
    expect(header).toBe(`${workDir}\tsrc/**/*.ts`);
    expect(listingRows(result.output).sort()).toEqual(["src/a.ts", "src/nested/b.ts"]);
    expect(result.metadata).toMatchObject({ path: workDir, pattern: "src/**/*.ts", matchCount: 2 });
  });

  describe("glob_files brace groups", () => {
    const found = async (pattern: string, limit = 50) => {
      const result = await new GlobFilesTool().execute({ path: "braces", pattern, limit }, ctx());
      expect(result.isError, result.output).toBe(false);
      return { rows: listingRows(result.output), header: result.output.split("\n")[0], metadata: result.metadata };
    };
    beforeEach(() => {
      for (const file of ["src/a.ts", "src/b.tsx", "src/c.js", "src/deep/d.tsx", "test/a.ts", "test/a.test.ts", "docs/a.ts", "{id}.ts", "{a,b}.ts", "{a.ts"]) {
        mkdirSync(join(workDir, "braces", file, ".."), { recursive: true });
        writeFileSync(join(workDir, "braces", file), "x");
      }
    });
    afterEach(() => { vi.restoreAllMocks(); });

    it.each([
      ["one group", "src/**/*.{ts,tsx}", ["src/a.ts", "src/b.tsx", "src/deep/d.tsx"]],
      ["several groups", "{src,test}/*.{ts,js}", ["src/a.ts", "src/c.js", "test/a.test.ts", "test/a.ts"]],
      ["nested groups", "{src/*.{js,tsx},docs/*}", ["docs/a.ts", "src/b.tsx", "src/c.js"]],
      ["an empty alternative", "test/a{,.test}.ts", ["test/a.test.ts", "test/a.ts"]],
      ["alternatives across folders", "{src/deep,docs}/*", ["docs/a.ts", "src/deep/d.tsx"]],
      ["overlapping alternatives, each file once", "{src/a,src/*,**/a}.ts", ["docs/a.ts", "src/a.ts", "test/a.ts"]],
      ["a group without a comma as text", "{id}.ts", ["{id}.ts"]],
      ["an unclosed brace as text", "{a.{ts,js}", ["{a.ts"]],
      ["an unclosed brace before a comma as text", "{a,b.{ts,js}", []],
      ["an unopened brace as text", "src/a.ts}", []],
    ])("matches %s", async (_name, pattern, expected) => {
      const { rows, header, metadata } = await found(pattern);
      expect([...rows].sort()).toEqual([...expected].sort());
      expect(rows).toHaveLength(new Set(rows).size);
      expect(header).toBe(`${join(workDir, "braces")}\t${pattern}${expected.length === 0 ? "\tno matches" : ""}`);
      expect(metadata).toMatchObject({ pattern, matchCount: expected.length });
    });

    it("keeps the folder order and stops at the limit", async () => {
      const all = (await found("{test,src,docs}/*.{tsx,ts}")).rows;
      expect(all).toEqual(["docs/a.ts", "src/a.ts", "src/b.tsx", "test/a.test.ts", "test/a.ts"]);
      const page = await found("{test,src,docs}/*.{tsx,ts}", 2);
      expect(page.rows).toEqual(all.slice(0, 2));
      expect(page.header).toContain("\ttruncated");
    });

    it("takes an escaped brace or comma as text", () => {
      vi.spyOn(process, "platform", "get").mockReturnValue("linux");
      expect(globAlternatives(String.raw`\{a\,b\}.{ts,js}`)).toEqual(["{a,b}.ts", "{a,b}.js"]);
    });

    it("takes a backslash before a group as a folder separator on Windows", () => {
      vi.spyOn(process, "platform", "get").mockReturnValue("win32");
      expect(globAlternatives(String.raw`src\{a,b}\*.ts`)).toEqual([String.raw`src\a\*.ts`, String.raw`src\b\*.ts`]);
    });

    it.each([
      ["many groups", "{a,b}".repeat(40)],
      ["one long group", `{${Array.from({ length: 5_000 }, (_, index) => index).join(",")}}`],
      ["deep nesting", `${"{a,".repeat(5_000)}b${"}".repeat(5_000)}`],
      ["long alternatives", `{a,b}${"x".repeat(100_000)}`],
    ])("refuses %s instead of expanding them", async (_name, pattern) => {
      const result = await new GlobFilesTool().execute({ path: "braces", pattern, limit: 50 }, ctx());
      expect(result.isError).toBe(true);
      expect(result.output).toContain("brace");
      expect(result.output.length).toBeLessThan(500);
    });

    it("reads a long run of unclosed braces as text", async () => {
      expect(globAlternatives("{".repeat(100_000))).toEqual(["{".repeat(100_000)]);
      expect((await found("{a,".repeat(2_000))).rows).toEqual([]);
    });

    it("does not name a protected file or one outside the root", async () => {
      writeFileSync(join(workDir, "braces", ".env"), "SYNTHETIC=1");
      mkdirSync(join(workDir, "braces", ".ssh"));
      writeFileSync(join(workDir, "braces", ".ssh", "id_rsa"), "synthetic-only");
      expect((await found("{.env,.ssh/id_rsa,**/.{env,ssh/*},../README.md,docs/a.ts}")).rows).toEqual(["docs/a.ts"]);
    });
  });

  it("glob_files on a file root names the file relative to its folder", async () => {
    const result = await new GlobFilesTool().execute({ path: "README.md", pattern: "*.md", limit: 20 }, ctx());
    expect(result.output).toBe(`${workDir}\t*.md\nREADME.md`);
  });

  it("grep_files matches content lines with file and line", async () => {
    const result = await new GrepFilesTool().execute(
      { path: ".", pattern: "needle", include: "**/*.ts", limit: 20 },
      ctx(),
    );

    expect(result.isError, result.output).toBe(false);
    expect(result.output).toContain("2 lines in 2 files");
    expect(result.output).toContain(`${join(workDir, "src", "a.ts")}\n  2: needle one`);
    expect(result.output).toContain(`${join(workDir, "src", "nested", "b.ts")}\n  2: needle two`);
    expect(result.output).not.toContain("README.md");
  });

  it("executes approved ordinary secret writes and reads", async () => {
    const path = join(workDir, ".env");
    const written = await new WriteFileTool().execute({ path, content: "SYNTHETIC=value" }, ctx());
    expect(written.isError, written.output).toBe(false);
    expect(readFileSync(path, "utf8")).toBe("SYNTHETIC=value");
    const read = await new ReadFileTool().execute({ path }, ctx());
    expect(read.isError, read.output).toBe(false);
    expect(read.output).toContain("SYNTHETIC=value");
  });

  it("lists an explicitly admitted ordinary secret root", async () => {
    mkdirSync(join(workDir, ".ssh"));
    writeFileSync(join(workDir, ".ssh", "id_rsa"), "synthetic-only");
    const result = await new ListFilesTool().execute({ path: ".ssh", depth: 2, limit: 20 }, ctx());
    expect(result.isError, result.output).toBe(false);
    expect(result.output).toContain("id_rsa");
  });

  it("list/glob/grep skip sensitive descendants under an allowed root", async () => {
    mkdirSync(join(workDir, ".ssh"), { recursive: true });
    mkdirSync(join(workDir, ".ave", "secrets"), { recursive: true });
    writeFileSync(join(workDir, ".env"), "needle secret\n", "utf8");
    writeFileSync(join(workDir, ".ssh", "id_rsa"), "needle key\n", "utf8");
    writeFileSync(join(workDir, ".ave", "secrets", "token.txt"), "needle token\n", "utf8");

    const listed = await new ListFilesTool().execute({ path: ".", depth: 4, limit: 50 }, ctx());
    expect(listed.isError).toBe(false);
    const rows = listingRows(listed.output);
    for (const hidden of [".env", ".ssh/", ".ssh/id_rsa", ".ave/secrets/token.txt"]) expect(rows).not.toContain(hidden);

    const globbed = await new GlobFilesTool().execute({ path: ".", pattern: "**/.env", limit: 50 }, ctx());
    expect(globbed.isError).toBe(false);
    expect(listingRows(globbed.output)).toEqual([]);

    for (const outputMode of ["content", "files_with_matches", "count"] as const) {
      const grepped = await new GrepFilesTool().execute({ path: ".", pattern: "needle", limit: 50, outputMode }, ctx());
      expect(grepped.isError, grepped.output).toBe(false);
      expect(grepped.output).toContain("README.md");
      for (const hidden of ["secret", "id_rsa", ".env", "token"]) expect(grepped.output).not.toContain(hidden);
    }
  });

  it("list passes over secret names across a wide folder and keeps the limit", async () => {
    // Secret names sort first and last, so they span the judged chunks of a 601-entry folder.
    const wide = join(workDir, "wide");
    mkdirSync(wide);
    const kept = Array.from({ length: 300 }, (_, index) => `f${String(index).padStart(3, "0")}`);
    for (const name of kept) writeFileSync(join(wide, name), "x", "utf8");
    for (let index = 0; index < 300; index += 1) writeFileSync(join(wide, `.env.${String(index).padStart(3, "0")}`), "x", "utf8");
    writeFileSync(join(wide, "id_rsa"), "x", "utf8");

    const listed = await new ListFilesTool().execute({ path: "wide", depth: 1, limit: 1000 }, ctx());
    expect(listed.isError, listed.output).toBe(false);
    expect(listingRows(listed.output)).toEqual(kept);
    expect(listed.output.split("\n")[0]).toBe(join(workDir, "wide"));

    const limited = await new ListFilesTool().execute({ path: "wide", depth: 1, limit: 100 }, ctx());
    expect(limited.isError, limited.output).toBe(false);
    expect(listingRows(limited.output)).toEqual(kept.slice(0, 100));
    expect(limited.output.split("\n")[0]).toBe(`${join(workDir, "wide")}\ttruncated`);
  });

  it("list judges an entry again when it turns into a link to a secret folder while an earlier entry is read", async () => {
    const folder = join(workDir, "swap");
    const secret = join(workDir, ".ssh");
    mkdirSync(join(folder, "b"), { recursive: true });
    mkdirSync(secret);
    writeFileSync(join(folder, "a.txt"), "x", "utf8");
    writeFileSync(join(secret, "id_rsa"), "x", "utf8");
    const realStat = fsPromises.stat;
    let swapped = false;
    const statSpy = vi.spyOn(fsPromises, "stat").mockImplementation((async (path: Parameters<typeof realStat>[0], options?: Parameters<typeof realStat>[1]) => {
      if (!swapped && String(path).endsWith("a.txt")) {
        swapped = true;
        rmSync(join(folder, "b"), { recursive: true });
        symlinkSync(secret, join(folder, "b"), "junction");
      }
      return realStat(path, options);
    }) as typeof realStat);
    syncBuiltinESMExports();
    try {
      const listed = await new ListFilesTool().execute({ path: "swap", depth: 1, limit: 50 }, ctx());
      expect(listed.isError, listed.output).toBe(false);
      expect(swapped).toBe(true);
      expect(listingRows(listed.output)).toEqual(["a.txt"]);
    } finally {
      statSpy.mockRestore();
      syncBuiltinESMExports();
    }
  });

  it.each([".ave", "custom-profile"])("refuses subscription runtime file access in %s", async (profileName) => {
    const profile = join(workDir, profileName);
    const runtime = join(profile, "subscription-runtimes", "codex-v3-home");
    const target = join(runtime, "auth.json");
    const inert = '{"token":"inert-test-value"}\n';
    mkdirSync(runtime, { recursive: true });
    writeFileSync(target, inert, "utf8");
    vi.stubEnv("AVE_HOME", profile);
    try {
      const read = await new ReadFileTool().execute({ path: target }, ctx());
      expect(read.isError).toBe(true);
      expect(read.output).toContain("Sensitive path:");
      expect(read.output).not.toContain("inert-test-value");
      const write = await new WriteFileTool().execute({ path: target, content: "replaced" }, ctx());
      expect(write.isError).toBe(true);
      expect(write.output).toContain("Sensitive path:");
      expect(readFileSync(target, "utf8")).toBe(inert);
      const scanned = await new GrepFilesTool().execute({ path: ".", pattern: "inert-test-value", limit: 50 }, ctx());
      expect(scanned.isError, scanned.output).toBe(false);
      expect(scanned.output).toContain("No matches found.");
      expect(scanned.output).not.toContain("inert-test-value");
    } finally {
      vi.unstubAllEnvs();
    }
  });

  it.each([".ave", "custom-profile"])("refuses every file tool the host terminal output kept in %s, by its own path, through a link, and as a search root", async (profileName) => {
    const profile = join(workDir, profileName);
    const store = join(profile, "terminal-state");
    const target = join(store, "0123456789abcdef0123456789abcdef.scrollback");
    const kept = "export TOKEN=inert-terminal-sentinel\r\n";
    mkdirSync(store, { recursive: true });
    writeFileSync(target, kept, "utf8");
    vi.stubEnv("AVE_HOME", profile);
    try {
      // The tool's own execution, which is what runs once a mode, a saved rule, a remembered grant or an approval has let the call through:
      // none of those opens this file. The working directory holds it, so no directory fence is what refuses.
      const read = await new ReadFileTool().execute({ path: target }, ctx());
      expect(read.isError).toBe(true);
      expect(read.output).toContain("Sensitive path:");
      expect(read.output).not.toContain("inert-terminal-sentinel");
      for (const write of [
        await new WriteFileTool().execute({ path: target, content: "replaced" }, ctx()),
        await new EditFileTool().execute({ path: target, oldText: "TOKEN", newText: "X" }, ctx()),
      ]) {
        expect(write.isError).toBe(true);
        expect(write.output).toContain("Sensitive path:");
      }
      expect(readFileSync(target, "utf8")).toBe(kept);
      // A search that names the store, or the file, as where to look.
      for (const path of [store, target]) {
        const searched = await new GrepFilesTool().execute({ path, pattern: "inert-terminal-sentinel", limit: 50 }, ctx());
        expect(searched.output).not.toContain("inert-terminal-sentinel");
        expect(searched.isError, searched.output).toBe(true);
      }
      // A search of everything above it.
      const scanned = await new GrepFilesTool().execute({ path: ".", pattern: "inert-terminal-sentinel", limit: 50 }, ctx());
      expect(scanned.isError, scanned.output).toBe(false);
      expect(scanned.output).toContain("No matches found.");
      const listed = await new ListFilesTool().execute({ path: store, depth: 2, limit: 20 }, ctx());
      expect(listed.output).not.toContain(".scrollback");
      if (canCreateSymlinks()) {
        const alias = join(workDir, "notes.txt");
        symlinkSync(target, alias);
        const aliased = await new ReadFileTool().execute({ path: alias }, ctx());
        expect(aliased.isError).toBe(true);
        expect(aliased.output).not.toContain("inert-terminal-sentinel");
        const linkedStore = join(workDir, "linked-store");
        symlinkSync(store, linkedStore);
        const throughLink = await new GrepFilesTool().execute({ path: linkedStore, pattern: "inert-terminal-sentinel", limit: 50 }, ctx());
        expect(throughLink.output).not.toContain("inert-terminal-sentinel");
      }
    } finally {
      vi.unstubAllEnvs();
    }
  });

  it("write-capable file tools scope approval cache keys to canonical paths", () => {
    expect(new WriteFileTool().approvalCacheKey({ path: "src/a.ts" }, { cwd: workDir })).toBe(
      `path:${join(workDir, "src", "a.ts")}`,
    );
    expect(new EditFileTool().approvalCacheKey({ path: "~/notes.md" }, { cwd: workDir })).toBe(
      `path:${join(homedir(), "notes.md")}`,
    );
    expect(new MultiEditTool().approvalCacheKey({ path: "README.md" }, { cwd: workDir })).toBe(
      `path:${join(workDir, "README.md")}`,
    );
    const patch = [
      "*** Begin Patch",
      "*** Update File: src/a.ts",
      "*** Move to: src/z.ts",
      "@@",
      "-alpha",
      "+ALPHA",
      "*** Add File: README.md",
      "+new",
      "*** End Patch",
    ].join("\n");
    expect(JSON.parse(new ApplyPatchTool().approvalCacheKey({ patch }, { cwd: workDir }))).toEqual({
      operation: "apply_patch",
      paths: [join(workDir, "README.md"), join(workDir, "src", "a.ts"), join(workDir, "src", "z.ts")].sort(),
    });
    expect(() => new ApplyPatchTool().approvalCacheKey({ patch: "not a patch" }, { cwd: workDir }))
      .toThrow("invalid patch");
    expect(new DeleteFileTool().approvalCacheKey({ path: "README.md" }, { cwd: workDir })).toBe(
      `path:${join(workDir, "README.md")}`,
    );
    expect(new MoveFileTool().approvalCacheKey(
      { sourcePath: "README.md", destinationPath: "docs/README.md" },
      { cwd: workDir },
    )).toBe(`source:${join(workDir, "README.md")}:destination:${join(workDir, "docs", "README.md")}`);
  });

  it("single-file patches share a path scope while preserving the patch policy key", () => {
    const input = { patch: "*** Begin Patch\n*** Update File: src/a.ts\n@@\n-alpha\n+ALPHA\n*** End Patch" };
    const tool = new ApplyPatchTool();
    const scope = { kind: "path", path: join(workDir, "src", "a.ts") };
    expect(tool.approvalCacheKey(input, { cwd: workDir })).toBe(JSON.stringify({ operation: "apply_patch", paths: [scope.path] }));
    expect(tool.approvalMemoryScope(input, { cwd: workDir })).toEqual(scope);
    for (const editTool of [new WriteFileTool(), new EditFileTool(), new MultiEditTool()]) {
      expect(tool.approvalMemoryScope(input, { cwd: workDir })).toEqual(editTool.approvalMemoryScope({ path: "src/a.ts" }, { cwd: workDir }));
    }
  });

  it("multi-file patch scopes include every source and move destination exactly once", () => {
    const patch = "*** Begin Patch\n*** Update File: src/a.ts\n*** Move to: src/z.ts\n@@\n-alpha\n+ALPHA\n*** Add File: added.md\n+new\n*** End Patch";
    expect(new ApplyPatchTool().approvalMemoryScope({ patch }, { cwd: workDir })).toEqual({
      kind: "paths",
      paths: [join(workDir, "src", "a.ts"), join(workDir, "src", "z.ts"), join(workDir, "added.md")].sort(),
    });
    expect(() => new ApplyPatchTool().approvalMemoryScope({ patch: "invalid" }, { cwd: workDir })).toThrow("invalid patch");
    expect(() => new ApplyPatchTool().approvalMemoryScope({ patch: "*** Begin Patch\n*** End Patch" }, { cwd: workDir })).toThrow("the patch names no files");
  });

  it("write-capable approval cache keys require explicit cwd", () => {
    expect(() => new WriteFileTool().approvalCacheKey({ path: "src/a.ts" })).toThrow("explicit cwd");
  });

  it("glob_files filters before applying the result limit", async () => {
    for (let i = 0; i < 8; i += 1) {
      writeFileSync(join(workDir, `aaa-${i}.txt`), "noise\n", "utf8");
    }
    writeFileSync(join(workDir, "zzz-target.ts"), "late\n", "utf8");

    const result = await new GlobFilesTool().execute(
      { path: ".", pattern: "**/*target.ts", limit: 1 },
      ctx(),
    );

    expect(result.isError).toBe(false);
    expect(listingRows(result.output)).toEqual(["zzz-target.ts"]);
  });

  it("grep_files scans beyond early non-matching files before applying the match limit", async () => {
    for (let i = 0; i < 8; i += 1) {
      writeFileSync(join(workDir, `aaa-${i}.txt`), "noise\n", "utf8");
    }
    writeFileSync(join(workDir, "zzz-target.txt"), "needle late\n", "utf8");

    const result = await new GrepFilesTool().execute(
      { path: ".", pattern: "needle late", limit: 1 },
      ctx(),
    );

    expect(result.isError, result.output).toBe(false);
    expect(result.output).toContain("zzz-target.txt\n  1: needle late");
  });

  it("write_file creates parent directories and writes full content", async () => {
    const target = join("generated", "out.txt");
    const result = await new WriteFileTool().execute(
      { path: target, content: "created\n" },
      ctx(),
    );

    expect(result.isError).toBe(false);
    expect(readFileSync(join(workDir, target), "utf8")).toBe("created\n");
  });

  it.skipIf(process.platform === "win32").each([
    [
      "keeps listing a POSIX file-tree root that stops being sensitive during directory I/O",
      true,
      [{ relativePath: "notes.txt" }, { relativePath: "report.pem" }],
    ],
    ["hides rows when a POSIX file-tree root becomes sensitive during directory I/O", false, []],
  ] as const)("%s", async (_name, sensitiveAtSetup, files) => {
    const home = join(workDir, "listing-home");
    const otherHome = join(workDir, "other-home");
    const root = join(home, "config");
    mkdirSync(root, { recursive: true });
    writeFileSync(join(root, "notes.txt"), "ordinary report text");
    writeFileSync(join(root, "report.pem"), "-----BEGIN PRIVATE KEY-----\nfixture\n-----END PRIVATE KEY-----\n");
    const previousHome = process.env.AVE_HOME;
    const release = allowKeyMaterialInspectionUnder(() => [root]);
    const readdir = fsPromises.readdir;
    const directoryRead = vi.spyOn(fsPromises, "readdir").mockImplementationOnce((...args) => {
      process.env.AVE_HOME = sensitiveAtSetup ? otherHome : home;
      return readdir(...args);
    });
    syncBuiltinESMExports();
    try {
      process.env.AVE_HOME = sensitiveAtSetup ? home : otherHome;
      const listed = await collectFiles(root, { pattern: "**/*", limit: 10 });
      expect(directoryRead).toHaveBeenCalledTimes(1);
      expect(listed).toMatchObject({ ok: true, value: { files } });
    } finally {
      directoryRead.mockRestore();
      syncBuiltinESMExports();
      release();
      if (previousHome === undefined) delete process.env.AVE_HOME;
      else process.env.AVE_HOME = previousHome;
    }
  });

  it.skipIf(process.platform === "win32")("leaves a preexisting POSIX staging name untouched on an exclusive open failure", async () => {
    const target = join(workDir, "collision.txt");
    const id = "00000000-0000-0000-0000-000000000001";
    const staging = `${target}.ave-tmp-${process.pid}-${id}`;
    writeFileSync(staging, "existing entry");
    const uuid = vi.spyOn(crypto, "randomUUID").mockReturnValue(id);
    syncBuiltinESMExports();
    try {
      await expect(new WriteFileTool().execute({ path: target, content: "new" }, ctx())).rejects.toMatchObject({ code: "EEXIST" });
      expect(readFileSync(staging, "utf8")).toBe("existing entry");
      expect(existsSync(target)).toBe(false);
    } finally {
      uuid.mockRestore();
      syncBuiltinESMExports();
    }
  });

  it("write_file uses unique temp files under parallel writes to the same target", async () => {
    const tool = new WriteFileTool();
    const [a, b] = await Promise.all([
      tool.execute({ path: "generated/race.txt", content: "one\n" }, ctx()),
      tool.execute({ path: "generated/race.txt", content: "two\n" }, ctx()),
    ]);

    expect(a.isError).toBe(false);
    expect(b.isError).toBe(false);
    expect(["one\n", "two\n"]).toContain(readFileSync(join(workDir, "generated", "race.txt"), "utf8"));
  });

  it("write_file overwrite emits path and bytes without kind sentinel", async () => {
    writeFileSync(join(workDir, "snap.txt"), "first line\nsecond line\n", "utf8");
    await readFirst("snap.txt");
    const result = await new WriteFileTool().execute(
      { path: "snap.txt", content: "first line\nupdated line\n" },
      ctx(),
    );

    expect(result.isError).toBe(false);
    const parsed = parse(result.output);
    // The result carries metadata only; the diff a card shows lives in the sidecar, which needs a tool-use id.
    expect(parsed.path).toMatch(/snap\.txt$/);
    expect(typeof parsed.bytes).toBe("number");
    expect(parsed.isNewFile).toBeUndefined();
    expect(parsed.hasSidecar).toBeUndefined();
    expect(parsed.before).toBeUndefined();
    expect(parsed.after).toBeUndefined();
  });

  it("write_file new file emits path, bytes and the created marker", async () => {
    const result = await new WriteFileTool().execute(
      { path: "generated/fresh.txt", content: "hello\n" },
      ctx(),
    );

    expect(result.isError).toBe(false);
    const parsed = parse(result.output);
    expect(parsed.path).toMatch(/fresh\.txt$/);
    expect(parsed.bytes).toBe(Buffer.byteLength("hello\n", "utf8"));
    expect(parsed.isNewFile).toBe(true);
  });

  it("write_file large content keeps the content out of the result", async () => {
    const big = "x".repeat(10_000);
    const result = await new WriteFileTool().execute(
      { path: "generated/big.txt", content: big },
      ctx(),
    );

    expect(result.isError).toBe(false);
    const parsed = parse(result.output);
    expect(parsed.bytes).toBe(Buffer.byteLength(big, "utf8"));
    expect(parsed.after).toBeUndefined();
  });

  it("edit_file replaces a single exact match", async () => {
    await readFirst("README.md");
    const result = await new EditFileTool().execute(
      { path: "README.md", oldText: "needle docs", newText: "updated docs" },
      ctx(),
    );

    expect(result.isError).toBe(false);
    expect(readFileSync(join(workDir, "README.md"), "utf8")).toContain("updated docs");
  });

  it("edit_file fails on ambiguous matches unless replaceAll is explicit", async () => {
    writeFileSync(join(workDir, "dupe.txt"), "x\nx\n", "utf8");
    await readFirst("dupe.txt");

    const result = await new EditFileTool().execute(
      { path: "dupe.txt", oldText: "x", newText: "y" },
      ctx(),
    );

    expect(result.isError).toBe(true);
    expect(result.output).toContain("matched 2 times");
  });

  it("multi_edit applies multiple exact replacements atomically", async () => {
    await readFirst("README.md");
    const result = await new MultiEditTool().execute(
      {
        path: "README.md",
        replacements: [
          { oldText: "# Ave", newText: "# Ave Project" },
          { oldText: "needle docs", newText: "patched docs" },
        ],
      },
      ctx(),
    );

    expect(result.isError).toBe(false);
    expect(readFileSync(join(workDir, "README.md"), "utf8")).toBe("# Ave Project\npatched docs\n");
  });

  it("multi_edit fails before writing when a later replacement is missing", async () => {
    await readFirst("README.md");
    const result = await new MultiEditTool().execute(
      {
        path: "README.md",
        replacements: [
          { oldText: "# Ave", newText: "# Changed" },
          { oldText: "missing hunk", newText: "nope" },
        ],
      },
      ctx(),
    );

    expect(result.isError).toBe(true);
    expect(readFileSync(join(workDir, "README.md"), "utf8")).toBe("# Ave\nneedle docs\n");
  });

  it("move_file renames a file and creates parent directories", async () => {
    const result = await new MoveFileTool().execute(
      { sourcePath: "README.md", destinationPath: "docs/README.md" },
      ctx(),
    );

    expect(result.isError).toBe(false);
    expect(existsSync(join(workDir, "README.md"))).toBe(false);
    expect(readFileSync(join(workDir, "docs", "README.md"), "utf8")).toBe("# Ave\nneedle docs\n");
  });

  it("move_file overwrite=false does not clobber a concurrently-created destination", async () => {
    writeFileSync(join(workDir, "one.txt"), "one\n", "utf8");
    writeFileSync(join(workDir, "two.txt"), "two\n", "utf8");
    const tool = new MoveFileTool();

    const results = await Promise.all([
      tool.execute({ sourcePath: "one.txt", destinationPath: "race/out.txt" }, ctx()),
      tool.execute({ sourcePath: "two.txt", destinationPath: "race/out.txt" }, ctx()),
    ]);

    expect(results.filter((result) => !result.isError)).toHaveLength(1);
    expect(results.filter((result) => result.isError && result.output.includes("destination exists"))).toHaveLength(1);
    expect(["one\n", "two\n"]).toContain(readFileSync(join(workDir, "race", "out.txt"), "utf8"));
    const loser = results[0]?.isError ? "one" : "two";
    expect(readFileSync(join(workDir, `${loser}.txt`), "utf8")).toBe(`${loser}\n`);
  });

  describe("what a change left behind", () => {
    const edit = async (content: string, oldText: string, newText: string, name = "notes.txt") => {
      const path = join(workDir, name);
      writeFileSync(path, content);
      await new ReadFileTool().execute({ path }, ctx());
      const result = await new EditFileTool().execute({ path, oldText, newText }, ctx());
      expect(result.isError, result.output).toBe(false);
      return JSON.parse(result.output);
    };

    it("says what stands in a written file", async () => {
      const result = await new WriteFileTool().execute({ path: "slot.txt", content: "one\ntwo\n" }, ctx());
      expect(JSON.parse(result.output).readBack).toBe("same as content, 2 lines");
    });

    it("shows the changed lines of an edit", async () => {
      expect(await edit("a\nb\nc\n", "b", "B\nB2")).toMatchObject({
        now: ["2\tB", "3\tB2"], readBack: "as edited, all other lines unchanged, 4 in all",
      });
    });

    it.each([
      ["many lines", "x\n".repeat(9).trimEnd()],
      ["a long line", "x".repeat(500)],
      ["a secret", `ghp_${"a1B2".repeat(9)}`],
    ])("leaves out %s", async (_name, newText) => {
      const result = await edit("a\nb\nc\n", "b", newText);
      expect(result.now).toBeUndefined();
      expect(result.readBack).toContain("as edited");
    });

    it("names the last entries of the folder a file was moved out of", async () => {
      mkdirSync(join(workDir, "scans"));
      for (const name of ["1", "2", "3", "4", "readme.md"]) writeFileSync(join(workDir, "scans", name), name);
      const left = [];
      for (const name of ["1", "2", "3", "4"]) {
        const result = await new MoveFileTool().execute({ sourcePath: `scans/${name}`, destinationPath: `out-${name}` }, ctx());
        expect(result.isError, result.output).toBe(false);
        left.push(JSON.parse(result.output).leftInSourceFolder);
      }
      expect(left).toEqual([undefined, ["3", "4", "readme.md"], ["4", "readme.md"], ["readme.md"]]);
    });

    it("does not tell of an entry that a listing holds back", async () => {
      mkdirSync(join(workDir, "scans"));
      for (const name of ["1", "2", ".env"]) writeFileSync(join(workDir, "scans", name), name);
      const result = await new MoveFileTool().execute({ sourcePath: "scans/1", destinationPath: "out-1" }, ctx());
      expect(result.isError, result.output).toBe(false);
      expect(JSON.parse(result.output).leftInSourceFolder).toBeUndefined();
    });
  });

  describe.runIf(process.platform === "darwin" || process.platform === "linux")("exclusive move_file", () => {
    it.each([0o600, 0o755])("retains binary contents, inode, hard links, provenance and mode %i", async (mode) => {
      const sourcePath = join(workDir, "original");
      const sibling = join(workDir, "sibling");
      const destinationPath = join(workDir, "src", "moved");
      const content = Buffer.from([0, 0xff, 0x0a, 0x0d]);
      writeFileSync(sourcePath, content);
      chmodSync(sourcePath, mode);
      linkSync(sourcePath, sibling);
      const { dev, ino, birthtimeNs } = statSync(sourcePath, { bigint: true });
      const { result, owned } = await withOwnedWrites(() => new MoveFileTool().execute({ sourcePath, destinationPath }, ctx()));
      expect(result.isError, result.output).toBe(false);
      expect(existsSync(sourcePath)).toBe(false);
      expect(readFileSync(destinationPath)).toEqual(content);
      expect(statSync(destinationPath).mode & 0o777).toBe(mode);
      for (const path of [sibling, destinationPath]) {
        expect(statSync(path, { bigint: true })).toMatchObject({ dev, ino, birthtimeNs, nlink: 2n });
      }
      expect([...owned.values()]).toEqual([{ dev, ino, birthtimeNs }]);
    });

    it.runIf(process.platform === "darwin")("retains extended attributes and ACL entries", async () => {
      const sourcePath = join(workDir, "README.md");
      const destinationPath = join(workDir, "src", "moved");
      execFileSync("/usr/bin/xattr", ["-w", "com.example.ave", "synthetic", sourcePath]);
      execFileSync("/bin/chmod", ["+a", "everyone deny execute", sourcePath]);
      const result = await new MoveFileTool().execute({ sourcePath, destinationPath }, ctx());
      expect(result.isError, result.output).toBe(false);
      expect(execFileSync("/usr/bin/xattr", ["-p", "com.example.ave", destinationPath], { encoding: "utf8" }).trim()).toBe("synthetic");
      expect(execFileSync("/bin/ls", ["-led", destinationPath], { encoding: "utf8" })).toMatch(/everyone\s+deny\s+execute/);
    });

    it("refuses links as the source or the destination", async () => {
      const file = join(workDir, "README.md");
      const link = join(workDir, "pointer");
      const next = join(workDir, "new");
      symlinkSync(file, link);
      const tool = new MoveFileTool();
      expect((await tool.execute({ sourcePath: link, destinationPath: next }, ctx())).isError).toBe(true);
      expect((await tool.execute({ sourcePath: file, destinationPath: link }, ctx())).isError).toBe(true);
      expect(existsSync(next)).toBe(false);
      expect(readFileSync(link, "utf8")).toBe("# Ave\nneedle docs\n");
      expect(readFileSync(file, "utf8")).toBe("# Ave\nneedle docs\n");
    });

    it.each(["cross-volume", "unavailable", "cancelled"] as const)("leaves the original untouched when %s", async (reason) => {
      const sourcePath = join(workDir, "README.md");
      const destinationPath = join(workDir, "new");
      const before = statSync(sourcePath, { bigint: true });
      const files = heldFiles.heldFileOperations(resolve("resources"));
      const held = vi.spyOn(heldFiles, "heldFileOperations").mockImplementationOnce(() => {
        if (reason === "unavailable") throw new heldFiles.HeldFileHelperUnavailableError("missing");
        return reason === "cross-volume" ? { ...files, move: async () => "cross-volume" as const } : files;
      });
      try {
        const context = reason === "cancelled" ? { ...ctx(), abortSignal: AbortSignal.abort() } : ctx();
        const result = await new MoveFileTool().execute({ sourcePath, destinationPath }, context);
        expect(result.isError).toBe(true);
        expect(statSync(sourcePath, { bigint: true }).ino).toBe(before.ino);
        expect(existsSync(destinationPath)).toBe(false);
      } finally { held.mockRestore(); }
    });
  });

  it("delete_file removes a regular file", async () => {
    const result = await new DeleteFileTool().execute(
      { path: "README.md" },
      ctx(),
    );

    expect(result.isError).toBe(false);
    expect(existsSync(join(workDir, "README.md"))).toBe(false);
  });

  it("delete_file and move_file take no folder, so no root of a drive", async () => {
    mkdirSync(join(workDir, "folder"));
    expect(await new DeleteFileTool().execute({ path: "folder" }, ctx())).toMatchObject({ isError: true });
    expect(await new MoveFileTool().execute({ sourcePath: "folder", destinationPath: "moved" }, ctx())).toMatchObject({ isError: true });
    expect(existsSync(join(workDir, "folder"))).toBe(true);
    expect(existsSync(join(workDir, "moved"))).toBe(false);
  });

  it("rejects a WRITE outside the sandbox boundary", async () => {
    const outside = mkdtempSync(join(tmpdir(), "ave-file-tools-outside-"));
    try {
      const result = await new WriteFileTool().execute(
        { path: join(outside, "x.txt"), content: "nope" },
        ctx(),
      );

      expect(result.isError).toBe(true);
      expect(result.output).toContain("Sandbox:");
      expect(existsSync(join(outside, "x.txt"))).toBe(false);
    } finally {
      await cleanupTmpDir(outside);
    }
  });

  // Directory boundaries confine mutations; outside reads remain subject to the sensitive-path deny-list.
  it("reads a path outside the sandbox boundary", async () => {
    const outside = mkdtempSync(join(tmpdir(), "ave-file-tools-outside-read-"));
    try {
      writeFileSync(join(outside, "x.txt"), "outside content\n", "utf8");
      const result = await new ReadFileTool().execute(
        { path: join(outside, "x.txt") },
        ctx(),
      );

      expect(result.isError).toBe(false);
      expect(result.output).toContain("outside content");
    } finally {
      await cleanupTmpDir(outside);
    }
  });

  it("rejects that same read once the user re-fences reads", async () => {
    const outside = mkdtempSync(join(tmpdir(), "ave-file-tools-outside-fenced-"));
    try {
      writeFileSync(join(outside, "x.txt"), "outside content\n", "utf8");
      const result = await new ReadFileTool().execute(
        { path: join(outside, "x.txt") },
        { ...ctx(), blockReadsOutsideWorkingDirectories: true },
      );

      expect(result.isError).toBe(true);
      expect(result.output).toContain("Sandbox:");
    } finally {
      await cleanupTmpDir(outside);
    }
  });

  // Wider directory reads must not relax the sensitive-path deny-list.
  it("still refuses a read of a host credential store", async () => {
    const result = await new ReadFileTool().execute(
      { path: join(homedir(), ".ave", "secrets", "key") },
      ctx(),
    );

    expect(result.isError).toBe(true);
    expect(result.output).toContain("Sensitive path:");
  });

  it("honors executor-threaded additionalDirectories for extra workspace roots", async () => {
    const outside = mkdtempSync(join(tmpdir(), "ave-file-tools-extra-"));
    try {
      const target = join(outside, "allowed.txt");
      writeFileSync(target, "outside but authorized\n", "utf8");

      const result = await new ReadFileTool().execute(
        { path: target },
        { cwd: workDir, extraAllowedDirectories: [outside], metadata: {} },
      );

      expect(result.isError).toBe(false);
      expect(readLines(result.output)).toEqual(["outside but authorized"]);
    } finally {
      await cleanupTmpDir(outside);
    }
  });

  it("round-trips a slash-authorized extra dir into read_file sandbox scope", async () => {
    const outside = mkdtempSync(join(tmpdir(), "ave-file-tools-slash-extra-"));
    const settingsPath = join(workDir, "permissions.json");
    try {
      const target = join(outside, "allowed-by-slash.txt");
      writeFileSync(target, "slash authorized\n", "utf8");
      const parsed = parsePermissionDirCommand(`allow ${outside}`);
      if ("ok" in parsed) throw new Error(parsed.error);
      const dirResult = await dispatchPermissionDirCommand(
        parsed,
        settingsPath,
      );
      if (!dirResult.ok) throw new Error(dirResult.error);
      expect(dirResult.verb).toBe("allow");

      const extraAllowedDirectories = dirResult.verb === "allow" ? dirResult.persisted : [];
      const result = await new ReadFileTool().execute(
        { path: target },
        { cwd: workDir, extraAllowedDirectories, metadata: {} },
      );

      expect(result.isError).toBe(false);
      expect(readLines(result.output)).toEqual(["slash authorized"]);
    } finally {
      await cleanupTmpDir(outside);
    }
  });

  it("registers native file tools in the canonical registry", () => {
    const registry = new ToolRegistry();
    for (const tool of createFileTools()) registry.register(tool);

    const expectedPathFields = new Map<string, readonly string[]>([
      ["read_file", ["path"]],
      ["list_files", ["path"]],
      ["glob_files", ["path"]],
      ["grep_files", ["path"]],
      ["write_file", ["path"]],
      ["edit_file", ["path"]],
      ["multi_edit", ["path"]],
      ["apply_patch", ["patch#patch-envelope"]],
      ["copy_path", ["sourcePath", "destinationPath"]],
      ["extract_archive", ["archivePath", "destinationPath"]],
      ["move_file", ["sourcePath", "destinationPath"]],
      ["delete_file", ["path"]],
    ]);
    for (const [name, pathFields] of expectedPathFields) {
      const found = registry.findByName(name);
      expect(found).toBeDefined();
      expect(found?.source).toBe("builtin");
      expect(found?.pathFields).toEqual(pathFields);
    }
    expect(registry.findByName("read_file")?.category).toBe("read");
    expect(registry.findByName("write_file")?.category).toBe("write");
    expect(registry.findByName("multi_edit")?.category).toBe("write");
    expect(registry.findByName("apply_patch")?.category).toBe("write");
    expect(registry.findByName("copy_path")?.category).toBe("write");
    expect(registry.findByName("extract_archive")?.category).toBe("write");
  });
});

describe("apply_patch tool", () => {
  function patchOf(...body: string[]): { patch: string } {
    return { patch: ["*** Begin Patch", ...body, "*** End Patch"].join("\n") };
  }

  it("adds, updates, moves and deletes files in one call", async () => {
    await readFirst("src/a.ts");
    await readFirst("src/nested/b.ts");
    await readFirst("README.md");
    const result = await new ApplyPatchTool().execute(patchOf(
      "*** Add File: docs/new.md",
      "+# New",
      "+body",
      "*** Update File: src/a.ts",
      "@@ alpha",
      "-needle one",
      "+needle ONE",
      "*** Update File: src/nested/b.ts",
      "*** Move to: src/moved/b.ts",
      "@@",
      " beta",
      "-needle two",
      "+needle TWO",
      "*** Delete File: README.md",
    ), ctx());

    expect(result.isError, result.output).toBe(false);
    expect(result.output).toContain(`A ${join(workDir, "docs", "new.md")}`);
    expect(result.output).toContain(`D ${join(workDir, "README.md")}`);
    expect(readFileSync(join(workDir, "docs", "new.md"), "utf8")).toBe("# New\nbody\n");
    expect(readFileSync(join(workDir, "src", "a.ts"), "utf8")).toBe("alpha\nneedle ONE\nomega\n");
    expect(existsSync(join(workDir, "src", "nested", "b.ts"))).toBe(false);
    expect(readFileSync(join(workDir, "src", "moved", "b.ts"), "utf8")).toBe("beta\nneedle TWO\n");
    expect(existsSync(join(workDir, "README.md"))).toBe(false);
  });

  it("writes nothing when a later section fails", async () => {
    await readFirst("src/a.ts");
    const result = await new ApplyPatchTool().execute(patchOf(
      "*** Add File: docs/new.md",
      "+# New",
      "*** Update File: src/a.ts",
      "-not in the file",
      "+replacement",
    ), ctx());

    expect(result.isError).toBe(true);
    expect(result.output).toContain("expected lines not found");
    expect(existsSync(join(workDir, "docs", "new.md"))).toBe(false);
    expect(readFileSync(join(workDir, "src", "a.ts"), "utf8")).toBe("alpha\nneedle one\nomega\n");
  });

  it("refuses to update a file this session has not read", async () => {
    const result = await new ApplyPatchTool().execute(patchOf(
      "*** Update File: src/a.ts",
      "-alpha",
      "+ALPHA",
    ), ctx());
    expect(result.isError).toBe(true);
    expect(result.output).toContain("read it with read_file in this session first");
  });

  it("allows a following edit of a file it updated", async () => {
    await readFirst("src/a.ts");
    const patched = await new ApplyPatchTool().execute(patchOf(
      "*** Update File: src/a.ts",
      "-alpha",
      "+ALPHA",
    ), ctx());
    expect(patched.isError, patched.output).toBe(false);
    const edited = await new EditFileTool().execute({ path: "src/a.ts", oldText: "omega", newText: "OMEGA" }, ctx());
    expect(edited.isError, edited.output).toBe(false);
    expect(readFileSync(join(workDir, "src", "a.ts"), "utf8")).toBe("ALPHA\nneedle one\nOMEGA\n");
  });

  it("refuses to add a file that already exists", async () => {
    const result = await new ApplyPatchTool().execute(patchOf("*** Add File: README.md", "+x"), ctx());
    expect(result.isError).toBe(true);
    expect(result.output).toContain("already exists");
    expect(readFileSync(join(workDir, "README.md"), "utf8")).toBe("# Ave\nneedle docs\n");
  });

  it("refuses a path named by two sections", async () => {
    await readFirst("src/a.ts");
    const result = await new ApplyPatchTool().execute(patchOf(
      "*** Update File: src/a.ts",
      "-alpha",
      "+ALPHA",
      "*** Delete File: src/a.ts",
    ), ctx());
    expect(result.isError).toBe(true);
    expect(result.output).toContain("more than one section");
  });

  it("refuses a write outside the sandbox boundary before touching any file", async () => {
    const outside = mkdtempSync(join(tmpdir(), "ave-apply-patch-outside-"));
    try {
      const result = await new ApplyPatchTool().execute(patchOf(
        "*** Add File: docs/new.md",
        "+inside",
        `*** Add File: ${join(outside, "x.txt")}`,
        "+outside",
      ), ctx());
      expect(result.isError).toBe(true);
      expect(result.output).toContain("Sandbox:");
      expect(existsSync(join(workDir, "docs", "new.md"))).toBe(false);
      expect(existsSync(join(outside, "x.txt"))).toBe(false);
    } finally {
      await cleanupTmpDir(outside);
    }
  });

  it("refuses to delete a file this session has not read", async () => {
    const result = await new ApplyPatchTool().execute(patchOf("*** Delete File: README.md"), ctx());
    expect(result.isError).toBe(true);
    expect(result.output).toContain("read it with read_file in this session first");
    expect(existsSync(join(workDir, "README.md"))).toBe(true);
  });

  it.skipIf(!canCreateSymlinks())("refuses two sections that reach one file through a symlink", async () => {
    await readFirst("src/a.ts");
    symlinkSync(join(workDir, "src", "a.ts"), join(workDir, "alias.ts"));
    const result = await new ApplyPatchTool().execute(patchOf(
      "*** Update File: src/a.ts",
      "-alpha",
      "+ALPHA",
      "*** Update File: alias.ts",
      "-omega",
      "+OMEGA",
    ), ctx());
    expect(result.isError).toBe(true);
    expect(result.output).toContain("more than one section");
    expect(readFileSync(join(workDir, "src", "a.ts"), "utf8")).toBe("alpha\nneedle one\nomega\n");
  });

  it("reports a malformed patch", async () => {
    await expect(new ApplyPatchTool().execute({ patch: "*** Update File: src/a.ts\n-alpha" }, ctx()))
      .rejects.toThrow("invalid patch");
    expect(ApplyPatchInputSchema.safeParse({ patch: "*** Update File: src/a.ts\n-alpha" }).success).toBe(false);
  });
});

describe("WriteFileTool pre-image guard (MAJOR 1)", () => {
  let testHome: string;

  // Import after AVE_HOME is set so the cache resolves the isolated home.
  async function readDiffSidecar(session: string, toolUseId: string) {
    return (await import("../write-diff-cache.js")).readDiffSidecar(session, toolUseId);
  }

  // Record binary or windowed pre-images that read_file cannot show in full.
  async function markRead(path: string, session: string): Promise<void> {
    const bytes = readFileSync(path);
    recordFileRead(session, await fileReadKey(path), {
      mtimeMs: statSync(path).mtimeMs,
      size: bytes.length,
      sha256: sha256Hex(bytes),
    });
  }

  beforeEach(() => {
    testHome = mkdtempSync(join(tmpdir(), "ave-write-guard-"));
    process.env.AVE_HOME = testHome;
  });

  afterEach(async () => {
    delete process.env.AVE_HOME;
    await cleanupTmpDir(testHome);
  });

  it("skips pre-image read and sets skipSidecar for a file exceeding MAX_TEXT_FILE_BYTES", async () => {
    // Use a real oversized file; ESM filesystem exports cannot be reconfigured with spyOn.
    const bigPath = join(workDir, "big.txt");
    const chunk = "x".repeat(1024);
    const buf = Buffer.alloc(2_100_000);
    buf.fill(chunk);
    writeFileSync(bigPath, buf);
    await markRead(bigPath, "s1");

    const result = await new WriteFileTool().execute(
      { path: bigPath, content: "new content" },
      { cwd: workDir, extraAllowedDirectories: [], metadata: { sessionId: "s1", toolUseId: "tu1" } },
    );

    expect(result.isError).toBe(false);
    const body = parse(result.output);
    expect(body.hasSidecar).toBeUndefined();
    expect(readFileSync(bigPath, "utf8")).toBe("new content");
  });

  it("skips pre-image read and sets skipSidecar for a binary pre-existing file", async () => {
    const binPath = join(workDir, "image.bin");
    writeFileSync(binPath, Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x00, 0x00, 0x00, 0x00]));
    await markRead(binPath, "s2");

    // Exceed the preview limit to prove binary pre-images suppress otherwise eligible sidecars.
    const largeAfter = "x".repeat(4097);
    const result = await new WriteFileTool().execute(
      { path: binPath, content: largeAfter },
      { cwd: workDir, extraAllowedDirectories: [], metadata: { sessionId: "s2", toolUseId: "tu2" } },
    );

    expect(result.isError).toBe(false);
    const body = parse(result.output);
    // A binary pre-image has no honest line diff, so no sidecar is stored for the card.
    expect(body.hasSidecar).toBeUndefined();
    expect(await readDiffSidecar("s2", "tu2")).toBeNull();
    expect(readFileSync(binPath, "utf8")).toBe(largeAfter);
  });

  it("writes sidecar normally for a small text pre-existing file", async () => {
    const txtPath = join(workDir, "small.txt");
    writeFileSync(txtPath, "before content", "utf8");
    await markRead(txtPath, "s3");

    const result = await new WriteFileTool().execute(
      { path: txtPath, content: "after content" },
      { cwd: workDir, extraAllowedDirectories: [], metadata: { sessionId: "s3", toolUseId: "tu3" } },
    );

    expect(result.isError).toBe(false);
    expect(readFileSync(txtPath, "utf8")).toBe("after content");
    // A small overwrite is stored too; before the fix only writes above 4 KB had anything to render.
    expect(parse(result.output).hasSidecar).toBe(true);
    expect(await readDiffSidecar("s3", "tu3")).toMatchObject({
      isNewFile: false,
      view: { added: 1, removed: 1, hunks: [{ rows: [{ kind: "removed", text: "before content" }, { kind: "added", text: "after content" }] }] },
    });
  });

  it("stores a created file as additions", async () => {
    const result = await new WriteFileTool().execute(
      { path: join(workDir, "created.txt"), content: "one\ntwo\n" },
      { cwd: workDir, extraAllowedDirectories: [], metadata: { sessionId: "s4", toolUseId: "tu4" } },
    );
    expect(parse(result.output)).toMatchObject({ isNewFile: true, hasSidecar: true });
    expect(await readDiffSidecar("s4", "tu4")).toMatchObject({ isNewFile: true, view: { added: 2, removed: 0 } });
  });

  it("stores the whole-file diff of edit_file with the real line numbers", async () => {
    const path = join(workDir, "lines.txt");
    writeFileSync(path, Array.from({ length: 30 }, (_, index) => `line ${index + 1}\n`).join(""), "utf8");
    await markRead(path, "s5");
    const result = await new EditFileTool().execute(
      { path, oldText: "line 20", newText: "line twenty", replaceAll: false },
      { cwd: workDir, extraAllowedDirectories: [], metadata: { sessionId: "s5", toolUseId: "tu5" } },
    );
    expect(parse(result.output)).toMatchObject({ replacements: 1, hasSidecar: true });
    expect(await readDiffSidecar("s5", "tu5")).toMatchObject({
      isNewFile: false,
      view: { added: 1, removed: 1, hunks: [{ oldStart: 17, newStart: 17, oldCount: 7, newCount: 7 }] },
    });
  });

  it("stores one diff for all replacements of multi_edit", async () => {
    const path = join(workDir, "multi.txt");
    writeFileSync(path, Array.from({ length: 30 }, (_, index) => `line ${index + 1}\n`).join(""), "utf8");
    await markRead(path, "s6");
    const result = await new MultiEditTool().execute(
      { path, replacements: [{ oldText: "line 2\n", newText: "two\n", replaceAll: false }, { oldText: "line 25\n", newText: "", replaceAll: false }] },
      { cwd: workDir, extraAllowedDirectories: [], metadata: { sessionId: "s6", toolUseId: "tu6" } },
    );
    expect(parse(result.output)).toMatchObject({ replacements: 2, hasSidecar: true });
    const record = await readDiffSidecar("s6", "tu6");
    expect(record?.view).toMatchObject({ added: 1, removed: 2 });
    expect(record?.view.hunks.map(hunk => hunk.oldStart)).toEqual([1, 22]);
  });
});
