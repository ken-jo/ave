import { globSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { ts } from "ts-morph";
import { expect, it } from "vitest";

// These audit fields hold host identities. A caller-only value in the same slot must explicitly select full scanning.
const HOST_FIELDS = new Set([
  "attachmentId", "auditId", "childSessionId", "decisionId", "graphHash", "invocationId", "messageId",
  "outputId", "proposalId", "requestId", "runId", "serverId", "sessionId", "slot", "sourceId", "stageId", "templateId", "ticketId", "turnId",
]);

function missingFormats(file: string, text: string): string[] {
  const missing: string[] = [];
  const source = ts.createSourceFile(file, text, ts.ScriptTarget.Latest, true);
  // Require a choice before a local can be reused under another field name. This does not follow wrappers or aliases.
  function visit(node: ts.Node): void {
    if (ts.isCallExpression(node) && node.expression.getText(source) === "permissionLogId" && node.arguments.length === 1
      && !ts.isStringLiteralLike(node.arguments[0])
      && (ts.isVariableDeclaration(node.parent) || (ts.isPropertyAssignment(node.parent) && HOST_FIELDS.has(node.parent.name.getText(source))))) {
      missing.push(`${file}: ${node.parent.getText(source)}`);
    }
    ts.forEachChild(node, visit);
  }
  visit(source);
  return missing;
}

it.each([
  "logPermissionEvent('event', { serverId: permissionLogId(id) })",
  "const key = permissionLogId(id); logPermissionEvent('event', { sessionId: key })",
])("flags a missing format in %s", (text) => {
  expect(missingFormats("audit.ts", text)).toHaveLength(1);
});

it("requires an explicit format for dynamic host audit identifiers", () => {
  const root = join(__dirname, "../..");
  const missing: string[] = [];
  for (const file of globSync("**/*.{ts,tsx}", { cwd: root, exclude: ["**/__tests__/**"] })) {
    const text = readFileSync(join(root, file), "utf8");
    if (!text.includes("permissionLogId")) continue;
    missing.push(...missingFormats(file, text));
  }
  expect(missing).toEqual([]);
});
