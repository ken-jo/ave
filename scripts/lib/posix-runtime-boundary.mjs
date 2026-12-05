import {
  isBlock, isCallExpression, isConditionalExpression, isExportDeclaration, isExpressionStatement, isFunctionDeclaration,
  isExternalModuleReference, isIfStatement, isImportDeclaration, isImportEqualsDeclaration, isImportTypeNode,
  isNamedExports, isNamedImports, isNamespaceImport,
  isLiteralTypeNode, isNoSubstitutionTemplateLiteral, isPropertyAssignment, isPropertySignatureDeclaration,
  isReturnStatement, isStringLiteral, isThrowStatement, isVariableDeclaration,
} from "typescript/unstable/ast";

const RUNTIME_PACKAGE = "@anthropic-ai/sandbox-runtime";
const ACL_MODULE = `${RUNTIME_PACKAGE}/dist/sandbox/windows-sandbox-utils.js`;
const WRAP_OWNER = "permissions/asrt-sandbox.ts";
const WINDOWS_SUPPORT = "permissions/asrt-windows-support.ts";
const ACL_IMPORTS = new Map([
  [WRAP_OWNER, `import { admittedWindowsEntry, assertWindowsAclPolicyBudget, expandWindowsAclDenyLists, expandWindowsFsPaths, isAdmittedWindowsEntry, setWindowsAclRecoveryListener, WindowsSandboxError, type WindowsAclRecoveryReport, type WindowsAdmission } from "${ACL_MODULE}";`],
  ["permissions/windows-stamp-targets.ts", `import { admittedWindowsEntry, expandWindowsFsPaths, type AdmittedWindowsEntry } from "${ACL_MODULE}";`],
]);
const RUNTIME_IMPORT = `import("${RUNTIME_PACKAGE}")`;
const WINDOWS_CALLS = new Map([
  [WRAP_OWNER, [
    ["getVendoredSrtWinExePath", `createRequire(import.meta.url).resolve( "${RUNTIME_PACKAGE}/package.json", )`],
    ["loadSandboxManager", RUNTIME_IMPORT],
    ["loadWindowsSandboxRuntime", RUNTIME_IMPORT],
    ["checkAsrtDependencies", RUNTIME_IMPORT],
    ["grantWindowsWorkerFilesystemAccessTurnBody", RUNTIME_IMPORT],
    ["grantWindowsWorkerFilesystemAccessTurnBody", `import("${ACL_MODULE}")`],
  ]],
  [WINDOWS_SUPPORT, [
    ["resolveAsrtPackageRoot", `require.resolve("${RUNTIME_PACKAGE}/package.json")`],
    ["loadSrtWin", RUNTIME_IMPORT],
    ["readAsrtWindowsStatus", RUNTIME_IMPORT],
  ]],
]);

