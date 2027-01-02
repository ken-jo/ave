import { contentRemovalViolations } from "./lib/content-removal-gate.mjs";
import { storedReadViolations } from "./lib/stored-read-gate.mjs";
import assert from "node:assert/strict";
import { globSync, readFileSync } from "node:fs";
import { dirname, posix, resolve } from "node:path";
import { isCallExpression, isExportDeclaration, isExternalModuleReference, isIdentifier, isImportDeclaration, isImportEqualsDeclaration, isImportSpecifier, isNamedImports, isObjectLiteralExpression, isPropertyAccessExpression, isPropertyAssignment, isQualifiedName, isStringLiteral, NodeFlags, SyntaxKind } from "typescript/ast";
import { parseSourceFiles, parseSourceTexts } from "./lib/ts7-ast.mjs";

const authorityModules = [
  "src/api/tailnet-controller-receipt-store.ts",
  "src/boot/steps/rationale-host-wiring.ts",
  "src/data/settings-store.ts",
  "src/hooks/hook-discovery.ts",
  "src/hooks/hook-source-controller.ts",
  "src/hooks/hook-trust-commands.ts",
  "src/ipc/domains/marketplace-content.ts",
  "src/ipc/domains/workspace.ts",
  "src/main/plugin-auth-partition-store.ts",
  "src/main/persona-prompt-store.ts",
  "src/main/routines-store.ts",
  "src/main/seed-ave-home-docs.ts",
  "src/main/skill-approvals-store.ts",
  "src/main/tailnet-pairing-share-store.ts",
  "src/main/tailnet-surface-server.ts",
  "src/main/workflow-run-store.ts",
  "src/main/workflow-template-store.ts",
  "src/marketplace/app/mcp-installer.ts",
  "src/marketplace/boot-installs/applied.ts",
  "src/marketplace/content/agent-plugin-data.ts",
  "src/marketplace/content/agent-plugin-hook-runtime.ts",
  "src/marketplace/content/agent-plugin-mcp-runtime.ts",
  "src/marketplace/content/ledger.ts",
  "src/marketplace/content/store.ts",
  "src/marketplace/git/global-config.ts",
  "src/marketplace/migration/run.ts",
  "src/marketplace/resolve/artifact-cache.ts",
  "src/marketplace/service/client.ts",
  "src/marketplace/sources/registry.ts",
  "src/marketplace/sources/sync.ts",
  "src/marketplace/updates/history.ts",
  "src/mcp/mcp-manager.ts",
  "src/memory/skill-memory-pending.ts",
  "src/memory/skill-memory-store.ts",
  "src/permissions/egress-grants.ts",
  "src/permissions/permission-settings-store.ts",
  "src/permissions/permissions-store.ts",
  "src/permissions/policy-store.ts",
  "src/permissions/reviewer/verdict-cache.ts",
  "src/permissions/rules/project-rule-files.ts",
  "src/permissions/user-approval-store.ts",
  "src/plugins/marketplace-update-recovery.ts",
  "src/plugins/marketplace.ts",
  "src/plugins/plugin-artifact-store.ts",
  "src/plugins/plugin-contribution-trust.ts",
  "src/plugins/plugin-contributions.ts",
  "src/plugins/plugin-install-receipt.ts",
  "src/plugins/plugin-removal-transaction.ts",
  "src/plugins/registry.ts",
];
const readOnlyFs = new Set(["accessSync", "closeSync", "constants", "existsSync", "fstatSync", "lstat", "lstatSync", "readFile", "readFileSync", "readdir", "readdirSync", "readlink", "readSync", "realpath", "realpathSync", "stat", "statSync", "watch"]);
const adapterImports = new Map([
  ["atomic-file.js", new Set(["isCommittedAtomicWriteError", "isMissingPathError", "PRIVATE_DIR_MODE", "PRIVATE_FILE_MODE"])],
  ["jsonl-record-file.js", new Set(["parseJsonlLines", "parseJsonlRecords", "serializeJsonlRecords"])],
  ["feature-namespace.js", new Set([
    "fileStamp", "observeStorageNotices", "reportRoutineReadFailure", "storageNoticeBody",
    // None of these writes: a read snapshot, the text of a record, an error, and the fixed place a notice names.
    "SeenFile", "storedJsonText", "DamagedStoreError", "storageNoticeFile",
    // Damage handling binds the lock, each rotation slot and cleanup to the source authority.
    "prepareJsonWrite", "readStoredJson", "removeDamageCopy",
    "openFeatureNamespace", "prepareAuthorityFileDirectory", "quarantineAuthorityJson", "readJsonFileOrEmpty", "writeAuthorityFileAtomicAtPath", "writeAuthorityFileAtomicAtPathIf", "writeNewNamespaceFile"])],
  ["with-file-lock.js", new Set(["createSerialQueue", "FileLockReleaseError", "withInProcessFileQueue"])],
  ["ave-home-trust.js", new Set(["approveAveHomeTrustItems", "assertAveHomeInputWritable", "aveHomeMemoryNoteProvenance", "aveHomeTreeDigest", "AVE_HOME_INPUT_MAX_BYTES", "AveHomeInputSizeLimitError", "AveHomeTrustReviewError", "batchAveHomeInputWrites", "completeAveHomeMemoryNoteReadmission", "evaluateAveHomeTrustAtBootAsync", "finishAveHomeInheritanceScan", "forgetAveHomeInputSync", "getAveHomeTrustReview", "isAveHomeMemoryNoteReadmissionDue", "isAveHomeTrustPendingAtBoot", "isWindowsAveHomeAuthorityPath", "readAveHomeEntrySync", "readAveHomeInput", "readAveHomeInputSync", "readAveHomeTreeDigestSync", "removeAveHomeTrustItem", "repairAveHomeTrustItemAccess", "setAveHomeTrustReviewChangeListener", "writeAveHomeInputFileSync"])],
  ["transient-fs-lock-retry.js", new Set(["retryOnTransientFsLock", "scheduleTransientFsLockRetry", "isTransientFsLockError"])],
  ["windows-native-host.js", new Set()],
  ["windows-configuration-handles.js", new Set()],
  ["module", new Set()],
  ["proper-lockfile", new Set()],
]);

