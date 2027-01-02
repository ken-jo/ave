import { createHash } from "node:crypto";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { configureHostResources } from "../../main/host-resources.js";
import { namesWorkbookEdit, readHostScriptLine } from "../host-script-line.js";
import { powerShellHostScriptReadPaths } from "../shell-tools.js";

const runtime = process.execPath;
const PREFIX = "$env:ELECTRON_RUN_AS_NODE='1'; ";
let root: string;
let script: string;
let workbookScript: string;
let book: string;
let edits: string;

beforeEach(() => {
  root = realpathSync(mkdtempSync(join(tmpdir(), "ave-script-line-")));
  const scripts = join(root, "resources", "skill-scripts");
  mkdirSync(scripts, { recursive: true });
  script = join(scripts, "command.cjs");
  workbookScript = join(scripts, "edit-xlsx.cjs");
  book = join(root, "project", "my book.xlsx");
  edits = join(root, "project", "edits.json");
  const source = "console.log('ready');\n";
  const digest = createHash("sha256").update(source).digest("hex");
  for (const path of [script, workbookScript]) writeFileSync(path, source);
  writeFileSync(join(scripts, "manifest.json"), JSON.stringify({ version: 1, scripts: { "command.cjs": digest, "edit-xlsx.cjs": digest } }));
  configureHostResources({ resourcePath: join(root, "resources"), isPackaged: true });
});
afterEach(() => { rmSync(root, { recursive: true, force: true }); });

const quoted = (...words: string[]) => words.map(word => `'${word}'`).join(" ");

describe.runIf(process.platform === "win32")("a line that calls a bundled script", () => {
  it("is read as the one call with its literal words and their places", () => {
    const line = `${PREFIX}& ${quoted(runtime, workbookScript, book, edits)}`;
    const [call, ...others] = readHostScriptLine(line).commands;
    expect(others).toEqual([]);
    expect(call?.name).toBe(runtime);
    expect(call?.text).toBe(line.slice(PREFIX.length));
    expect(call?.arguments.map(argument => argument.kind === "literal" ? argument.value : argument.kind)).toEqual([runtime, workbookScript, book, edits]);
    for (const { text, start, end } of call?.arguments ?? []) expect(line.slice(start, end)).toBe(text);
    expect(powerShellHostScriptReadPaths(readHostScriptLine(line), line)).toContain(workbookScript);
  });

  it("keeps a word PowerShell would compute out of the literal ones", () => {
    const line = `${PREFIX}& ${quoted(runtime, workbookScript)} $book ${quoted(edits)}`;
    expect(readHostScriptLine(line).commands[0]?.arguments[2]?.kind ?? "none").not.toBe("literal");
    expect(powerShellHostScriptReadPaths(readHostScriptLine(line), line)).toEqual([]);
  });

  it.each([
    ["no runtime mode", (call: string) => `& ${call}`],
    ["another mode", (call: string) => `$env:ELECTRON_RUN_AS_NODE='0'; & ${call}`],
    ["a further variable", (call: string) => `$env:NODE_OPTIONS='--inspect'; ${PREFIX}& ${call}`],
    ["a second command", (call: string) => `${PREFIX}& ${call}; Get-Location`],
    ["a pipeline", (call: string) => `${PREFIX}& ${call} | Out-String`],
    ["a redirection to a file", (call: string) => `${PREFIX}& ${call} > out.txt`],
    ["a comment", (call: string) => `${PREFIX}& ${call} # note`],
    ["a block", (call: string) => `${PREFIX}& { & ${call} }`],
  ])("gives no right of a bundled script to a line with %s", (_label, line) => {
    const source = line(quoted(runtime, script));
    expect(powerShellHostScriptReadPaths(readHostScriptLine(source), source)).toEqual([]);
  });

  it("recognizes the workbook script in any form of the line", () => {
    const call = quoted(runtime, workbookScript, book, edits);
    for (const line of [`${PREFIX}& ${call}`, `& { & ${call} }`, `& ${call.toUpperCase()}`, `& ${call.replaceAll("\\", "/")}`, `& "${runtime}" "${workbookScript}"`]) {
      expect(namesWorkbookEdit(line), line).toBe(true);
    }
    expect(namesWorkbookEdit(`${PREFIX}& ${quoted(runtime, script)}`)).toBe(false);
    expect(namesWorkbookEdit(`Get-Content ${quoted(workbookScript)}`)).toBe(false);
  });
});
