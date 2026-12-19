import assert from "node:assert/strict";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { isBuiltin } from "node:module";
import { tmpdir } from "node:os";
import { dirname, join, relative, resolve } from "node:path";
import { describe, it } from "node:test";
import { fileURLToPath } from "node:url";
import { ts } from "ts-morph";
import { parse } from "yaml";
import {
  DISPOSABLE_SMOKE_ENV,
  assertDisposableSmokeGate,
  assertUninstallDialogReport,
} from "../../scripts/lib/windows-disposable-smoke-gate.mjs";

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "../..");
const WORKFLOW_PATH = join(ROOT, ".github", "workflows", "build-installers.yml");
const NODE_SCRIPT_RE = /\bnode\s+(?:--[a-z0-9-]+(?:=\S+)?\s+)*((?:[\w.-]+\/)*[\w.-]+\.(?:m|c)?js)\b/gu;

function discoverPreInstallNodeEntries(workflowText) {
  const workflow = parse(workflowText);
  const discovered = new Map();
  for (const [jobId, job] of Object.entries(workflow.jobs ?? {})) {
    const steps = job?.steps ?? [];
    const installIndex = steps.findIndex((step) => typeof step?.run === "string" && /\bbun install\b/u.test(step.run));
    if (installIndex === -1) continue;
    for (let index = 0; index < installIndex; index += 1) {
      const step = steps[index];
      if (typeof step?.run !== "string") continue;
      for (const match of step.run.matchAll(NODE_SCRIPT_RE)) {
        const script = match[1];
        if (!discovered.has(script)) {
          discovered.set(script, { jobId, stepName: step.name ?? `step ${index + 1}`, script });
        }
      }
    }
  }
  return [...discovered.values()];
}

function collectModuleSpecifiers(filePath, text) {
  const source = ts.createSourceFile(filePath, text, ts.ScriptTarget.Latest, true);
  const specifiers = [];
  const visit = (node) => {
    if (ts.isImportDeclaration(node) && ts.isStringLiteral(node.moduleSpecifier)) {
      specifiers.push({ kind: "import", specifier: node.moduleSpecifier.text });
    } else if (ts.isExportDeclaration(node) && node.moduleSpecifier && ts.isStringLiteral(node.moduleSpecifier)) {
      specifiers.push({ kind: "export", specifier: node.moduleSpecifier.text });
    } else if (ts.isCallExpression(node)) {
      const isDynamicImport = node.expression.kind === ts.SyntaxKind.ImportKeyword;
      const isRequire = ts.isIdentifier(node.expression) && node.expression.text === "require";
      if (isDynamicImport || isRequire) {
        const [first] = node.arguments;
        if (first && ts.isStringLiteralLike(first)) {
          specifiers.push({ kind: isDynamicImport ? "dynamic-import" : "require", specifier: first.text });
        } else {
          specifiers.push({ kind: isDynamicImport ? "dynamic-import" : "require", specifier: "<non-literal>" });
        }
      }
    }
    ts.forEachChild(node, visit);
  };
  visit(source);
  return specifiers;
}

function walkImportGraph(entryFile, rootDir) {
  const visited = new Set();
  const violations = [];
  const rootPrefix = `${resolve(rootDir).toLowerCase()}`;

  const visitFile = (absolutePath) => {
    const normalized = resolve(absolutePath);
    if (visited.has(normalized)) return;
    visited.add(normalized);
    if (!existsSync(normalized)) {
      violations.push(`missing module: ${relative(rootDir, normalized)}`);
      return;
    }
    const text = readFileSync(normalized, "utf8");
    const relFrom = relative(rootDir, normalized).replaceAll("\\", "/");
    for (const { kind, specifier } of collectModuleSpecifiers(normalized, text)) {
      if (specifier.startsWith("node:") && isBuiltin(specifier)) continue;
      if (specifier.startsWith("./") || specifier.startsWith("../")) {
        const target = resolve(dirname(normalized), specifier);
        const relTarget = relative(rootDir, target).replaceAll("\\", "/");
        if (!target.toLowerCase().startsWith(rootPrefix) || relTarget.split("/").includes("node_modules")) {
          violations.push(`${relFrom}: ${kind} escapes repo or touches node_modules: ${specifier}`);
          continue;
        }
        visitFile(target);
        continue;
      }
      if (!specifier.startsWith("node:") && isBuiltin(specifier)) {
        violations.push(`${relFrom}: ${kind} uses bare builtin "${specifier}" (use the node: prefix)`);
        continue;
      }
      violations.push(`${relFrom}: ${kind} uses bare or non-node: specifier "${specifier}"`);
    }
  };

  visitFile(entryFile);
  return { visited: [...visited], violations };
}

