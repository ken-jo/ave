import { globSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { Project, ts } from "ts-morph";
import { expect, it } from "vitest";

const SRC = fileURLToPath(new URL("../../", import.meta.url));
const OWNER = "main/document-engine-installation.ts";
const IPC = "ipc/domains/document-engine.ts";
const PUBLISHER = "publishDocumentEngineState";

it("documents the root package update as a correctness race at admission", () => {
  const design = readFileSync(new URL("../../../docs/architecture/document-observation-engine.md", import.meta.url), "utf8");
  expect(design.replace(/\s+/gu, " ")).toMatch(/root-run package manager[^.]*benign correctness race[^.]*final identity check\./u);
});

const STATUS_FIELDS = ["phase", "downloadBytes", "downloadedBytes", "installedBytes"];

function isInstallationState(checker: ts.TypeChecker, type: ts.Type | undefined): boolean {
  return type !== undefined && STATUS_FIELDS.every(name => checker.getPropertyOfType(type, name));
}

function propertyType(checker: ts.TypeChecker, object: ts.ObjectLiteralExpression, type: ts.Type, name: string): ts.Type | undefined {
  // The checker resolves spreads in order. Check a final direct assignment at its initializer so widening of
  // an inferred object's mutable fields does not turn a literal non-ready state into an unknown one.
  for (const property of [...object.properties].reverse()) {
    if (ts.isSpreadAssignment(property)) {
      const spread = checker.getTypeAtLocation(property.expression);
      if (spread.flags & ts.TypeFlags.Any) return spread;
      if (checker.getPropertyOfType(spread, name)) break;
    } else if (property.name) {
      const key = ts.isComputedPropertyName(property.name) ? checker.getTypeAtLocation(property.name.expression) : undefined;
      const spelling = ts.isIdentifier(property.name) || ts.isStringLiteralLike(property.name)
        ? property.name.text : key?.isStringLiteral() ? key.value : undefined;
      if (spelling !== name) continue;
      if (ts.isPropertyAssignment(property)) return checker.getTypeAtLocation(property.initializer);
      break;
    }
  }
  const property = checker.getPropertyOfType(type, name);
  return property && checker.getTypeOfSymbolAtLocation(property, object);
}

function everyValue(type: ts.Type | undefined, accepts: (value: string) => boolean): boolean {
  if (!type) return true;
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
  function visit(node: ts.Node, insidePublisher = false): void {
    const guarded = insidePublisher || (path === OWNER && ts.isFunctionDeclaration(node) && node.name?.text === PUBLISHER);
    if (ts.isObjectLiteralExpression(node) && node.properties.some(property => ts.isSpreadAssignment(property)
      || property.name && (!ts.isIdentifier(property.name) || ["phase", "version"].includes(property.name.text)))) {
      const type = checker.getTypeAtLocation(node);
      const ipcFields = path === IPC && ["phase", "version"].some(name => checker.getPropertyOfType(type, name));
      if (ipcFields || isInstallationState(checker, type) || isInstallationState(checker, checker.getContextualType(node))) {
        const phase = propertyType(checker, node, type, "phase");
        const version = propertyType(checker, node, type, "version");
        const buildsReady = !everyValue(phase, value => value !== "ready");
        const compatibility = path === OWNER && phase?.isStringLiteral() && phase.value === "unsupported";
        const emitsVersion = !everyValue(version, value => value === "" || compatibility === true && value === "26.8.1");
        if (buildsReady) publications.push(path);
        if (!guarded && (buildsReady || emitsVersion)) record(node);
      }
    }
    if (path === IPC && ts.isIdentifier(node) && node.text === "getDocumentEngineInstallationState") record(node);
    ts.forEachChild(node, child => visit(child, guarded));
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
  ["a direct IPC response with a shorthand phase", IPC,
    'const phase = "ready" as const; export const status = () => ({ ok: true, phase });'],
  ["a new module with an inferred ready state", "main/forged-installation.ts",
    'export const forge = () => ({ phase: "ready", version: "", downloadBytes: 1, downloadedBytes: 1, installedBytes: 1 });'],
  ["a spread of a state that may be ready", "main/forged-installation.ts",
    'export const forge = (): DocumentEngineInstallationState => ({ ...state });'],
  ["an untyped spread in a typed status", "main/forged-installation.ts",
    'declare const patch: any; export const forge = (): DocumentEngineInstallationState => ({ ...state, ...patch });'],
])("rejects %s", (_description, path, mutation) => {
  const project = new Project({ useInMemoryFileSystem: true, compilerOptions: { strict: true } });
  for (const file of ["shared/document-engine.ts", "shared/document-engine-api.ts"]) {
    project.createSourceFile(`/${file}`, readFileSync(join(SRC, file), "utf8"));
  }
  const imports = path === IPC ? MUTATION_TYPES.replaceAll("../shared/", "../../shared/") : MUTATION_TYPES;
  const source = project.createSourceFile(`/${path}`, imports + mutation);
  expect(findPublicationViolations(project.getTypeChecker().compilerObject, path, source.compilerNode).violations).not.toHaveLength(0);
});
