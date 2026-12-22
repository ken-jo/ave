import { globSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { ts } from "ts-morph";
import { expect, it } from "vitest";

// These audit fields hold host identities. A caller-only value in the same slot must explicitly select full scanning.
const HOST_FIELDS = new Set([
  "attachmentId", "auditId", "childSessionId", "decisionId", "graphHash", "invocationId", "messageId",
  "outputId", "proposalId", "requestId", "runId", "sessionId", "slot", "sourceId", "stageId", "templateId", "ticketId", "turnId",
]);

it("requires an explicit format for dynamic host audit identifiers", () => {
  const root = join(__dirname, "../..");
  const missing: string[] = [];
  for (const file of globSync("**/*.{ts,tsx}", { cwd: root, exclude: ["**/__tests__/**"] })) {
    const text = readFileSync(join(root, file), "utf8");
    if (!text.includes("permissionLogId")) continue;
    const source = ts.createSourceFile(file, text, ts.ScriptTarget.Latest, true);
    function visit(node: ts.Node): void {
      if (ts.isCallExpression(node) && node.expression.getText(source) === "permissionLogId" && node.arguments.length === 1
        && !ts.isStringLiteralLike(node.arguments[0]) && ts.isPropertyAssignment(node.parent)
        && HOST_FIELDS.has(node.parent.name.getText(source))) {
        missing.push(`${file}: ${node.parent.getText(source)}`);
      }
      ts.forEachChild(node, visit);
    }
    visit(source);
  }
  expect(missing).toEqual([]);
});
