import { describe, expect, it } from "vitest";
import { z } from "zod";
import { APP_COMMANDS, type AppCommandArg, type AppCommandSpec } from "../../contract/app-commands.js";
import { appCommandTools } from "../mcp-tools.js";

const ROWS: readonly AppCommandSpec[] = APP_COMMANDS;
const TOOL_NAME = /^[a-zA-Z_][a-zA-Z0-9_]*$/;

/** The JSON Schema each argument type must produce, written out independently of the derivation. */
function expectedArgSchema(arg: AppCommandArg): Record<string, unknown> {
  const description = arg.summary;
  if (arg.type === "string") return { type: "string", description };
  if (arg.type === "strings") return { type: "array", items: { type: "string" }, description };
  if (arg.type === "number") return { type: "number", description };
  if (arg.type === "boolean") return { type: "boolean", description };
  return { description };
}

describe("ave mcp tools", () => {
  it("serves one tool per runnable row, named from its id, and none for app-only rows", () => {
    const tools = appCommandTools();
    expect(tools.map((tool) => tool.spec.id)).toEqual(ROWS.filter((spec) => spec.class !== "app-only").map((spec) => spec.id));
    for (const tool of tools) {
      expect(tool.name).toMatch(TOOL_NAME);
      expect(tool.name).toBe(tool.spec.id.replace(/[.-]/g, "_"));
    }
    expect(tools.map((tool) => tool.name)).toContain("conversation_mark_unread");
  });

  it("serves only the reads in read-only mode", () => {
    expect(appCommandTools({ readOnly: true }).map((tool) => tool.spec.id))
      .toEqual(ROWS.filter((spec) => spec.class === "read").map((spec) => spec.id));
  });

  it("takes the row's arguments plus the two caller claims, required exactly where the row requires them", () => {
    for (const tool of appCommandTools()) {
      const schema = z.toJSONSchema(tool.inputSchema, { io: "input" }) as { properties: Record<string, unknown>; required?: string[] };
      expect(Object.keys(schema.properties), tool.name).toEqual([...tool.spec.args.map((arg) => arg.name), "claimedAgent", "claimedTitle"]);
      for (const arg of tool.spec.args) expect(schema.properties[arg.name], `${tool.name} ${arg.name}`).toMatchObject(expectedArgSchema(arg));
      expect(schema.required ?? [], tool.name).toEqual(tool.spec.args.filter((arg) => arg.required).map((arg) => arg.name));
      expect(schema.properties.claimedAgent).toMatchObject({ type: "string" });
    }
  });

  it("marks reads read-only and approval rows destructive, and says an approval row asks in Ave", () => {
    for (const tool of appCommandTools()) {
      expect(tool.annotations, tool.name).toEqual({ readOnlyHint: tool.spec.class === "read", destructiveHint: tool.spec.class === "approval" });
      expect(tool.description.startsWith(tool.spec.summary), tool.name).toBe(true);
      if (tool.spec.doc) expect(tool.description, tool.name).toContain(tool.spec.doc);
      expect(tool.description.includes("approval card"), tool.name).toBe(tool.spec.class === "approval");
    }
  });
});
