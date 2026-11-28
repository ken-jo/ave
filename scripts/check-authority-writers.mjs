import assert from "node:assert/strict";
import { resolve } from "node:path";
import { isCallExpression, isExportDeclaration, isExternalModuleReference, isIdentifier, isImportDeclaration, isImportEqualsDeclaration, isImportSpecifier, isNamedImports, isPropertyAccessExpression, isQualifiedName, isStringLiteral, SyntaxKind } from "typescript/unstable/ast";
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
const readOnlyFs = new Set(["accessSync", "closeSync", "constants", "existsSync", "fstatSync", "lstat", "lstatSync", "readFile", "readFileSync", "readdir", "readdirSync", "readlink", "readSync", "realpath", "realpathSync", "stat", "statSync"]);
const adapterImports = new Map([
  ["atomic-file.js", new Set(["isCommittedAtomicWriteError", "isMissingPathError", "PRIVATE_DIR_MODE", "PRIVATE_FILE_MODE"])],
  ["jsonl-record-file.js", new Set(["parseJsonlLines", "parseJsonlRecords", "serializeJsonlRecords"])],
  ["feature-namespace.js", new Set(["openFeatureNamespace", "prepareAuthorityFileDirectory", "readJsonFileOrEmpty", "writeAuthorityFileAtomicAtPath", "writeAuthorityFileAtomicAtPathIf"])],
  ["with-file-lock.js", new Set(["createSerialQueue", "FileLockReleaseError", "withInProcessFileQueue"])],
  ["ave-home-trust.js", new Set(["assertAveHomeInputWritable", "aveHomeTreeDigest", "AVE_HOME_INPUT_MAX_BYTES", "AveHomeInputSizeLimitError", "batchAveHomeInputWritesSync", "forgetAveHomeInputSync", "isWindowsAveHomeAuthorityPath", "readAveHomeEntrySync", "readAveHomeInput", "readAveHomeInputSync", "readAveHomeTreeDigestSync", "writeAveHomeInputFileSync"])],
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
    : adapterImports.get(normalized.split("/").at(-1));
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
    if (!specifier || !isStringLiteral(specifier)) blocked.push("unresolved module dependency");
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
        || (isPropertyAccessExpression(target) && ["require", "getBuiltinModule"].includes(target.name.text))) {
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

const sources = parseSourceFiles(authorityModules.map((file) => resolve(file)));
for (const file of authorityModules) {
  const source = sources.get(resolve(file));
  assert.ok(source, `Cannot inspect authority module ${file}`);
  for (const violation of violations(source)) {
    console.error(`${file}: import a bound authority writer in place of ${violation}`);
    process.exitCode = 1;
  }
}
