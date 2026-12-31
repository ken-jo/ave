import { assert, describe, expect, it } from "vitest";
import { compactBashHelp } from "../../../tools/bash-help.js";
import { BashTool, PowerShellTool } from "../../../tools/shell-tools.js";
import type { ToolSchema } from "../../llm/types.js";
import { resolveShellTool, shellToolSchema } from "../shell-tool.js";

function definition(tool: BashTool | PowerShellTool): ToolSchema {
  return { name: tool.name, description: tool.description, inputSchema: tool.toJsonSchema() as ToolSchema["inputSchema"] };
}

const bash = definition(new BashTool());
const powershell = definition(new PowerShellTool());
const both = new Map([[bash.name, bash], [powershell.name, powershell]]);
const command = "  \"한 줄\"\r\n\t'line two'  \n";

describe("the shell presented for one tool offer", () => {
  it("requires a choice only when both interpreters are offered", () => {
    const schema = shellToolSchema(both);
    assert.isDefined(schema);
    expect(schema.name).toBe("shell");
    expect(schema.inputSchema.required).toEqual(["command", "interpreter"]);
    expect(schema.inputSchema.properties.interpreter).toMatchObject({ enum: ["bash", "powershell"] });
    expect(schema.description).toContain("PowerShell always runs in the foreground");
    expect(schema.inputSchema.properties.run_in_background).toMatchObject({ description: expect.stringContaining("Bash:") });
    for (const interpreter of [undefined, null, "sh", "pwsh", "auto", "Bash", "bash ", ["bash"]]) {
      expect(() => resolveShellTool({ command, interpreter }, both)).toThrow();
    }
    expect(() => resolveShellTool({ command }, both)).toThrow();
  });

  it.each([bash, powershell])("preserves the single $name contract without a selector", tool => {
    const available = new Map([[tool.name, tool]]);
    const original = structuredClone(tool.inputSchema);
    const schema = shellToolSchema(available);
    assert.isDefined(schema);
    expect(schema.name).toBe("shell");
    expect(schema.inputSchema).toEqual(original);
    expect(schema.description).toContain(tool.name);
    expect(resolveShellTool({ command }, available)).toEqual({ name: tool.name, input: { command } });
    for (const interpreter of ["bash", "powershell", undefined]) {
      expect(() => resolveShellTool({ command, interpreter }, available)).toThrow();
    }
    expect(tool.inputSchema).toEqual(original);
  });

  it("never selects a replacement for an empty or inconsistent offer", () => {
    for (const available of [new Map<string, ToolSchema>(), new Map([["powershell", bash], ["bash", bash]])]) {
      expect(shellToolSchema(available)).toBeUndefined();
      expect(() => resolveShellTool({ command }, available)).toThrow();
    }
  });

  it("retains the exact selected request, including missing timeout and multiline quoting", () => {
    for (const interpreter of both.keys()) {
      const input = { command, cwd: " a b ", executionMode: "host", justification: "  why  ", run_in_background: false };
      const supplied = Object.freeze({ interpreter, ...input });
      expect(resolveShellTool(supplied, both)).toEqual({ name: interpreter, input });
      expect(resolveShellTool({ command, interpreter, timeoutSeconds: 33 }, both)).toEqual({
        name: interpreter, input: { command, timeoutSeconds: 33 },
      });
    }
  });

  it("checks the original shell constraints and never downgrades a background request", () => {
    const background = { command, run_in_background: true };
    expect(resolveShellTool({ ...background, interpreter: "bash" }, both)).toEqual({ name: "bash", input: background });
    expect(() => resolveShellTool({ ...background, interpreter: "powershell" }, both)).toThrow(/foreground/);
    expect(() => resolveShellTool(background, new Map([["powershell", powershell]]))).toThrow(/foreground/);
    for (const interpreter of both.keys()) {
      for (const invalid of [
        { command: "" }, { command: null }, { executionMode: "host", justification: "  " },
        { executionMode: "host", justification: "why", run_in_background: true },
        { executionMode: "auto" }, { timeoutSeconds: 0 }, { timeoutSeconds: 1.5 }, { timeoutSeconds: null },
        { cwd: true }, { run_in_background: "true" }, { extra: false }, { ["__proto__"]: {} },
      ]) {
        expect(() => resolveShellTool({ command, interpreter, ...invalid }, both)).toThrow();
      }
    }
  });

  it("retains live route guidance and paging while using the current file tools", () => {
    let suffix = "";
    const compact = compactBashHelp(bash);
    assert.isDefined(compact);
    const dynamic = { ...bash, get description() { return compact.description + suffix; } };
    for (const candidate of [bash, powershell, dynamic]) {
      const single = shellToolSchema(new Map([[candidate.name, candidate]]));
      assert.isDefined(single);
      expect(JSON.stringify(single)).not.toMatch(/\b(?:grep_files|glob_files|list_files|read_file|write_file|edit_file|apply_patch|copy_path|read_tool_result_chunk)\b/);
      expect(single.description).toContain("read (file, document, entries, glob, grep or result)");
      expect(single.description).toContain("write, edit, move, delete, copy or open");
    }
    const combined = shellToolSchema(new Map([["bash", dynamic], ["powershell", powershell]]));
    assert.isDefined(combined);
    expect(combined.description).toContain("mode=result and toolUseId");
    expect(combined.description).toContain("no overwrite or merge");
    expect(JSON.stringify(combined)).toContain("bash_output");
    expect(JSON.stringify(combined)).toContain("bash_kill");
    suffix = " Updated route.";
    expect(combined.description).toContain(suffix);
    expect(bash.description).toContain("apply_patch");
  });
});
