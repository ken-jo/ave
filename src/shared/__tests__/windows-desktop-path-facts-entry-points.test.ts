import { globSync, readFileSync } from "node:fs";
import { ts } from "ts-morph";
import { expect, it } from "vitest";

const ROOT = new URL("../../../", import.meta.url);
const BOOT = "src/shared/windows-boot-path-facts.ts";
const ROWS = "src/shared/windows-path-facts.ts";
const HOME = "src/shared/ave-home.ts";
const CONFIG = "src/shared/ave-home-configuration-access.ts";
const TRANSPORT = "readWindowsDesktopPathFacts";
const BOUNDARY = "withWindowsDesktopPathFacts";
const ROW_APIS = ["pinWindowsPaths", "readWindowsDacls"];
const ENTRY_POINTS = [TRANSPORT, BOUNDARY, ...ROW_APIS];
const AUDIT = "Audit the new path against the return-boundary check.";

function enclosingFunction(node: ts.Node): string {
  for (let parent = node.parent; parent; parent = parent.parent) {
    if (ts.isFunctionDeclaration(parent) || ts.isMethodDeclaration(parent)) {
      return parent.name?.getText() ?? "<anonymous>";
    }
    if ((ts.isArrowFunction(parent) || ts.isFunctionExpression(parent)) && ts.isVariableDeclaration(parent.parent)) {
      return parent.parent.name.getText();
    }
  }
  return "<module>";
}

function isDeclarationName(node: ts.Node): boolean {
  const parent = node.parent;
  return (ts.isFunctionDeclaration(parent) || ts.isClassDeclaration(parent)
    || ts.isMethodDeclaration(parent) || ts.isVariableDeclaration(parent)) && parent.name === node;
}

function isDirectCall(node: ts.Node): boolean {
  return ts.isCallExpression(node.parent) && node.parent.expression === node;
}