describe("pre-install workflow probes and scripts", () => {
  it("resolves every pre-install script in build-installers.yml without node_modules", () => {
    const entries = discoverPreInstallNodeEntries(readFileSync(WORKFLOW_PATH, "utf8"));
    const probeScripts = new Set(
      entries.map(({ script }) => script).filter((script) => script.startsWith("test/scripts/probes/")),
    );
    assert.ok(
      probeScripts.size > 0,
      `expected pre-install probes in build-installers.yml, got ${JSON.stringify(entries)}`,
    );
    for (const expectedProbe of [
      "test/scripts/probes/windows-owner-flow.mjs",
      "test/scripts/probes/windows-uninstall-dialogs.mjs",
    ]) {
      assert.ok(
        probeScripts.has(expectedProbe),
        `expected ${expectedProbe} in discovered pre-install probes: ${JSON.stringify([...probeScripts])}`,
      );
    }

    for (const { jobId, stepName, script } of entries) {
      const { visited, violations } = walkImportGraph(join(ROOT, script), ROOT);
      assert.ok(visited.length >= 1, `${jobId} / ${stepName}: ${script} was not walked`);
      assert.deepEqual(
        violations,
        [],
        `${jobId} / ${stepName} (${script}) must run before bun install without npm dependencies`,
      );
    }
  });

  it("rejects bare package imports reached transitively through relative modules", (t) => {
    const dir = mkdtempSync(join(tmpdir(), "ave-preinstall-graph-"));
    t.after(() => rmSync(dir, { recursive: true, force: true }));
    const entry = join(dir, "probe.mjs");
    const helper = join(dir, "helper.mjs");
    writeFileSync(entry, 'import { run } from "./helper.mjs";\nrun();\n');
    writeFileSync(helper, 'import { parse } from "yaml";\nexport async function run() { await import("@electron/asar"); return parse("a: 1"); }\n');
    const { violations } = walkImportGraph(entry, dir);
    assert.equal(violations.length, 2);
    assert.match(violations[0], /helper\.mjs: import uses bare or non-node: specifier "yaml"/u);
    assert.match(violations[1], /helper\.mjs: dynamic-import uses bare or non-node: specifier "@electron\/asar"/u);
  });

  it("reports bare Node built-ins with a node: prefix hint", (t) => {
    const dir = mkdtempSync(join(tmpdir(), "ave-preinstall-builtin-"));
    t.after(() => rmSync(dir, { recursive: true, force: true }));
    const entry = join(dir, "probe.mjs");
    writeFileSync(entry, 'import fs from "fs";\nimport { join } from "node:path";\nexport { fs, join };\n');
    const { violations } = walkImportGraph(entry, dir);
    assert.equal(violations.length, 1);
    assert.match(violations[0], /probe\.mjs: import uses bare builtin "fs" \(use the node: prefix\)/u);
  });

  it("exposes disposable gate and dialog report validation from the dependency-free module", () => {
    const gateSource = readFileSync(join(ROOT, "scripts/lib/windows-disposable-smoke-gate.mjs"), "utf8");
    const smokeSource = readFileSync(join(ROOT, "scripts/smoke-windows-nsis-installer.mjs"), "utf8");
    assert.ok(gateSource.includes('"AVE_ALLOW_DISPOSABLE_WINDOWS_INSTALLER_SMOKE"'));
    assert.ok(smokeSource.includes("./lib/windows-disposable-smoke-gate.mjs"));
    assert.ok(smokeSource.includes("assertDisposableSmokeGate()"));
    const validEnv = { [DISPOSABLE_SMOKE_ENV]: "1", GITHUB_ACTIONS: "true", RUNNER_OS: "Windows" };
    assert.doesNotThrow(() => assertDisposableSmokeGate(validEnv));
    assert.throws(() => assertDisposableSmokeGate({ ...validEnv, [DISPOSABLE_SMOKE_ENV]: undefined }), /=1 is required/u);
    assert.throws(() => assertDisposableSmokeGate({ ...validEnv, RUNNER_OS: "Linux" }), /requires RUNNER_OS=Windows/u);
    assert.doesNotThrow(() =>
      assertUninstallDialogReport({ dialogs: [{ kind: "confirmation", visible: true, topmost: true }] }, { gui: true }),
    );
    assert.throws(
      () => assertUninstallDialogReport({ dialogs: [{ kind: "data", visible: true, topmost: true }] }, { gui: true }),
      /unexpected data prompt/u,
    );
  });
});
