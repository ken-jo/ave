import assert from "node:assert/strict";
import { resolve } from "node:path";
import { isIdentifier, isImportDeclaration, isImportSpecifier, isNamedImports, isPropertyAccessExpression, isQualifiedName, isStringLiteral } from "typescript/unstable/ast";
import { parseSourceFiles, parseSourceTexts } from "./lib/ts7-ast.mjs";

const authorityModules = [
  "src/data/settings-store.ts",
  "src/hooks/hook-source-controller.ts",
  "src/hooks/hook-trust-commands.ts",
  "src/ipc/domains/workspace.ts",
  "src/marketplace/app/mcp-installer.ts",
  "src/marketplace/content/ledger.ts",
  "src/marketplace/content/store.ts",
  "src/marketplace/sources/registry.ts",
  "src/marketplace/sources/sync.ts",
  "src/mcp/mcp-manager.ts",
  "src/permissions/permission-settings-store.ts",
  "src/permissions/policy-store.ts",
  "src/plugins/plugin-artifact-store.ts",
];
const readOnlyFs = new Set(["existsSync", "lstat", "readFile", "readFileSync", "readdir", "readdirSync", "readlink", "realpath", "realpathSync", "stat", "statSync"]);
const adapterImports = new Map([
  ["atomic-file.js", new Set(["isCommittedAtomicWriteError", "isMissingPathError"])],
  ["feature-namespace.js", new Set(["writeAuthorityFileAtomicAtPath"])],
  ["windows-native-host.js", new Set()],
  ["windows-configuration-handles.js", new Set()],
]);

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
  for (const statement of source.statements) {
    if (!isImportDeclaration(statement) || !isStringLiteral(statement.moduleSpecifier)) continue;
    const specifier = statement.moduleSpecifier.text;
    const clause = statement.importClause;
    if (clause?.isTypeOnly) continue;
    const allowed = /^(?:node:)?fs(?:\/promises)?$/.test(specifier)
      ? readOnlyFs
      : adapterImports.get(specifier.split("/").at(-1));
    if (!allowed) continue;
    const named = clause?.namedBindings;
    if (clause?.name || !named || !isNamedImports(named)) {
      blocked.push(specifier);
      continue;
    }
    for (const element of named.elements) {
      const name = (element.propertyName ?? element.name).text;
      if (specifier === "node:fs" && name === "promises" && usesOnlyReads(source, element.name.text)) continue;
      if (!element.isTypeOnly && !allowed.has(name)) blocked.push(`${specifier}: ${name}`);
    }
  }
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