function allowedImports(specifier) {
  const normalized = specifier.replace(/^node:/u, "");
  return /^(?:(?:fs|original-fs)(?:\/promises)?|graceful-fs|fs-extra)$/u.test(normalized)
    ? readOnlyFs
    : adapterImports.get(normalized.split("/").at(-1)?.replace(/\.[cm]?[jt]sx?$/u, ".js"));
}

function isModuleLiteral(node) {
  return node?.kind === SyntaxKind.StringLiteral || node?.kind === SyntaxKind.NoSubstitutionTemplateLiteral;
}

function usesOnlyReads(source, bindingName) {
  let safe = true;
  function visit(node, parent) {
    if (isIdentifier(node) && node.text === bindingName && parent && !isImportSpecifier(parent)) {
      safe &&= (isPropertyAccessExpression(parent) && parent.expression === node && readOnlyFs.has(parent.name.text))
        || (isQualifiedName(parent) && parent.left === node && readOnlyFs.has(parent.right.text));
    }
    if (safe) node.forEachChild((child) => visit(child, node));
  }
  visit(source);
  return safe;
}

function violations(source) {
  const blocked = [];
  function checkNamedImport(specifier, clause) {
    const allowed = allowedImports(specifier);
    if (!allowed || clause?.isTypeOnly) return;
    const named = clause?.namedBindings;
    if (clause?.name || !named || !isNamedImports(named)) {
      blocked.push(specifier);
      return;
    }
    for (const element of named.elements) {
      const name = (element.propertyName ?? element.name).text;
      if (specifier === "node:fs" && name === "promises" && usesOnlyReads(source, element.name.text)) continue;
      if (!element.isTypeOnly && !allowed.has(name)) blocked.push(`${specifier}: ${name}`);
    }
  }
  function checkUnrestrictedImport(specifier) {
    if (!isModuleLiteral(specifier)) blocked.push("unresolved module dependency");
    else if (allowedImports(specifier.text)) blocked.push(specifier.text);
  }
  function visit(node) {
    if (isImportDeclaration(node) && isStringLiteral(node.moduleSpecifier)) {
      checkNamedImport(node.moduleSpecifier.text, node.importClause);
    } else if (isExportDeclaration(node) && !node.isTypeOnly && node.moduleSpecifier) {
      checkUnrestrictedImport(node.moduleSpecifier);
    } else if (isImportEqualsDeclaration(node) && !node.isTypeOnly && isExternalModuleReference(node.moduleReference)) {
      checkUnrestrictedImport(node.moduleReference.expression);
    } else if (isCallExpression(node)) {
      const target = node.expression;
      if (target.kind === SyntaxKind.ImportKeyword
        || (isIdentifier(target) && target.text === "require")
        || (isPropertyAccessExpression(target) && ["require", "getBuiltinModule"].includes(target.name.text))
        || (target.kind === SyntaxKind.ElementAccessExpression && ["require", "getBuiltinModule"].includes(target.argumentExpression.text))) {
        checkUnrestrictedImport(node.arguments[0]);
      }
    }
    node.forEachChild(visit);
  }
  visit(source);
  return blocked;
}