it("keeps desktop path facts borrowing on the audited return paths", () => {
  const transportCalls: string[] = [];
  const borrowingCalls: string[] = [];
  const nativeCalls: string[] = [];
  const rowCalls: string[] = [];
  const leaseAccesses: string[] = [];
  const desktopReads: string[] = [];
  const unaudited: string[] = [];

  for (const file of globSync("src/**/*.{ts,tsx,mts,cts,js,jsx,mjs,cjs}", { cwd: ROOT }).map(path => path.replaceAll("\\", "/"))) {
    if (file.includes("/__tests__/") || /\.(?:test|spec|d)\.[^/]+$/.test(file)) continue;
    const text = readFileSync(new URL(file, ROOT), "utf8");
    if (!text.includes("windows-path-facts") && !text.includes("windows-boot-path-facts")
      && !ENTRY_POINTS.some(name => text.includes(name))
      && file !== BOOT && file !== ROWS) continue;

    const source = ts.createSourceFile(file, text, ts.ScriptTarget.Latest, true);
    function visit(node: ts.Node): void {
      if (ts.isStringLiteralLike(node) && /(?:^|\/)windows-(?:boot-)?path-facts(?:\.[cm]?[jt]s)?$/.test(node.text)) {
        const parent = node.parent;
        // Keep the bindings visible to the reference inventory. A barrel or namespace could hide them.
        if (ts.isImportDeclaration(parent) && parent.importClause?.namedBindings
          && ts.isNamedImports(parent.importClause.namedBindings) && !parent.importClause.name) {
          for (const binding of parent.importClause.namedBindings.elements) {
            const name = (binding.propertyName ?? binding.name).text;
            if ((name === TRANSPORT && file !== ROWS) || (ENTRY_POINTS.includes(name) && binding.propertyName)) {
              unaudited.push(`${file}: ${binding.getText()}`);
            }
          }
        } else if (!(ts.isExportDeclaration(parent) && parent.exportClause && ts.isNamedExports(parent.exportClause)
          && parent.exportClause.elements.every(binding => !ENTRY_POINTS
            .includes((binding.propertyName ?? binding.name).text)))) {
          unaudited.push(`${file}: ${parent.getText()}`);
        }
      }

      if (ts.isIdentifier(node) && !ts.isImportSpecifier(node.parent)) {
        const name = node.text;
        const site = `${file}:${enclosingFunction(node)}`;
        if (isDeclarationName(node)) {
          if (["requestNative", "request", "WindowsBootPathFactsSession"].includes(name) && (file === BOOT || file === ROWS)
            && ts.canHaveModifiers(node.parent)
            && ts.getModifiers(node.parent)?.some(modifier => modifier.kind === ts.SyntaxKind.ExportKeyword)) {
            unaudited.push(`${file}: exported ${name}`);
          }
        } else if (name === TRANSPORT) {
          (isDirectCall(node) ? transportCalls : unaudited).push(site);
        } else if (name === BOUNDARY) {
          const call = node.parent;
          const callback = ts.isCallExpression(call) && call.expression === node && call.arguments.length === 1 && call.arguments[0];
          const row = callback && ts.isArrowFunction(callback) && ts.isCallExpression(callback.body) && callback.body.expression;
          if (row && ts.isIdentifier(row) && ROW_APIS.includes(row.text)) borrowingCalls.push(`${site} -> ${row.text}`);
          else unaudited.push(site);
        } else if (ROW_APIS.includes(name) && !isDirectCall(node) && !ts.isTypeQueryNode(node.parent)) {
          unaudited.push(`${site}: ${name}`);
        } else if (file === ROWS && name === "requestNative") {
          (isDirectCall(node) ? nativeCalls : unaudited).push(site);
        } else if (file === ROWS && name === "request") {
          (isDirectCall(node) ? rowCalls : unaudited).push(site);
        } else if (file === BOOT && name === "readDesktop") {
          desktopReads.push(site);
        } else if (file === BOOT && name === "desktopLease") {
          leaseAccesses.push(site);
        }
      }
      ts.forEachChild(node, visit);
    }
    visit(source);
  }

  expect(unaudited, AUDIT).toEqual([]);
  expect(transportCalls, AUDIT).toEqual([`${ROWS}:requestNative`]);
  expect(nativeCalls, AUDIT).toEqual([`${ROWS}:request`, `${ROWS}:readWindowsFileDacls`]);
  expect(rowCalls, AUDIT).toEqual([`${ROWS}:pinWindowsPaths`, `${ROWS}:readWindowsDacls`]);
  expect(desktopReads, AUDIT).toEqual([`${BOOT}:${TRANSPORT}`]);
  expect(leaseAccesses, AUDIT).toEqual([
    "stopped", "activateWindowsDesktopPathFacts", "activateWindowsDesktopPathFacts", "retireWindowsDesktopPathFacts",
    "retireWindowsDesktopPathFacts", BOUNDARY, "windowsDesktopPathFactsHome", TRANSPORT, "withWindowsBootPathFacts",
    "withWindowsBootPathFacts", "withWindowsBootPathFacts",
  ].map(name => `${BOOT}:${name}`));
  expect(borrowingCalls.sort(), AUDIT).toEqual([
    `${HOME}:assertAveHomeRootWritable -> readWindowsDacls`,
    `${CONFIG}:configurationEntryExists -> pinWindowsPaths`,
    `${CONFIG}:windowsBoundaryHolds -> readWindowsDacls`,
    `${CONFIG}:windowsBoundaryIdentity -> pinWindowsPaths`,
    `${CONFIG}:observeOwnerDirectoryMutation -> pinWindowsPaths`,
    `${CONFIG}:windowsReadBoundary -> readWindowsDacls`,
    `${CONFIG}:windowsReadBoundary -> pinWindowsPaths`,
    `${CONFIG}:readOpenedFile -> pinWindowsPaths`,
  ].sort());
});
