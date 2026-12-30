import { isCallExpression, isIdentifier, isImportSpecifier, isObjectLiteralExpression, isPropertyAccessExpression, isPropertyAssignment, isStringLiteral, SyntaxKind } from "typescript/ast";

const PRIMITIVE = "src/marketplace/content/removal.ts";
const GUARDED = new Set([
  "src/data/settings-store.ts",
  "src/ipc/domains/git-marketplace.ts",
  "src/ipc/domains/marketplace-content.ts",
  "src/boot.ts",
  "src/boot/services.ts",
  "src/boot/steps/marketplace-setup.ts",
]);
const REMOVE = new Set([
  "rm", "rmSync", "rmdir", "rmdirSync", "unlink", "unlinkSync", "rename", "renameSync",
  "renameAveHomeDirectory", "renameDirectory", "renameDirectoryOnce", "renameDirectorySyncOnce", "retryAveHomeRename", "removePluginTreeNowOrAtBoot",
]);
const WRITE = new Set(["writeFile", "writeFileSync"]);
const LEDGER_WRITERS = new Set([
  "writeAuthorityFileAtomicAtPath", "writeAuthorityFileAtomicAtPathIf", "writeAveHomeAuthorityFile",
  "writeAveHomeAuthorityFileAtPath", "replaceAveHomeAuthorityFileIf", "replaceAveHomeAuthorityFileIfAsync", "writeFileAtomicAtPath",
]);

function name(node) {
  return node && (isIdentifier(node) || isStringLiteral(node) ? node.text : undefined);
}

function exclusive(call) {
  const options = call.arguments[2];
  if (!options || !isObjectLiteralExpression(options)) return false;
  return options.properties.length > 0 && options.properties.every(isPropertyAssignment)
    && options.properties.filter((property) => name(property.name) === "flag").length === 1
    && options.properties.some((property) => name(property.name) === "flag" && isStringLiteral(property.initializer) && property.initializer.text === "wx");
}

function propertyName(node) {
  if (isPropertyAccessExpression(node)) return node.name.text;
  if (node.kind === SyntaxKind.ElementAccessExpression) return name(node.argumentExpression);
}

function mentionsLedger(node) {
  if (!node) return false;
  if (name(node)?.includes("ledger.json")) return true;
  let found = false;
  node.forEachChild((child) => { found ||= mentionsLedger(child); });
  return found;
}

function knownDomainRemoval(file, receiver) {
  return file === "src/marketplace/content/store.ts" && propertyName(receiver) === "ledger"
    || file === "src/marketplace/sources/sync.ts" && propertyName(receiver) === "registry";
}

export function contentRemovalViolations(file, source) {
  if (file === PRIMITIVE || !file.startsWith("src/marketplace/") && !GUARDED.has(file)) return [];
  const violations = new Set();
  const writes = new Set(WRITE);
  const ledgerWriters = new Set(LEDGER_WRITERS);
  for (const statement of source.statements) {
    const bindings = statement.importClause?.namedBindings;
    for (const item of bindings?.elements ?? []) {
      const imported = name(item.propertyName ?? item.name);
      if (WRITE.has(imported)) writes.add(item.name.text);
      if (LEDGER_WRITERS.has(imported)) ledgerWriters.add(item.name.text);
    }
  }
  function visit(node, parent) {
    const member = propertyName(node);
    if (member && (REMOVE.has(member) || member === "remove" && !knownDomainRemoval(file, node.expression))) {
      violations.add(member);
    }
    if (isImportSpecifier(node) || node.kind === SyntaxKind.BindingElement) {
      const imported = name(node.propertyName ?? node.name);
      if (REMOVE.has(imported) || imported === "remove" || node.kind === SyntaxKind.BindingElement && WRITE.has(imported)) violations.add(imported);
    }
    if (isCallExpression(node)) {
      const target = name(node.expression) ?? propertyName(node.expression);
      if (REMOVE.has(target)) violations.add(target);
      if (writes.has(target) && !exclusive(node)) violations.add(target);
      if (ledgerWriters.has(target) && (file === "src/marketplace/content/ledger.ts"
        || mentionsLedger(node.arguments[0]))) {
        violations.add(target);
      }
    }
    if (member && WRITE.has(member) && (!isCallExpression(parent) || parent.expression !== node)) violations.add(member);
    node.forEachChild((child) => visit(child, node));
  }
  visit(source);
  return [...violations];
}