const example = "authority-probe.ts";
const probes = parseSourceTexts(new Map([[example, `
  import { writeFile as persist, stat } from "node:fs/promises";
  import { writeUtf8FileAtomicSync } from "../lib/atomic-file.js";
  import * as native from "../shared/windows-native-host.js";
`]]));
assert.deepEqual(violations(probes.get(example)), [
  "node:fs/promises: writeFile",
  "../lib/atomic-file.js: writeUtf8FileAtomicSync",
  "../shared/windows-native-host.js",
]);

// Every export of a dedicated authority API puts consumers inside the boundary.
const authorityApis = new Set([
  "src/shared/ave-home-authority",
  "src/shared/ave-home-configuration-access",
]);
const mixedApis = ["src/main/storage/feature-namespace", "src/shared/ave-home-trust"];
const mixedExports = new Map(mixedApis.map((path) => {
  const text = readFileSync(new URL(`../${path}.ts`, import.meta.url), "utf8");
  const source = parseSourceTexts(new Map([[`${path}.ts`, text]])).get(`${path}.ts`);
  assert.ok(source, `Cannot inspect exports of ${path}`);
  const exports = new Map();
  for (const statement of source.statements) {
    if (!statement.name || !statement.modifiers?.some((modifier) => modifier.kind === SyntaxKind.ExportKeyword)) continue;
    const declaration = text.slice(statement.pos, statement.name.pos);
    if (declaration.includes("@authorityBoundary")) exports.set(statement.name.text, "authority");
    if (declaration.includes("@authorityNamespace")) exports.set(statement.name.text, "namespace");
  }
  assert.ok(exports.size > 0, `No marked authority exports in ${path}`);
  return [path, exports];
}));

function dependencyPath(file, specifier) {
  if (!isModuleLiteral(specifier)) return undefined;
  if (!specifier.text.startsWith(".")) return undefined;
  return posix.normalize(posix.join(dirname(file).replaceAll("\\", "/"), specifier.text)).replace(/\.[cm]?[jt]sx?$/u, "");
}

function dependencies(file, source) {
  const imports = [];
  const localExports = new Set();
  function add(specifier, exported, names) {
    const path = dependencyPath(file, specifier);
    if (path) imports.push({ path, exported, names });
  }
  function visit(node) {
    if (isImportDeclaration(node)) {
      const clause = node.importClause;
      const bindings = clause?.namedBindings;
      const names = bindings && isNamedImports(bindings)
        ? [...bindings.elements.map((item) => ({ name: (item.propertyName ?? item.name).text, local: item.name.text }))]
        : [];
      if (clause?.name) names.push({ name: "default", local: clause.name.text });
      add(node.moduleSpecifier, false, bindings?.kind === SyntaxKind.NamespaceImport ? undefined : names.length ? names : undefined);
    } else if (isExportDeclaration(node)) {
      const elements = node.exportClause?.kind === SyntaxKind.NamedExports ? node.exportClause.elements : undefined;
      if (node.moduleSpecifier) add(node.moduleSpecifier, true, elements?.map((item) => ({ name: (item.propertyName ?? item.name).text })));
      else for (const item of elements ?? []) localExports.add((item.propertyName ?? item.name).text);
    } else if (isImportEqualsDeclaration(node) && isExternalModuleReference(node.moduleReference)) {
      add(node.moduleReference.expression, node.modifiers?.some((modifier) => modifier.kind === SyntaxKind.ExportKeyword),
        undefined);
    } else if (node.kind === SyntaxKind.ImportType) {
      add(node.argument.literal, false, node.qualifier?.kind === SyntaxKind.Identifier ? [{ name: node.qualifier.text }] : undefined);
    } else if (isCallExpression(node)) {
      const target = node.expression;
      if (target.kind === SyntaxKind.ImportKeyword || (isIdentifier(target) && target.text === "require")
        || (isPropertyAccessExpression(target) && target.name.text === "require")
        || (target.kind === SyntaxKind.ElementAccessExpression && target.argumentExpression.text === "require")) {
        add(node.arguments[0], false);
      }
    }
    node.forEachChild(visit);
  }
  visit(source);
  for (const entry of imports) {
    if (entry.names?.some(({ local }) => localExports.has(local))) entry.exported = true;
  }
  return imports;
}

