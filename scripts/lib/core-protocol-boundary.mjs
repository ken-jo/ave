import { posix } from "node:path";
import {
  isCallExpression, isExportDeclaration, isExternalModuleReference, isImportDeclaration,
  isImportEqualsDeclaration, isImportTypeNode, isLiteralTypeNode, isNoSubstitutionTemplateLiteral,
  isStringLiteral,
} from "typescript/unstable/ast";

const PROTOCOL_DIRECTORY = "core-protocol/";

function isLiteralSpecifier(node) {
  return node !== undefined && (isStringLiteral(node) || isNoSubstitutionTemplateLiteral(node));
}

/**
 * The core protocol is a contract shared by main, the core and (later) a stdio peer, so its sources stay
 * self-contained: every module specifier, type-only ones included, must be relative and stay inside
 * `src/core-protocol/`. No package, Node builtin, Electron, main, IPC or engine module may enter. Tests
 * under `__tests__` are exempt; they compare the contract against its consumers.
 */
export function coreProtocolBoundaryViolations(file, source) {
  if (!file.startsWith(PROTOCOL_DIRECTORY)) return [];
  if (/(?:^|\/)__tests__(?:\/|$)|\.(?:test|spec)\.[cm]?[jt]sx?$/u.test(file)) return [];
  const violations = [];
  const text = (node) => node.getText(source);
  const check = (specifier, where) => {
    if (!isLiteralSpecifier(specifier)) {
      violations.push(`${file}: non-literal module specifier in ${where}`);
      return;
    }
    const value = specifier.text.replaceAll("\\", "/");
    if (!value.startsWith("./") && !value.startsWith("../")) {
      violations.push(`${file}: core protocol imports ${value}; it may import only its own modules`);
      return;
    }
    const target = posix.normalize(posix.join(posix.dirname(file), value));
    if (!target.startsWith(PROTOCOL_DIRECTORY)) {
      violations.push(`${file}: core protocol imports ${value} (${target}), outside ${PROTOCOL_DIRECTORY}`);
    }
  };
  function visit(node) {
    if (isImportDeclaration(node) || isExportDeclaration(node)) {
      if (node.moduleSpecifier) check(node.moduleSpecifier, text(node));
    } else if (isImportEqualsDeclaration(node) && isExternalModuleReference(node.moduleReference)) {
      check(node.moduleReference.expression, text(node));
    } else if (isImportTypeNode(node)) {
      check(isLiteralTypeNode(node.argument) ? node.argument.literal : undefined, text(node));
    } else if (isCallExpression(node) && ["import", "require", "require.resolve"].includes(text(node.expression))) {
      check(node.arguments[0], text(node).replace(/\s+/gu, " "));
    }
    node.forEachChild(visit);
  }
  visit(source);
  return violations;
}
