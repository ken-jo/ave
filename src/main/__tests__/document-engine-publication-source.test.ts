import { globSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { Project, ts } from "ts-morph";
import { expect, it } from "vitest";

const SRC = fileURLToPath(new URL("../../", import.meta.url));
const OWNER = "main/document-engine-installation.ts";
const IPC = "ipc/domains/document-engine.ts";
const PUBLISHER = "publishDocumentEngineState";

it("keeps synchronous child processes out of the macOS status publisher and private route verifier", () => {
  for (const path of [OWNER, "main/codex-executable-location.ts"]) {
    expect(readFileSync(join(SRC, path), "utf8")).not.toMatch(/\b(?:spawnSync|execFileSync|execSync)\b/u);
  }
});

it("documents the root package update as a correctness race at admission", () => {
  const design = readFileSync(new URL("../../../docs/architecture/document-observation-engine.md", import.meta.url), "utf8");
  expect(design.replace(/\s+/gu, " ")).toMatch(/root-run package manager[^.]*benign correctness race[^.]*final identity check\./u);
});

const STATUS_FIELDS = ["phase", "downloadBytes", "downloadedBytes", "installedBytes"];

function isInstallationState(checker: ts.TypeChecker, type: ts.Type | undefined): boolean {
  return type !== undefined && STATUS_FIELDS.every(name => checker.getPropertyOfType(type, name));
}

const UNKNOWN_PROPERTY = Symbol("unknown property");
type PropertyType = ts.Type | typeof UNKNOWN_PROPERTY | undefined;

function objectAssignArguments(checker: ts.TypeChecker, node: ts.CallExpression): readonly ts.Expression[] | undefined {
  const declaration = checker.getResolvedSignature(node)?.declaration;
  return declaration && ts.isMethodSignature(declaration)
    && ts.isInterfaceDeclaration(declaration.parent) && declaration.parent.name.text === "ObjectConstructor"
    && declaration.name && ts.isIdentifier(declaration.name) && declaration.name.text === "assign" ? node.arguments : undefined;
}

function propertyType(checker: ts.TypeChecker, value: ts.Expression, name: string, seen = new Set<ts.Node>()): PropertyType {
  if (seen.has(value)) return UNKNOWN_PROPERTY;
  seen.add(value);
  if (ts.isParenthesizedExpression(value) || ts.isAsExpression(value) || ts.isTypeAssertionExpression(value)
    || ts.isSatisfiesExpression(value) || ts.isNonNullExpression(value)) {
    return propertyType(checker, value.expression, name, seen);
  }
  if (ts.isObjectLiteralExpression(value)) {
    // Model the last write and preserve literals that would otherwise widen in mutable fields.
    for (const property of [...value.properties].reverse()) {
      if (ts.isSpreadAssignment(property)) {
        const spread = propertyType(checker, property.expression, name, seen);
        if (spread !== undefined) return spread;
        continue;
      }
      const key = ts.isComputedPropertyName(property.name) ? checker.getTypeAtLocation(property.name.expression) : undefined;
      const spelling = ts.isIdentifier(property.name) || ts.isStringLiteralLike(property.name)
        ? property.name.text : key?.isStringLiteral() ? key.value : undefined;
      if (key && spelling === undefined) return UNKNOWN_PROPERTY;
      if (spelling !== name) continue;
      if (ts.isPropertyAssignment(property)) return checker.getTypeAtLocation(property.initializer);
      if (ts.isShorthandPropertyAssignment(property)) return checker.getTypeAtLocation(property.name);
      return UNKNOWN_PROPERTY;
    }
    return undefined;
  }
  if (ts.isCallExpression(value)) {
    const args = objectAssignArguments(checker, value);
    if (args) {
      for (const arg of [...args].reverse()) {
        if (ts.isSpreadElement(arg)) return UNKNOWN_PROPERTY;
        const property = propertyType(checker, arg, name, seen);
        if (property !== undefined) return property;
      }
      return undefined;
    }
  }
  const type = checker.getTypeAtLocation(value);
  const property = checker.getPropertyOfType(type, name);
  // Resolve const aliases even when a structural annotation hides fields on the value being copied.
  if (ts.isIdentifier(value) || ts.isPropertyAccessExpression(value)) {
    const symbol = checker.getSymbolAtLocation(value);
    const resolved = symbol && (symbol.flags & ts.SymbolFlags.Alias ? checker.getAliasedSymbol(symbol) : symbol);
    const declaration = resolved?.valueDeclaration;
    if (declaration && ts.isVariableDeclaration(declaration) && declaration.initializer
      && (declaration.parent.flags & ts.NodeFlags.Const) !== 0) {
      return propertyType(checker, declaration.initializer, name, seen);
    }
  }
  if (property) return checker.getTypeOfSymbolAtLocation(property, value);
  if (type.flags & (ts.TypeFlags.Any | ts.TypeFlags.Unknown | ts.TypeFlags.NonPrimitive)
    || checker.getIndexTypeOfType(type, ts.IndexKind.String)) return UNKNOWN_PROPERTY;
  return undefined;
}

function everyValue(type: PropertyType, accepts: (value: string) => boolean): boolean {
  if (type === undefined) return true;
  if (type === UNKNOWN_PROPERTY) return false;
  const values = type.isUnion() ? type.types : [type];
  return values.every(value => (value.flags & (ts.TypeFlags.Never | ts.TypeFlags.Undefined)) !== 0
    || value.isStringLiteral() && accepts(value.value));
}

function findPublicationViolations(checker: ts.TypeChecker, path: string, source: ts.SourceFile) {
  const violations: string[] = [];
  const publications: string[] = [];
  const record = (node: ts.Node): void => {
    violations.push(`${path}:${source.getLineAndCharacterOfPosition(node.getStart(source)).line + 1}`);
  };
  function visit(node: ts.Node, insidePublisher = false, insideIpcResponse = false): void {
    const guarded = insidePublisher || (path === OWNER && ts.isFunctionDeclaration(node) && node.name?.text === PUBLISHER);
    const assign = ts.isCallExpression(node) ? objectAssignArguments(checker, node) : undefined;
    if (ts.isObjectLiteralExpression(node) || ts.isCallExpression(node) && assign) {
      const type = checker.getTypeAtLocation(node);
      const ipcFields = insideIpcResponse && ["phase", "version"].some(name => checker.getPropertyOfType(type, name));
      const assignsState = assign?.some(arg => isInstallationState(checker, checker.getTypeAtLocation(arg)));
      if (ipcFields || assignsState || isInstallationState(checker, type) || isInstallationState(checker, checker.getContextualType(node))) {
        const phase = propertyType(checker, node, "phase");
        const version = propertyType(checker, node, "version");
        const buildsReady = !everyValue(phase, value => value !== "ready");
        const compatibility = path === OWNER && phase !== UNKNOWN_PROPERTY && phase?.isStringLiteral() && phase.value === "unsupported";
        const emitsVersion = !everyValue(version, value => value === "" || compatibility === true && value === "26.8.1");
        if (buildsReady) publications.push(path);
        if (!guarded && (buildsReady || emitsVersion)) record(node);
      }
    }
    if (path.startsWith("ipc/") && ts.isIdentifier(node)) {
      const symbol = checker.getSymbolAtLocation(node);
      const resolved = symbol && (symbol.flags & ts.SymbolFlags.Alias ? checker.getAliasedSymbol(symbol) : symbol);
      if (resolved?.name === "getDocumentEngineInstallationState") record(node);
    }
    const firstArgument = ts.isCallExpression(node) ? node.arguments[0] : undefined;
    const channel = firstArgument ? checker.getTypeAtLocation(firstArgument) : undefined;
    const documentEngineIpc = channel?.isStringLiteral() === true && channel.value.startsWith("ave:document-engine:");
    ts.forEachChild(node, child => visit(child, guarded, insideIpcResponse || documentEngineIpc));
  }
  visit(source);
  return { violations, publications };
}

it("builds ready status and emits the admitted version only at the publication chokepoint", () => {
  const project = new Project({
    tsConfigFilePath: join(SRC, "../tsconfig.json"),
    skipAddingFilesFromTsConfig: true,
  });
  const files = globSync("**/*.{ts,tsx}", { cwd: SRC, exclude: ["**/__tests__/**"] });
  const sources = files.map(file => ({
    path: file.replaceAll("\\", "/"), source: project.addSourceFileAtPath(join(SRC, file)),
  }));
  const checker = project.getTypeChecker().compilerObject;
  const results = sources.map(({ path, source }) => findPublicationViolations(checker, path, source.compilerNode));
  expect(results.flatMap(result => result.violations)).toEqual([]);
  expect(results.flatMap(result => result.publications)).toEqual([OWNER]);
}, 30_000);

const MUTATION_TYPES = `
import type { DocumentEngineInstallationState } from "../shared/document-engine.js";
import type { DocumentEngineStatusResult } from "../shared/document-engine-api.js";
declare const state: DocumentEngineInstallationState;
`;

const ABSENT = '{ phase: "absent", version: "", downloadBytes: 1, downloadedBytes: 0, installedBytes: 1 }';
const ALIASED_PATCH = 'const fields = { phase: "ready", version: "24.2" }; export const alias: object = fields;';

it.each([
  ["a new module with a literal ready phase", "main/forged-installation.ts",
    'export const forge = (): DocumentEngineInstallationState => ({ ...state, phase: "ready" });'],
  ["an IPC response with a shorthand phase", IPC,
    'const phase = "ready" as const; export const status = (): DocumentEngineStatusResult => ({ ok: true, state: { ...state, phase } });'],
  ["a typed module with a version override", "main/forged-installation.ts",
    'export const forge = (): DocumentEngineInstallationState => ({ ...state, version: "24.2" });'],
  ["a typed module with a shorthand phase and a version override", "main/forged-installation.ts",
    'const phase = "ready" as const; export const forge = (): DocumentEngineInstallationState => ({ ...state, phase, version: "24.2" });'],
  ["a new module with a shorthand version", "main/forged-installation.ts",
    'const version = "24.2"; export const forge = (): DocumentEngineInstallationState => ({ ...state, phase: "absent", version });'],
  ["an IPC response that synthesizes state with a spread", IPC,
    'const patch = { phase: "ready", version: "24.2" } as const; export const status = (): DocumentEngineStatusResult => ({ ok: true, state: { ...state, ...patch } });'],
  ["a spread that injects a version into absent state", "main/forged-installation.ts",
    'const patch = { version: "24.2" } as const; export const forge = (): DocumentEngineInstallationState => ({ ...state, phase: "absent", ...patch });'],
  ["a partial IPC response registered outside the IPC module", "main/forged-installation.ts",
    'const phase = "ready" as const; declare const ipcMain: { handle(channel: string, handler: () => unknown): void }; ipcMain.handle("ave:document-engine:status", () => ({ ok: true, phase }));'],
  ["a new module with an inferred ready state", "main/forged-installation.ts",
    'export const forge = () => ({ phase: "ready", version: "", downloadBytes: 1, downloadedBytes: 1, installedBytes: 1 });'],
  ["a spread of a state that may be ready", "main/forged-installation.ts",
    'export const forge = (): DocumentEngineInstallationState => ({ ...state });'],
  ["an untyped spread in a typed status", "main/forged-installation.ts",
    'declare const patch: any; export const forge = (): DocumentEngineInstallationState => ({ ...state, ...patch });'],
  ["the cross-module opaque spread in a typed IPC response", IPC,
    `import { alias } from "../../main/patch.js";
    export const status = (): DocumentEngineStatusResult => ({ ok: true, state: { ${ABSENT.slice(1, -1)}, ...alias } });`],
  ["a typed state assembled with Object.assign", "main/forged-installation.ts",
    `import { alias } from "./patch.js";
    export const forge = (): DocumentEngineInstallationState => Object.assign(${ABSENT} as const, alias);`],
  ["a typed IPC response that mutates its state through an aliased Object.assign", IPC,
    `import { alias } from "../../main/patch.js";
    const assign = Object.assign;
    export const status = (): DocumentEngineStatusResult => {
      const state: DocumentEngineInstallationState = ${ABSENT};
      assign(state, alias);
      return { ok: true, state };
    };`],
  ["an opaque aliased patch spread into a typed emit", "main/forged-installation.ts",
    `import { alias } from "./patch.js";
    declare function emit(value: DocumentEngineInstallationState): void;
    emit({ ${ABSENT.slice(1, -1)}, ...alias });`],
])("rejects %s", (_description, path, mutation) => {
  const project = new Project({ useInMemoryFileSystem: true, compilerOptions: { strict: true, target: ts.ScriptTarget.ES2022 } });
  for (const file of ["shared/document-engine.ts", "shared/document-engine-api.ts"]) {
    project.createSourceFile(`/${file}`, readFileSync(join(SRC, file), "utf8"));
  }
  project.createSourceFile("/main/patch.ts", ALIASED_PATCH);
  const imports = path === IPC ? MUTATION_TYPES.replaceAll("../shared/", "../../shared/") : MUTATION_TYPES;
  const source = project.createSourceFile(`/${path}`, imports + mutation);
  expect(project.getPreEmitDiagnostics().map(diagnostic => diagnostic.getMessageText())).toEqual([]);
  expect(findPublicationViolations(project.getTypeChecker().compilerObject, path, source.compilerNode).violations).not.toHaveLength(0);
});
