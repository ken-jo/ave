import assert from "node:assert/strict";
import { globSync, readFileSync } from "node:fs";
import { resolve } from "node:path";
import { isCallExpression, isExportDeclaration, isExternalModuleReference, isIdentifier, isImportDeclaration, isImportEqualsDeclaration, isImportSpecifier, isNamedImports, isNamespaceImport, isObjectLiteralExpression, isPropertyAccessExpression, isPropertyAssignment, isQualifiedName, isStringLiteral, SyntaxKind } from "typescript/unstable/ast";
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
  ["feature-namespace.js", new Set(["openFeatureNamespace", "prepareAuthorityFileDirectory", "quarantineAuthorityJson", "readJsonFileOrEmpty", "writeAuthorityFileAtomicAtPath", "writeAuthorityFileAtomicAtPathIf"])],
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

function declaresAuthority(source) {
  const namespaceOpeners = new Set();
  const namespaceModules = new Set();
  for (const statement of source.statements) {
    if (!isImportDeclaration(statement) || !isStringLiteral(statement.moduleSpecifier)) continue;
    const clause = statement.importClause;
    if (!clause || clause.isTypeOnly || !clause.namedBindings) continue;
    const binding = clause.namedBindings;
    const module = statement.moduleSpecifier.text.split("/").at(-1);
    if (module === "ave-home-authority.js" && isNamespaceImport(binding)) return true;
    if (module === "feature-namespace.js" && isNamespaceImport(binding)) {
      namespaceModules.add(binding.name.text);
    }
    if (!isNamedImports(binding)) continue;
    for (const item of binding.elements) {
      if (item.isTypeOnly) continue;
      const name = (item.propertyName ?? item.name).text;
      if (module === "feature-namespace.js" && name === "openFeatureNamespace") namespaceOpeners.add(item.name.text);
      if ((module === "feature-namespace.js" && /^(?:write|prepare|quarantine)Authority/u.test(name))
        || (module === "ave-home-authority.js" && /^(?:bindAveHome|(?:publish|rename|replace|retry|with|write)AveHome)/u.test(name))
        || (module === "ave-home-trust.js" && /^(?:readAveHomeInputSync|writeAveHomeInput)/u.test(name))) return true;
    }
  }
  function isAuthorityNamespace(node) {
    if (isPropertyAccessExpression(node) && /^(?:write|prepare|quarantine)Authority/u.test(node.name.text)
      && isIdentifier(node.expression) && namespaceModules.has(node.expression.text)) return true;
    if (isCallExpression(node)) {
      const target = node.expression;
      const opensNamespace = (isIdentifier(target) && namespaceOpeners.has(target.text))
        || (isPropertyAccessExpression(target) && target.name.text === "openFeatureNamespace"
          && isIdentifier(target.expression) && namespaceModules.has(target.expression.text));
      const options = node.arguments[2];
      if (opensNamespace && options && isObjectLiteralExpression(options) && options.properties.some((entry) =>
        isPropertyAssignment(entry) && entry.name.text === "role"
        && isStringLiteral(entry.initializer) && entry.initializer.text === "authority")) return true;
    }
    return node.forEachChild((child) => isAuthorityNamespace(child) || undefined);
  }
  return !!isAuthorityNamespace(source);
}

// These adapters implement the checked effects and may depend directly on the OS.
const authorityAdapters = new Set([
  "src/main/storage/feature-namespace.ts",
  "src/main/storage/rewrite-keeping-bytes.ts",
  "src/permissions/approval-persistence-guard.ts",
  "src/plugins/installed-entry-fs.ts",
  "src/plugins/plugin-storage-layout.ts",
  "src/shared/ave-home-authority.ts",
  "src/shared/ave-home-configuration-access.ts",
  "src/shared/ave-home-trust.ts",
]);
const candidates = globSync("src/**/*.{ts,tsx}", { exclude: ["**/__tests__/**", "**/*.test.ts", "**/*.test.tsx"] })
  .map((path) => path.replaceAll("\\", "/"))
  .filter((path) => !authorityAdapters.has(path) && /(?:ave-home-authority|ave-home-trust|feature-namespace)[.]js/u.test(readFileSync(path, "utf8")));
const namedBoundaries = new Set(authorityModules);
const paths = [...new Set([...authorityModules, ...candidates])].sort();
const sources = parseSourceFiles(paths.map((file) => resolve(file)));
for (const file of paths) {
  const source = sources.get(resolve(file));
  assert.ok(source, `Cannot inspect authority module ${file}`);
  if (!namedBoundaries.has(file) && !declaresAuthority(source)) continue;
  for (const violation of violations(source)) {
    console.error(`${file}: import a bound authority writer in place of ${violation}`);
    process.exitCode = 1;
  }
}
