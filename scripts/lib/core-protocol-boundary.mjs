import { posix } from "node:path";
import {
  isCallExpression, isExportDeclaration, isExternalModuleReference, isImportDeclaration,
  isEnumMember, isIdentifier, isImportEqualsDeclaration, isImportTypeNode, isLiteralTypeNode,
  isGetAccessorDeclaration, isMethodDeclaration, isMethodSignatureDeclaration, isNoSubstitutionTemplateLiteral, isPropertyAccessExpression, isPropertyAssignment,
  isPropertyDeclaration, isPropertySignatureDeclaration, isQualifiedName, isSetAccessorDeclaration, isStringLiteral,
} from "typescript/unstable/ast";

const PROTOCOL_DIRECTORY = "core-protocol/";
const PROTOCOL_INDEX = `${PROTOCOL_DIRECTORY}index.ts`;
// Node globals a stdio peer in another language would have no counterpart for.
const HOST_GLOBALS = new Set(["Buffer", "process"]);

/** True when `node` is a member name (`x.process`, `{ process: 1 }`), not a reference to a global. */
function isMemberName(node) {
  const parent = node.parent;
  if (!parent) return false;
  if (isPropertyAccessExpression(parent) || isQualifiedName(parent)) return (parent.name ?? parent.right) === node;
  return (isPropertyAssignment(parent) || isPropertySignatureDeclaration(parent) || isMethodDeclaration(parent)
    || isMethodSignatureDeclaration(parent) || isGetAccessorDeclaration(parent) || isSetAccessorDeclaration(parent)
    || isPropertyDeclaration(parent) || isEnumMember(parent)) && parent.name === node;
}

function isLiteralSpecifier(node) {
  return node !== undefined && (isStringLiteral(node) || isNoSubstitutionTemplateLiteral(node));
}

/**
 * The core protocol is a contract shared by main, the core and (later) a stdio peer, so its sources stay
 * self-contained: every module specifier, type-only ones included, must be relative and stay inside
 * `src/core-protocol/`. No package, Node builtin, Electron, main, IPC or engine module may enter, no
 * triple-slash reference may pull ambient types in, and the Node globals `Buffer` and `process` are not
 * used. Tests under `__tests__` are exempt; they compare the contract against its consumers.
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
  for (const match of source.text.matchAll(/^[ \t]*\/\/\/[ \t]*<reference\b[^\n]*/gmu)) {
    violations.push(`${file}: triple-slash directive ${match[0].trim()}; the core protocol takes no ambient types`);
  }
  function visit(node) {
    if (isIdentifier(node) && HOST_GLOBALS.has(node.text) && !isMemberName(node)) {
      violations.push(`${file}: uses the Node global ${node.text}; the core protocol stays host-neutral`);
    }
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

/**
 * Run the boundary over a whole source scan rooted at `src`. `finish` fails when the scan never reached
 * `src/core-protocol/index.ts`, so a scan of the wrong root cannot pass by inspecting nothing.
 */
export function createCoreProtocolBoundary() {
  const violations = [];
  let sawIndex = false;
  return {
    inspect(file, source) {
      if (file === PROTOCOL_INDEX) sawIndex = true;
      violations.push(...coreProtocolBoundaryViolations(file, source));
    },
    finish() {
      if (!sawIndex) {
        return [...violations, `the scan never reached ${PROTOCOL_INDEX}; run the boundary check with src as the root`];
      }
      return violations;
    },
  };
}