// These loaders take installed native paths or a validated plugin entry, not arbitrary package specifiers.
const COMPUTED_CALLS = new Map([
  ["tools/ripgrep-executable.ts", [`require.resolve(\`\${RIPGREP_PLATFORM_PACKAGES[target]}/package.json\`)`]],
  ["permissions/mxc-supervisor-bootstrap.ts", ["require(file)", "import(pathToFileURL(file).href)"]],
  ["permissions/mxc-shell-supervisor-bootstrap.ts", [
    "createRequire(import.meta.url)(installed.addonPath)",
    'import(pathToFileURL(join(installed.sdkRoot, "dist", "v1", "index.js")).href)',
    "import(pathToFileURL(koffiEntry).href)",
  ]],
  ["plugins/runtime/plugin-loader.ts", ["import(buildImportUrl(resolvedEntryPath, bustCache))"]],
]);
const WINDOWS = /^process\.platform\s*===\s*["']win32["']$/u;
const NON_WINDOWS = /^process\.platform\s*!==\s*["']win32["']$/u;

function exits(branch) {
  const last = isBlock(branch) ? branch.statements.at(-1) : branch;
  return last !== undefined && (isReturnStatement(last) || isThrowStatement(last));
}

function namesPackage(node) {
  if (!isLiteralSpecifier(node)) return false;
  const specifier = `/${node.text.replaceAll("\\", "/")}/`;
  return specifier.includes(`/${RUNTIME_PACKAGE}/`);
}

function isLiteralSpecifier(node) {
  return node !== undefined && (isStringLiteral(node) || isNoSubstitutionTemplateLiteral(node));
}

function isAbsoluteSpecifier(node) {
  return isLiteralSpecifier(node) && /^(?:[/\\]|[a-z]:[/\\]|file:)/iu.test(node.text);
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
  const windowsCalls = new Set((WINDOWS_CALLS.get(file) ?? []).map(([scope, call]) => `${scope}: ${call}`));
  const computedCalls = new Set(COMPUTED_CALLS.get(file));
  const requireFactories = new Set(["createRequire"]);
  const requireBindings = new Set(["require", "module.require"]);
  let aclImport = ACL_IMPORTS.get(file);
  for (const statement of source.statements) {
    if (!isImportDeclaration(statement) || !["module", "node:module"].includes(statement.moduleSpecifier?.text)) continue;
    const bindings = statement.importClause?.namedBindings;
    if (bindings && isNamedImports(bindings)) {
      for (const binding of bindings.elements) {
        if ((binding.propertyName ?? binding.name).text === "createRequire") requireFactories.add(binding.name.text);
      }
    } else if (bindings && isNamespaceImport(bindings)) {
      requireFactories.add(`${bindings.name.text}.createRequire`);
    }
  }
  const isRequireFactory = (node) => isCallExpression(node) && requireFactories.has(text(node.expression));
  function collectRequireBindings(node) {
    if (isVariableDeclaration(node) && node.initializer && (isRequireFactory(node.initializer)
        || (isConditionalExpression(node.initializer)
          && (isRequireFactory(node.initializer.whenTrue) || isRequireFactory(node.initializer.whenFalse))))) {
      requireBindings.add(text(node.name));
    }
    node.forEachChild(collectRequireBindings);
  }
  collectRequireBindings(source);
  function loadsModule(expression) {
    const callee = text(expression);
    return callee === "import" || requireBindings.has(callee) || isRequireFactory(expression)
      || (callee.endsWith(".resolve") && (requireBindings.has(callee.slice(0, -".resolve".length))
        || (expression.expression !== undefined && isRequireFactory(expression.expression))));
  }
  const functionBody = (name) => source.statements.find(node =>
    isFunctionDeclaration(node) && node.name?.text === name)?.body?.getText(source) ?? "";
  const absenceGuard = file === WRAP_OWNER &&
    /^\{\s*return process\.platform !== ["']win32["'] \|\| containerOnlyConfig !== undefined;\s*\}$/u
      .test(functionBody("wrapRuntimeAbsent"));
  const assertionGuard = absenceGuard && /^\{\s*if \(wrapRuntimeAbsent\(\)\) \{\s*throw new Error\(/u
    .test(functionBody("assertWrapRuntime"));
  const isWrapAbsentCheck = (condition) => absenceGuard && condition === "wrapRuntimeAbsent()";

  function visit(node, windowsOnly, scope) {
    if (typeOnly(node)) return;
    if (isFunctionDeclaration(node)) scope = node.name?.text;
    if (isImportDeclaration(node) && text(node) === aclImport) {
      aclImport = undefined;
      return;
    }
    const moduleCall = isCallExpression(node) && loadsModule(node.expression);
    if (moduleCall) {
      const specifier = node.arguments[0];
      const call = text(node).replace(/\s+/gu, " ");
      if (namesPackage(specifier) && windowsOnly && windowsCalls.delete(`${scope}: ${call}`)) return;
      if (!isLiteralSpecifier(specifier) && !computedCalls.delete(call)) {
        violations.push(`${file}: non-literal module specifier in ${call}`);
      }
    }
    if (isImportEqualsDeclaration(node) && node.isTypeOnly) return;
    const moduleSpecifier = moduleCall ? node.arguments[0]
      : isImportDeclaration(node) || isExportDeclaration(node) ? node.moduleSpecifier
      : isImportEqualsDeclaration(node) && isExternalModuleReference(node.moduleReference) ? node.moduleReference.expression
      : undefined;
    if (isAbsoluteSpecifier(moduleSpecifier) && !namesPackage(moduleSpecifier)) {
      violations.push(`${file}: absolute module specifier ${moduleSpecifier.text}`);
    } else if (namesPackage(node)) {
      violations.push(`${file}: runtime access to ${node.text} outside an allowed site`);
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
        visit(statement, afterWindowsGuard, scope);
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
      visit(condition, windowsOnly, scope);
      visit(whenTrue, windowsOnly || WINDOWS.test(conditionText), scope);
      if (whenFalse) visit(whenFalse, windowsOnly || NON_WINDOWS.test(conditionText) || isWrapAbsentCheck(conditionText), scope);
      return;
    }
    node.forEachChild(child => { visit(child, windowsOnly, scope); });
  }

  visit(source, false);
  return violations;
}
