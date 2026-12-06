import {
  isCallExpression, isConditionalExpression, isExportDeclaration,
  isExternalModuleReference, isImportDeclaration, isImportEqualsDeclaration, isImportTypeNode,
  isNamedImports, isNamespaceImport,
  isLiteralTypeNode, isNoSubstitutionTemplateLiteral, isPropertyAssignment, isPropertySignatureDeclaration,
  isStringLiteral, isVariableDeclaration,
} from "typescript/unstable/ast";

const RUNTIME_PACKAGE = "@anthropic-ai/sandbox-runtime";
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

export function posixRuntimeBoundaryViolations(file, source) {
  if (/(?:^|\/)(?:__(?:tests|probes)__|fixtures)(?:\/|$)|\.(?:test|spec)\.[cm]?[jt]sx?$/u.test(file)) return [];
  const terminal = file.startsWith("main/terminal/") || file === "shared/terminal-session.ts";
  const violations = [];
  const text = (node) => node.getText(source);
  const computedCalls = new Set(COMPUTED_CALLS.get(file));
  const requireFactories = new Set(["createRequire"]);
  const requireBindings = new Set(["require", "module.require"]);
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
  function visit(node) {
    const moduleCall = isCallExpression(node) && loadsModule(node.expression);
    if (moduleCall) {
      const specifier = node.arguments[0];
      const call = text(node).replace(/\s+/gu, " ");
      if (!isLiteralSpecifier(specifier) && !computedCalls.delete(call)) {
        violations.push(`${file}: non-literal module specifier in ${call}`);
      }
    }
    const moduleSpecifier = isImportTypeNode(node) && isLiteralTypeNode(node.argument) ? node.argument.literal
      : moduleCall ? node.arguments[0]
      : isImportDeclaration(node) || isExportDeclaration(node) ? node.moduleSpecifier
      : isImportEqualsDeclaration(node) && isExternalModuleReference(node.moduleReference) ? node.moduleReference.expression
      : undefined;
    if (namesPackage(moduleSpecifier)) {
      violations.push(`${file}: retired package specifier ${moduleSpecifier.text}`);
    } else if (isAbsoluteSpecifier(moduleSpecifier)) {
      violations.push(`${file}: absolute module specifier ${moduleSpecifier.text}`);
    }
    if (isCallExpression(node) && text(node.expression) === "loadSandboxManager") {
      violations.push(`${file}: retired sandbox manager call`);
    }
    if (terminal && (isPropertyAssignment(node) || isPropertySignatureDeclaration(node))) {
      const value = isPropertyAssignment(node) ? node.initializer
        : node.type && isLiteralTypeNode(node.type) ? node.type.literal : undefined;
      if ((node.name.text === "lane" && value?.text === "agent")
        || (node.name.text === "substrate" && value?.text === "os-sandbox")) {
        violations.push(`${file}: retired terminal property ${text(node)}`);
      }
    }
    node.forEachChild(visit);
  }

  visit(source);
  return violations;
}
