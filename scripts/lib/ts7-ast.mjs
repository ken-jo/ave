// Use the native compiler service for parsing; the AST module has visitors but no text parser.
import { API } from "typescript/sync";
import { createFileSystem } from "typescript/fs";
import { existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { resolve } from "node:path";

function toWirePath(path) {
  return String(path).split("\\").join("/");
}

// A single-project snapshot needs no per-file default-project query.
function projectForFile(snapshot, projects, wirePath) {
  if (projects.length === 1) return projects[0];
  return snapshot.getDefaultProjectForFile(wirePath) ?? projects.find((candidate) => candidate.program.getSourceFile(wirePath));
}

// Parse disk files in one compiler session and preserve caller path spellings as result keys.
// Files are parsed one by one: a snapshot would also build programs, which these syntax checks never read.
// Missing files are omitted.
export function parseSourceFiles(paths) {
  const sourceFiles = new Map();
  if (paths.length === 0) return sourceFiles;

  const api = new API({});
  try {
    for (const path of paths) {
      if (existsSync(path)) sourceFiles.set(path, api.createSourceFileFromFile(toWirePath(path)).sourceFile);
    }
  } finally {
    api.close();
  }
  return sourceFiles;
}

// Parse supplied bytes in one isolated virtual filesystem; omit syntax errors.
export function parseSourceTexts(texts) {
  return withParsedSourceTexts(texts, (sources) => sources);
}

// Binding queries must finish before the callback returns and the compiler session closes.
// Only sole declaring nodes are proven; import aliases retain their local declaration.
export function withParsedSourceTexts(texts, inspect) {
  const sourceFiles = new Map();
  if (texts.size === 0) return inspect(sourceFiles, () => new Map());
  const wireByInput = new Map([...texts.keys()].map((path) => {
    const wirePath = toWirePath(resolve(tmpdir(), "ave-source-inputs", path));
    // Account for compiler path canonicalization on case-insensitive hosts.
    return [path, process.platform === "win32" ? wirePath.toLowerCase() : wirePath];
  }));
  // Refuse distinct inputs that collide in the virtual tree.
  if (new Set(wireByInput.values()).size !== texts.size) return inspect(sourceFiles, () => new Map());
  const fileSystem = createFileSystem([...texts].map(([path, text]) => [wireByInput.get(path), text]));
  const api = new API({});
  try {
    const snapshot = api.createSnapshot({ fileSystem, openFiles: [...wireByInput.values()] });
    const projects = snapshot.getProjects();
    const projectsByInput = new Map();
    for (const [input, wirePath] of wireByInput) {
      const project = projectForFile(snapshot, projects, wirePath);
      const sourceFile = project?.program.getSourceFile(wirePath);
      if (sourceFile && project.program.getSyntacticDiagnostics(wirePath).length === 0) {
        sourceFiles.set(input, sourceFile);
        projectsByInput.set(input, project);
      }
    }
    return inspect(sourceFiles, (path, identifiers) => {
      const project = projectsByInput.get(path);
      if (!project) throw new Error("Source binding context is unavailable");
      const symbols = identifiers.length > 0 ? project.checker.getSymbolAtLocation(identifiers) : [];
      if (symbols.length !== identifiers.length) throw new Error("Source binding resolution is incomplete");
      return new Map(identifiers.map((identifier, index) => [identifier,
        symbols[index]?.declarations.length === 1 ? symbols[index].declarations[0].resolve(project) : undefined]));
    });
  } finally {
    api.close();
  }
}
