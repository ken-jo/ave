import {
  isBlock, isCallExpression, isConditionalExpression, isExportDeclaration, isExpressionStatement, isFunctionDeclaration,
  isIfStatement, isImportDeclaration, isImportTypeNode, isNamedExports, isNamedImports,
  isLiteralTypeNode, isNoSubstitutionTemplateLiteral, isPropertyAssignment, isPropertySignatureDeclaration,
  isReturnStatement, isStringLiteral, isThrowStatement,
} from "typescript/unstable/ast";

const RUNTIME_PACKAGE = "@anthropic-ai/sandbox-runtime";
const WRAP_OWNER = "permissions/asrt-sandbox.ts";
const WINDOWS_MODULES = new Set([WRAP_OWNER, "permissions/asrt-windows-support.ts", "permissions/windows-wrap-utils.ts"]);
const WINDOWS = /^process\.platform\s*===\s*["']win32["']$/u;
const NON_WINDOWS = /^process\.platform\s*!==\s*["']win32["']$/u;

function exits(branch) {
  const last = isBlock(branch) ? branch.statements.at(-1) : branch;
  return last !== undefined && (isReturnStatement(last) || isThrowStatement(last));
}

function namesPackage(node) {
  return (isStringLiteral(node) || isNoSubstitutionTemplateLiteral(node))
    && (node.text === RUNTIME_PACKAGE || node.text.startsWith(`${RUNTIME_PACKAGE}/`));
}

function typeOnly(node) {
  if (isImportTypeNode(node)) return true;
  if (isImportDeclaration(node)) {
    const clause = node.importClause;
    if (!clause) return false;
    const named = clause.namedBindings;
    return clause.isTypeOnly || (!clause.name && named !== undefined && isNamedImports(named) && named.elements.length > 0
      && named.elements.every(element => element.isTypeOnly));
  }
  if (isExportDeclaration(node)) {
    const named = node.exportClause;
    return node.isTypeOnly || (named !== undefined && isNamedExports(named) && named.elements.length > 0
      && named.elements.every(element => element.isTypeOnly));
  }
  return false;
}

export function posixRuntimeBoundaryViolations(file, source) {
  if (/(?:^|\/)(?:__(?:tests|probes)__|fixtures)(?:\/|$)|\.(?:test|spec)\.[cm]?[jt]sx?$/u.test(file)) return [];
  const terminal = file.startsWith("main/terminal/") || file === "shared/terminal-session.ts";
  const violations = [];
  const text = (node) => node.getText(source);
  const functionBody = (name) => source.statements.find(node =>
    isFunctionDeclaration(node) && node.name?.text === name)?.body?.getText(source) ?? "";
  const absenceGuard = file === WRAP_OWNER &&
    /^\{\s*return process\.platform !== ["']win32["'] \|\| containerOnlyConfig !== undefined;\s*\}$/u
      .test(functionBody("wrapRuntimeAbsent"));
  const assertionGuard = absenceGuard && /^\{\s*if \(wrapRuntimeAbsent\(\)\) \{\s*throw new Error\(/u
    .test(functionBody("assertWrapRuntime"));
  const isWrapAbsentCheck = (condition) => absenceGuard && condition === "wrapRuntimeAbsent()";

  function visit(node, windowsOnly, staticEdge = false) {
    if (typeOnly(node)) return;
    if (namesPackage(node) && (staticEdge || !windowsOnly || !WINDOWS_MODULES.has(file))) {
      violations.push(`${file}: runtime access to ${node.text} outside a Windows guard`);
    }
    if (isCallExpression(node) && text(node.expression) === "loadSandboxManager" && (!windowsOnly || file !== WRAP_OWNER)) {
      violations.push(`${file}: loadSandboxManager call outside a Windows guard`);
    }
    if (terminal && (isPropertyAssignment(node) || isPropertySignatureDeclaration(node))) {
      const value = isPropertyAssignment(node) ? node.initializer
        : node.type && isLiteralTypeNode(node.type) ? node.type.literal : undefined;
      if ((node.name.text === "lane" && value?.text === "agent")
        || (node.name.text === "substrate" && value?.text === "asrt")) {
        violations.push(`${file}: retired terminal property ${text(node)}`);
      }
    }
    if (isBlock(node)) {
      let afterWindowsGuard = windowsOnly;
      for (const statement of node.statements) {
        visit(statement, afterWindowsGuard);
        if (isIfStatement(statement) && exits(statement.thenStatement)) {
          const condition = text(statement.expression);
          if (NON_WINDOWS.test(condition) || isWrapAbsentCheck(condition)) afterWindowsGuard = true;
        } else if (assertionGuard && isExpressionStatement(statement) && isCallExpression(statement.expression)
          && text(statement.expression.expression) === "assertWrapRuntime") {
          afterWindowsGuard = true;
        }
      }
      return;
    }
    if (isIfStatement(node) || isConditionalExpression(node)) {
      const condition = isIfStatement(node) ? node.expression : node.condition;
      const conditionText = text(condition);
      const whenTrue = isIfStatement(node) ? node.thenStatement : node.whenTrue;
      const whenFalse = isIfStatement(node) ? node.elseStatement : node.whenFalse;
      visit(condition, windowsOnly);
      visit(whenTrue, windowsOnly || WINDOWS.test(conditionText));
      if (whenFalse) visit(whenFalse, windowsOnly || NON_WINDOWS.test(conditionText) || isWrapAbsentCheck(conditionText));
      return;
    }
    const edge = staticEdge || isImportDeclaration(node) || isExportDeclaration(node);
    node.forEachChild(child => { visit(child, windowsOnly, edge); });
  }

  visit(source, false);
  return violations;
}
