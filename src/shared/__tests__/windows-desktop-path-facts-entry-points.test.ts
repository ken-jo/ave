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
const CONFIG_CHECKS = ["configurationPins", "configurationDacls"];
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

function containsRowCall(node: ts.Node): boolean {
  return (ts.isCallExpression(node) && ts.isIdentifier(node.expression) && ROW_APIS.includes(node.expression.text))
    || ts.forEachChild(node, child => containsRowCall(child) || undefined) === true;
}

function auditedRowApi(callback: ts.Expression): string | undefined {
  if (!ts.isArrowFunction(callback) || callback.parameters.length !== 0 || !ts.isCallExpression(callback.body)) return;
  const { expression, arguments: args, questionDotToken } = callback.body;
  if (questionDotToken || !ts.isIdentifier(expression) || !ROW_APIS.includes(expression.text)) return;

  const [paths, options] = args;
  if (!paths || ts.isSpreadElement(paths) || containsRowCall(paths) || args.length > 2) return;
  if (!options) return expression.text;
  if (!ts.isObjectLiteralExpression(options)) return;
  if (options.properties.length === 0) return expression.text;
  const [option] = options.properties;
  if (options.properties.length !== 1 || !ts.isPropertyAssignment(option) || !ts.isIdentifier(option.name)) return;

  // A batched read must return all rows to the lease check before the caller
  // can observe them. Keep this shape distinct from ordinary single reads.
  if (expression.text === "pinWindowsPaths" && option.name.text === "batch"
      && option.initializer.kind === ts.SyntaxKind.TrueKeyword) return "pinWindowsPaths(batch)";

  const audited = expression.text === "pinWindowsPaths"
    ? option.name.text === "batch" && option.initializer.kind === ts.SyntaxKind.FalseKeyword
    : option.name.text === "access" && (option.initializer.kind === ts.SyntaxKind.TrueKeyword
      || (ts.isStringLiteral(option.initializer) && option.initializer.text === "sid-only"));
  if (audited) return expression.text;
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
        const configurationCheck = file === CONFIG && CONFIG_CHECKS.includes(name);
        if (isDeclarationName(node)) {
          const privateTransport = (file === BOOT || file === ROWS)
            && ["requestNative", "request", "WindowsBootPathFactsSession"].includes(name);
          if ((privateTransport || configurationCheck)
            && ts.canHaveModifiers(node.parent)
            && ts.getModifiers(node.parent)?.some(modifier => modifier.kind === ts.SyntaxKind.ExportKeyword)) {
            unaudited.push(`${file}: exported ${name}`);
          }
        } else if (configurationCheck) {
          // The sync branch borrows the desktop lease. Keep its original callers visible through the shared checks.
          const step = node.parent.parent;
          if (isDirectCall(node) && ts.isYieldExpression(step) && step.asteriskToken) borrowingCalls.push(`${site} -> ${name}`);
          else unaudited.push(`${site}: ${name}`);
        } else if (name === TRANSPORT) {
          (isDirectCall(node) ? transportCalls : unaudited).push(site);
        } else if (name === BOUNDARY) {
          const call = node.parent;
          const callback = ts.isCallExpression(call) && call.expression === node && call.arguments.length === 1 && call.arguments[0];
          const row = callback && auditedRowApi(callback);
          if (row) borrowingCalls.push(`${site} -> ${row}`);
          else unaudited.push(`${site}: ${call.getText()}`);
        } else if (ROW_APIS.includes(name) && !isDirectCall(node) && !ts.isTypeQueryNode(node.parent)) {
          unaudited.push(`${site}: ${name}`);
        } else if (file === ROWS && name === "requestNative") {
          (isDirectCall(node) ? nativeCalls : unaudited).push(site);
        } else if (file === ROWS && name === "request") {
          (isDirectCall(node) ? rowCalls : unaudited).push(site);
        } else if (file === BOOT && name === "matchesDesktopImage") {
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
  expect(nativeCalls, AUDIT).toEqual([`${ROWS}:read`, `${ROWS}:readWindowsFileDacls`]);
  expect(rowCalls, AUDIT).toEqual([`${ROWS}:pinWindowsPaths`, `${ROWS}:readWindowsDacls`]);
  expect(desktopReads, AUDIT).toEqual([`${BOOT}:${TRANSPORT}`]);
  expect(leaseAccesses, AUDIT).toEqual([
    "stopped", "activateWindowsDesktopPathFacts", "activateWindowsDesktopPathFacts", "retireWindowsDesktopPathFacts",
    "retireWindowsDesktopPathFacts", BOUNDARY, "windowsDesktopPathFactsHome", TRANSPORT, "withWindowsBootPathFacts",
    "withWindowsBootPathFacts", "withWindowsBootPathFacts",
  ].map(name => `${BOOT}:${name}`));
  expect(borrowingCalls.sort(), AUDIT).toEqual([
    `${HOME}:assertAveHomeRootWritable -> readWindowsDacls`,
    `${CONFIG}:configurationPins -> pinWindowsPaths`,
    `${CONFIG}:configurationDacls -> readWindowsDacls`,
    `${CONFIG}:entryChecks -> configurationPins`,
    `${CONFIG}:windowsBoundaryHolds -> configurationDacls`,
    `${CONFIG}:mutationPins -> pinWindowsPaths(batch)`,
    `${CONFIG}:windowsReadBoundary -> configurationDacls`,
    `${CONFIG}:windowsReadBoundary -> configurationPins`,
    `${CONFIG}:readOpenedFile -> configurationPins`,
  ].sort());
});
