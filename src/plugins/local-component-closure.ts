import { posix } from "node:path";
import type { PayloadFile } from "./contribution-approval-digest.js";

// Recognize a closed subset of literal Node entry points. Other launchers,
// preload flags, environment overrides and dynamic programs need whole-tree review.
const NODE_ENTRY = /^(?:node|node\.exe)$/u;
const TOKENS = /\s+|(?:\/\/[^\n]*|\/\*[\s\S]*?\*\/)|"(?:[^"\\\r\n])*"|'(?:[^'\\\r\n])*'|[A-Za-z_$][\w$]*|\d+|[.,:;={}()]/gyu;
const OUTPUT_CALL = /^(?:process\.stdout\.write|console\.log|JSON\.stringify)\(/u;
const IMPORT_LITERAL = /^import\s+(?:(?<binding>[A-Za-z_$][\w$]*)\s+from\s+)?(?<quote>["'])(?<target>\.{1,2}\/[^"'\\]+)\k<quote>/u;
const REQUIRE_LITERAL = /^require\((["'])(\.{1,2}\/[^"'\\]+)\1\)/u;

export function localComponentClosure(
  argv: readonly string[], anchored: readonly string[], files: ReadonlyMap<string, PayloadFile>,
): PayloadFile[] | undefined {
  const [engine] = argv;
  const [entry] = anchored;
  if (!engine || !NODE_ENTRY.test(engine) || argv.length !== 2 || anchored.length !== 1 || !entry) return;
  if (!/\.(?:cjs|mjs)$/u.test(entry)) return;

  const closure = new Map<string, PayloadFile>();
  const visited = new Set<string>();
  const visit = (path: string): boolean => {
    if (visited.has(path)) return true;
    visited.add(path);
    const file = files.get(path);
    if (!file) return false;
    closure.set(path, file);
    if (path.endsWith(".json")) {
      try { JSON.parse(file.data.toString("utf8")); return true; } catch { return false; }
    }
    if (!/\.(?:cjs|mjs)$/u.test(path)) return false;
    const source = file.data.toString("utf8");
    if (!Buffer.from(source).equals(file.data)) return false;
    const tokens = new RegExp(TOKENS);
    const names = new Set<string>();
    let position = 0;
    while (position < source.length) {
      const rest = source.slice(position);
      const dependency = path.endsWith(".cjs") ? REQUIRE_LITERAL.exec(rest) : IMPORT_LITERAL.exec(rest);
      const reference = dependency?.groups?.target ?? dependency?.[2];
      if (dependency && reference) {
        if (/[?#%]/u.test(reference)) return false;
        const binding = dependency.groups?.binding;
        if (binding) {
          if (["process", "console", "JSON", "require"].includes(binding)) return false;
          names.add(binding);
        }
        const target = posix.join(posix.dirname(path), reference);
        // Require explicit extensions. This avoids implicit directory, package
        // metadata and extension resolution that can change after a new file.
        if (!visit(target)) return false;
        position += dependency[0].length;
        continue;
      }
      const exported = /^(?:module\.exports\s*=|export\s+default\s+)/u.exec(rest);
      if (exported) { position += exported[0].length; continue; }
      const output = OUTPUT_CALL.exec(rest);
      if (output) { position += output[0].length; continue; }
      const declaration = /^const\s+([A-Za-z_$][\w$]*)\s*=/u.exec(rest);
      const name = declaration?.[1];
      if (declaration && name) {
        if (["process", "console", "JSON", "require"].includes(name)) return false;
        names.add(name);
        position += declaration[0].length;
        continue;
      }
      tokens.lastIndex = position;
      const token = tokens.exec(source)?.[0];
      if (!token || token === "." || token === "(") return false;
      if (/^[A-Za-z_$]/u.test(token) && !names.has(token) && !["true", "false", "null"].includes(token)
        && !/^\s*:/u.test(source.slice(tokens.lastIndex))) return false;
      if (/^["']\.{1,2}\//u.test(token)) {
        const target = posix.join(posix.dirname(path), token.slice(1, -1));
        const referenced = files.get(target);
        if (!referenced) return false;
        closure.set(target, referenced);
      }
      position = tokens.lastIndex;
    }
    return true;
  };
  return visit(entry) ? [...closure.values()] : undefined;
}
