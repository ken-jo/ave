import { describe, expect, it } from "vitest";
import { z } from "zod";
import { createDynamicTool, unknownFieldNote, withInputNote } from "../base.js";
import { ToolExecutor } from "../executor.js";
import { createFileTools, ReadFileTool } from "../file-tools.js";
import { ToolRegistry } from "../registry.js";
import { createRenderHtmlTool } from "../render-html.js";
import { BashTool, BashToolInputSchema, PowerShellTool } from "../shell-tools.js";
import type { ToolSource } from "../types.js";
import { PermissionManager } from "../../permissions/permission-manager.js";
import { userPermissionContext } from "./tool-context-fixture.js";

const bash = { name: "bash", toJsonSchema: () => z.toJSONSchema(BashToolInputSchema) };

describe("a field that a tool does not have", () => {
  it("names the field that was meant", () => {
    expect(unknownFieldNote(bash, { command: "make", timeout: 600 }))
      .toBe("`timeout` is not a field of bash and had no effect. Did you mean `timeoutSeconds`?");
  });

  it("lists the fields when none is near", () => {
    const note = unknownFieldNote(new ReadFileTool(), { path: "a.txt", colour: "red" });
    expect(note).toContain("`colour` is not a field of read_file and had no effect. Its fields: ");
    expect(note).toContain("`path`");
  });

  it.each([
    ["only known fields", bash, { command: "make", timeoutSeconds: 600 }],
    ["no input", bash, undefined],
    ["a schema that takes any field", { name: "open", toJsonSchema: () => ({ type: "object", properties: {}, additionalProperties: true }) }, { a: 1 }],
    ["a schema without a list of fields", { name: "any", toJsonSchema: () => ({ type: "object" }) }, { a: 1 }],
  ])("says nothing for %s", (_name, tool, input) => {
    expect(unknownFieldNote(tool, input)).toBeUndefined();
  });

  it("keeps a result readable for the cards that parse it", () => {
    const card = { name: "edit_file", resultReadAsJson: true } as const;
    expect(JSON.parse(withInputNote(card, '{"id":"r1","cron":"0 9 * * *"}\n', "note"))).toEqual({ id: "r1", cron: "0 9 * * *", inputNote: "note" });
    expect(withInputNote(card, "{ not JSON", "note")).toBe("{ not JSON\n\n[Input Note]\nnote");
    expect(JSON.parse(withInputNote(createRenderHtmlTool(), '{"kind":"ave.render_html","html":"<p>a</p>"}', "note"))).toMatchObject({ html: "<p>a</p>", inputNote: "note" });
  });

  it("leaves the text of a file or a command as it is", () => {
    const text = '{\n  "id": 12345678901234567890,\n  "ratio": 1.0\n}\n';
    for (const tool of [new BashTool(), new PowerShellTool(), ...createFileTools().filter((each) => each.category === "read" && each.name !== "open_document")]) {
      expect(withInputNote(tool, text, "note")).toBe(`${text}\n\n[Input Note]\nnote`);
    }
  });

  it.each<[ToolSource, boolean]>([["builtin", true], ["mcp", false]])("tells the model in the result of a tool from %s: %s", async (source, told) => {
    const registry = new ToolRegistry();
    registry.register(createDynamicTool({
      name: "probe", description: "probe", source, category: "read", isReadOnly: () => true, ...(source === "mcp" ? { mcpServerId: "server" } : {}),
      jsonSchema: { type: "object", properties: { timeoutSeconds: { type: "number" } } }, execute: async () => ({ output: "ran", isError: false }),
    }));
    const permissions = new PermissionManager();
    permissions.setMode("allow");
    const [result] = await new ToolExecutor(registry, undefined, permissions).executeAll(
      [{ id: "call", name: "probe", input: { timeout: 5 } }], { sessionId: "session", permissionContext: userPermissionContext() },
    );
    expect(result?.is_error).not.toBe(true);
    expect(String(result?.content).startsWith("ran")).toBe(true);
    expect(String(result?.content).includes("[Input Note]\n`timeout` is not a field of probe")).toBe(told);
  });
});
