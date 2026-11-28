import { globSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { ts } from "ts-morph";
import { expect, it } from "vitest";

const SRC = fileURLToPath(new URL("../../", import.meta.url));
const OWNER = "main/document-engine-installation.ts";
const IPC = "ipc/domains/document-engine.ts";
const PUBLISHER = "publishDocumentEngineState";

it("documents the root package update as a correctness race at admission", () => {
  const design = readFileSync(new URL("../../../docs/architecture/document-observation-engine.md", import.meta.url), "utf8");
  expect(design.replace(/\s+/gu, " ")).toMatch(/root-run package manager[^.]*benign correctness race[^.]*final identity check\./u);
});

it("builds ready status and emits the admitted version only at the publication chokepoint", () => {
  const violations: string[] = [];
  const publications: string[] = [];
  for (const file of globSync("**/*.{ts,tsx}", { cwd: SRC, exclude: ["**/__tests__/**"] })) {
    const path = file.replaceAll("\\", "/");
    const text = readFileSync(join(SRC, file), "utf8");
    if (!/DocumentEngineInstallationState|DocumentEngineStatusResult|document-engine-installation/u.test(text)
      && !(text.includes("downloadedBytes") && text.includes("installedBytes") && text.includes("phase"))) continue;
    const source = ts.createSourceFile(path, text, ts.ScriptTarget.Latest, true);
    const spelling = (node: ts.Node): string => ts.isStringLiteral(node) ? node.text : node.getText(source);
    function visit(node: ts.Node, insidePublisher = false): void {
      const guarded = insidePublisher || (path === OWNER && ts.isFunctionDeclaration(node) && node.name?.text === PUBLISHER);
      const property = ts.isPropertyAssignment(node) && spelling(node.name);
      const object = node.parent && ts.isObjectLiteralExpression(node.parent) ? node.parent : undefined;
      const phase = object?.properties.find(item => ts.isPropertyAssignment(item) && spelling(item.name) === "phase");
      const buildsReady = property === "phase" && ts.isPropertyAssignment(node) && spelling(node.initializer) === "ready"
        || ts.isCallExpression(node) && node.expression.getText(source) === "stateFor"
          && node.arguments.some(argument => ts.isStringLiteral(argument) && argument.text === "ready")
        || ts.isBinaryExpression(node) && node.operatorToken.kind === ts.SyntaxKind.EqualsToken
          && ts.isPropertyAccessExpression(node.left) && node.left.name.text === "phase" && spelling(node.right) === "ready";
      const emitsVersion = (property === "version" || ts.isShorthandPropertyAssignment(node) && node.name.text === "version")
        && (path === IPC || phase !== undefined && ts.isPropertyAssignment(phase) && spelling(phase.initializer) !== "unsupported")
        && (!ts.isPropertyAssignment(node) || spelling(node.initializer) !== "");
      if (buildsReady) publications.push(path);
      if ((buildsReady || emitsVersion) && !guarded
        || path === IPC && ts.isIdentifier(node) && node.text === "getDocumentEngineInstallationState") {
        violations.push(`${path}:${source.getLineAndCharacterOfPosition(node.getStart(source)).line + 1}`);
      }
      ts.forEachChild(node, child => visit(child, guarded));
    }
    visit(source);
  }
  expect(violations).toEqual([]);
  expect(publications).toEqual([OWNER]);
});