function onlyOpensOrdinaryNamespace(source, binding) {
  // An ordinary role must be literal. An options object can come from a private
  // file-scope const whose only reference is this call.
  const constants = new Map();
  for (const statement of source.statements) {
    if (statement.kind !== SyntaxKind.VariableStatement ||
      (statement.declarationList.flags & NodeFlags.Const) === 0 ||
      statement.modifiers?.some((modifier) => modifier.kind === SyntaxKind.ExportKeyword)) continue;
    for (const declaration of statement.declarationList.declarations) {
      if (isIdentifier(declaration.name)) constants.set(declaration.name.text, declaration.initializer);
    }
  }
  const identifierUses = new Map();
  function visit(node, parent) {
    if (isIdentifier(node) && parent) {
      const uses = identifierUses.get(node.text) ?? [];
      uses.push({ node, parent });
      identifierUses.set(node.text, uses);
    }
    node.forEachChild((child) => visit(child, node));
  }
  visit(source);
  function unwrap(node) {
    while (node && [SyntaxKind.ParenthesizedExpression, SyntaxKind.AsExpression, SyntaxKind.SatisfiesExpression].includes(node.kind)) {
      node = node.expression;
    }
    return node;
  }
  return (identifierUses.get(binding) ?? []).every(({ node, parent }) => {
    if (isImportSpecifier(parent) || parent.kind === SyntaxKind.TypeQuery) return true;
    if (!isCallExpression(parent) || parent.expression !== node) return false;
    let options = unwrap(parent.arguments[2]);
    if (options && isIdentifier(options)) {
      if (identifierUses.get(options.text)?.length !== 2) return false;
      options = unwrap(constants.get(options.text));
    }
    if (!options || !isObjectLiteralExpression(options) || options.properties.length !== 1) return false;
    const role = options.properties[0];
    if (!isPropertyAssignment(role) || role.name.text !== "role") return false;
    const value = unwrap(role.initializer);
    return value !== undefined && isStringLiteral(value) && value.text === "ordinary";
  });
}

function isAuthorityDependency(entry, source) {
  if (authorityApis.has(entry.path)) return true;
  const exports = mixedExports.get(entry.path);
  if (!exports) return false;
  if (!entry.names) return true;
  return entry.names.some(({ name, local }) => {
    const boundary = exports.get(name);
    return boundary === "authority" || (boundary === "namespace" && (entry.exported || !onlyOpensOrdinaryNamespace(source, local)));
  });
}

// These adapters implement the checked effects and may depend directly on the OS.
const authorityAdapters = new Set([
  "src/marketplace/content/removal.ts",
  "src/main/storage/feature-namespace.ts",
  "src/main/storage/rewrite-keeping-bytes.ts",
  // Lock ownership is established before the Ave home can be sealed.
  "src/main/host-instance-lock.ts",
  "src/permissions/approval-persistence-guard.ts",
  // The holder provisions a system temporary directory outside the Ave home.
  "src/permissions/seatbelt-holder-boot.ts",
  "src/plugins/installed-entry-fs.ts",
  "src/plugins/plugin-storage-layout.ts",
  "src/shared/ave-home-authority.ts",
  "src/shared/ave-home-configuration-access.ts",
  "src/shared/ave-home-configuration.ts",
  "src/shared/ave-home-trust.ts",
]);
const candidates = globSync("src/**/*.{ts,tsx,mts,cts}", { exclude: ["**/__tests__/**", "**/*.test.ts", "**/*.test.tsx"] })
  .map((path) => path.replaceAll("\\", "/"));
// Staging helpers can receive work from the store without importing an authority API.
const namedBoundaries = new Set([...authorityModules, ...candidates.filter((file) => file.startsWith("src/plugins/dependencies/"))]);
const paths = [...new Set([...authorityModules, ...candidates])].sort();
const sources = parseSourceFiles(paths.map((file) => resolve(file)));
const importsByFile = new Map(paths.map((file) => {
  const source = sources.get(resolve(file));
  assert.ok(source, `Cannot inspect module ${file}`);
  return [file, dependencies(file, source)];
}));
// A barrel exposes the checked API even when it has no raw operations of its own.
let changed;
do {
  changed = false;
  for (const [file, imports] of importsByFile) {
    const path = file.replace(/\.[cm]?tsx?$/u, "");
    if (!authorityApis.has(path) && imports.some((entry) => entry.exported && isAuthorityDependency(entry, sources.get(resolve(file))))) {
      authorityApis.add(path);
      changed = true;
    }
  }
} while (changed);
for (const file of paths) {
  const source = sources.get(resolve(file));
  for (const violation of contentRemovalViolations(file, source)) {
    console.error(`${file}: use the content absence proof in place of ${violation}`);
    process.exitCode = 1;
  }
  for (const violation of storedReadViolations(file, source)) {
    console.error(`${file}: use knownMetadata, or keep the result and decide what "cannot be read" does, in place of ${violation}`);
    process.exitCode = 1;
  }
  if (authorityAdapters.has(file)) continue;
  if (!namedBoundaries.has(file) && !importsByFile.get(file).some((entry) => isAuthorityDependency(entry, source))) continue;
  for (const violation of violations(source)) {
    console.error(`${file}: import a bound authority writer in place of ${violation}`);
    process.exitCode = 1;
  }
}
