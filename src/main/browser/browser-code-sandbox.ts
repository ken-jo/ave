import { errorMessage } from "../../shared/error-message.js";
import { BROWSER_CODE_API, type CodeSandboxApi, type CodeSandboxMethod } from "./code-sandbox-api.js";
import { browserCodeArgumentError } from "../../shared/browser-code-signatures.js";
import {
  CODE_SANDBOX_LIMITS,
  type BrowserCodeCallPayload,
} from "./browser-code-sandbox-protocol.js";

const FORBIDDEN_PROPS = new Set([
  "__proto__",
  "constructor",
  "prototype",
  "__defineGetter__",
  "__defineSetter__",
  "__lookupGetter__",
  "__lookupSetter__",
]);

const FORBIDDEN_GLOBALS = new Set([
  "process",
  "globalThis",
  "global",
  "window",
  "self",
  "document",
  "require",
  "module",
  "exports",
  "import",
  "Buffer",
  "fetch",
  "XMLHttpRequest",
  "WebSocket",
  "setTimeout",
  "setInterval",
  "setImmediate",
  "clearTimeout",
  "clearInterval",
  "clearImmediate",
  "Function",
  "AsyncFunction",
  "GeneratorFunction",
  "Proxy",
  "Reflect",
  "SharedArrayBuffer",
  "Atomics",
  "WebAssembly",
  "Worker",
  "MessageChannel",
]);

const ALLOWED_REGEX_FLAGS = new Set(["g", "i", "m", "s", "u", "y"]);
const MAX_REGEX_PATTERN_CHARS = 256;
const MAX_REGEX_QUANTIFIER_BOUND = 1000;

export type BrowserCodeDispatcher = (
  method: CodeSandboxMethod,
  args: Record<string, unknown>,
) => Promise<{ readonly ok: true; readonly result: BrowserCodeCallPayload } | { readonly ok: false; readonly error: string; readonly hostRefused?: true }>;

export class BrowserCodeSandboxError extends Error {
  readonly code: string;
  constructor(code: string, message: string) {
    super(message);
    this.name = "BrowserCodeSandboxError";
    this.code = code;
  }
}

/** Internal un-catchable control signal raised on host refusal so script try/catch cannot intercept or continue. */
export class BrowserCodeHostRefusalAbort extends Error {
  constructor(message: string) {
    super(message);
    this.name = "BrowserCodeHostRefusalAbort";
  }
}

function assertSafePropertyName(name: string): void {
  if (FORBIDDEN_PROPS.has(name)) {
    throw new BrowserCodeSandboxError("sandbox-forbidden-property", `Access to restricted property "${name}" is not allowed`);
  }
}

function isPlainObjectRecord(value: unknown): value is Record<string, unknown> {
  if (typeof value !== "object" || value === null || Array.isArray(value)) return false;
  if (value instanceof RegExp || value instanceof Date || value instanceof Map || value instanceof Set || value instanceof URL || value instanceof URLSearchParams) {
    return false;
  }
  const proto = Object.getPrototypeOf(value);
  return proto === null || proto === Object.prototype;
}

/** Clone plain JSON-like values at evaluator ingress/egress while stripping prototype chains and restricted keys. */
function toSafeJsonValue(value: unknown, depth = 0, maxItems = CODE_SANDBOX_LIMITS.maxCollectionSize): unknown {
  if (depth > 32) throw new BrowserCodeSandboxError("sandbox-limit", "Object nesting limit exceeded");
  if (value === null || typeof value === "boolean" || typeof value === "string") return value;
  if (typeof value === "number") return Number.isFinite(value) ? value : null;
  if (value === undefined) return undefined;
  if (typeof value === "function" || typeof value === "symbol" || typeof value === "bigint") return undefined;
  if (Array.isArray(value)) {
    if (value.length > maxItems) throw new BrowserCodeSandboxError("sandbox-limit", "Collection size limit exceeded");
    const out: unknown[] = [];
    for (let i = 0; i < value.length; i++) {
      const converted = toSafeJsonValue(value[i], depth + 1, maxItems);
      out.push(converted === undefined ? null : converted);
    }
    return out;
  }
  if (value instanceof URL) return value.href;
  if (value instanceof URLSearchParams) return value.toString();
  if (value instanceof Set) return toSafeJsonValue([...value], depth + 1, maxItems);
  if (value instanceof Map) {
    const out: Record<string, unknown> = Object.create(null);
    let count = 0;
    for (const [k, v] of value.entries()) {
      if (++count > maxItems) throw new BrowserCodeSandboxError("sandbox-limit", "Collection size limit exceeded");
      const key = String(k);
      if (FORBIDDEN_PROPS.has(key)) continue;
      const converted = toSafeJsonValue(v, depth + 1, maxItems);
      if (converted !== undefined) out[key] = converted;
    }
    return out;
  }
  if (value instanceof Error) {
    const err = Object.create(null) as Record<string, unknown>;
    err.name = value.name;
    err.message = value.message;
    return err;
  }
  if (isPlainObjectRecord(value)) {
    const out: Record<string, unknown> = Object.create(null);
    const entries = Object.entries(value);
    if (entries.length > maxItems) throw new BrowserCodeSandboxError("sandbox-limit", "Collection size limit exceeded");
    for (const [key, entry] of entries) {
      if (FORBIDDEN_PROPS.has(key)) continue;
      const converted = toSafeJsonValue(entry, depth + 1, maxItems);
      if (converted !== undefined) out[key] = converted;
    }
    return out;
  }
  return null;
}

/** Reject nested quantifiers, alternation under repeating groups, and huge brace counts to prevent ReDoS. */
export function validateSafeRegex(pattern: string, flags = ""): RegExp {
  if (typeof pattern !== "string" || pattern.length > MAX_REGEX_PATTERN_CHARS) {
    throw new BrowserCodeSandboxError("sandbox-regex-rejected", `Regex pattern exceeds ${MAX_REGEX_PATTERN_CHARS} character limit`);
  }
  if (typeof flags !== "string") {
    throw new BrowserCodeSandboxError("sandbox-regex-rejected", "Regex flags must be a string");
  }
  const seenFlags = new Set<string>();
  for (const ch of flags) {
    if (!ALLOWED_REGEX_FLAGS.has(ch) || seenFlags.has(ch)) {
      throw new BrowserCodeSandboxError("sandbox-regex-rejected", `Invalid or unsupported regex flag "${ch}"`);
    }
    seenFlags.add(ch);
  }
  interface GroupFrame { hasQuantifier: boolean; hasAlternation: boolean }
  const stack: GroupFrame[] = [{ hasQuantifier: false, hasAlternation: false }];
  let inCharClass = false;
  let lastAtomWasQuantified = false;
  let lastClosedGroup: GroupFrame | null = null;

  for (let i = 0; i < pattern.length; i++) {
    const ch = pattern[i] ?? "";
    if (ch === "\\") {
      if (i + 1 >= pattern.length) {
        throw new BrowserCodeSandboxError("sandbox-regex-rejected", "Unterminated escape in regex literal");
      }
      i++;
      if (!inCharClass) {
        lastAtomWasQuantified = false;
        lastClosedGroup = null;
      }
      continue;
    }
    if (inCharClass) {
      if (ch === "]") inCharClass = false;
      continue;
    }
    if (ch === "[") {
      inCharClass = true;
      lastAtomWasQuantified = false;
      lastClosedGroup = null;
      continue;
    }
    if (ch === "(") {
      stack.push({ hasQuantifier: false, hasAlternation: false });
      lastAtomWasQuantified = false;
      lastClosedGroup = null;
      continue;
    }
    if (ch === ")") {
      const popped = stack.pop();
      const parent = stack[stack.length - 1];
      if (!popped || !parent) {
        throw new BrowserCodeSandboxError("sandbox-regex-rejected", "Unmatched ')' in regex");
      }
      lastClosedGroup = popped;
      if (lastClosedGroup.hasQuantifier || lastClosedGroup.hasAlternation) parent.hasQuantifier = true;
      lastAtomWasQuantified = false;
      continue;
    }
    if (ch === "|") {
      const currentGroup = stack[stack.length - 1];
      if (currentGroup) currentGroup.hasAlternation = true;
      lastAtomWasQuantified = false;
      lastClosedGroup = null;
      continue;
    }
    if (ch === "*" || ch === "+" || ch === "?" || ch === "{") {
      let min = 0;
      let max: number | null = null;
      if (ch === "{") {
        const rest = pattern.slice(i);
        const match = /^\{(\d+)(?:,(\d*))?\}/.exec(rest);
        if (!match) {
          lastAtomWasQuantified = false;
          lastClosedGroup = null;
          continue;
        }
        min = Number(match[1]);
        max = match[2] === undefined ? min : match[2] === "" ? null : Number(match[2]);
        if (min > MAX_REGEX_QUANTIFIER_BOUND || (max !== null && (max > MAX_REGEX_QUANTIFIER_BOUND || max < min))) {
          throw new BrowserCodeSandboxError("sandbox-regex-rejected", `Regex quantifier bound exceeds ${MAX_REGEX_QUANTIFIER_BOUND}`);
        }
        i += match[0].length - 1;
      } else if (ch === "*") {
        min = 0;
        max = null;
      } else if (ch === "+") {
        min = 1;
        max = null;
      } else {
        min = 0;
        max = 1;
      }
      if (pattern[i + 1] === "?" || pattern[i + 1] === "+") i++;
      if (lastAtomWasQuantified) {
        throw new BrowserCodeSandboxError("sandbox-regex-rejected", "Nested adjacent regex quantifier rejected");
      }
      const repeatsMultiple = max === null || max > 1;
      if (lastClosedGroup && repeatsMultiple && (lastClosedGroup.hasQuantifier || lastClosedGroup.hasAlternation)) {
        throw new BrowserCodeSandboxError("sandbox-regex-rejected", "Nested repeating group quantifier rejected");
      }
      const currentGroup = stack[stack.length - 1];
      if (currentGroup) currentGroup.hasQuantifier = true;
      lastAtomWasQuantified = true;
      lastClosedGroup = null;
      continue;
    }
    lastAtomWasQuantified = false;
    lastClosedGroup = null;
  }
  if (inCharClass || stack.length !== 1) {
    throw new BrowserCodeSandboxError("sandbox-regex-rejected", "Unterminated group or character class in regex");
  }
  try {
    return new RegExp(pattern, flags);
  } catch (err) {
    throw new BrowserCodeSandboxError("sandbox-regex-rejected", `Invalid regex: ${errorMessage(err)}`);
  }
}

// ---------------------------------------------------------------------------
// Lexer & Recursive-Descent Parser
// ---------------------------------------------------------------------------

type TokenKind =
  | "eof"
  | "id"
  | "num"
  | "str"
  | "tpl"
  | "punc"
  | "op";

interface TemplatePart {
  readonly cooked: string;
}

interface Token {
  readonly kind: TokenKind;
  readonly value: string;
  readonly start: number;
  readonly end: number;
  readonly tplTail?: boolean;
  readonly tplRawStart?: number;
}

const MULTI_OPS = [
  ">>>=", "===", "!==", ">>>", "<<=", ">>=", "**=", "&&=", "||=", "??=",
  "=>", "**", "++", "--", "&&", "||", "??", "?.", "==", "!=", "<=", ">=",
  "<<", ">>", "+=", "-=", "*=", "/=", "%=", "&=", "|=", "^=", "...",
];

function isIdStart(code: number): boolean {
  return (code >= 65 && code <= 90) || (code >= 97 && code <= 122) || code === 95 || code === 36;
}

function isIdContinue(code: number): boolean {
  return isIdStart(code) || (code >= 48 && code <= 57);
}

class Lexer {
  pos = 0;

  constructor(readonly src: string) {}

  skipTrivia(): void {
    while (this.pos < this.src.length) {
      const ch = this.src.charCodeAt(this.pos);
      if (ch === 32 || ch === 9 || ch === 10 || ch === 13) {
        this.pos++;
        continue;
      }
      if (ch === 47 && this.src.charCodeAt(this.pos + 1) === 47) {
        this.pos += 2;
        while (this.pos < this.src.length && this.src.charCodeAt(this.pos) !== 10 && this.src.charCodeAt(this.pos) !== 13) {
          this.pos++;
        }
        continue;
      }
      if (ch === 47 && this.src.charCodeAt(this.pos + 1) === 42) {
        this.pos += 2;
        const close = this.src.indexOf("*/", this.pos);
        if (close === -1) throw new BrowserCodeSandboxError("sandbox-syntax-error", "Unterminated block comment");
        this.pos = close + 2;
        continue;
      }
      break;
    }
  }

  private readEscape(): string {
    const ch = this.src[this.pos++];
    if (ch === undefined) throw new BrowserCodeSandboxError("sandbox-syntax-error", "Unterminated escape sequence");
    switch (ch) {
      case "n": return "\n";
      case "r": return "\r";
      case "t": return "\t";
      case "b": return "\b";
      case "f": return "\f";
      case "v": return "\v";
      case "0": return "\0";
      case "\\": return "\\";
      case "'": return "'";
      case '"': return '"';
      case "`": return "`";
      case "$": return "$";
      case "x": {
        const hex = this.src.slice(this.pos, this.pos + 2);
        if (!/^[0-9a-fA-F]{2}$/.test(hex)) throw new BrowserCodeSandboxError("sandbox-syntax-error", "Invalid hex escape");
        this.pos += 2;
        return String.fromCharCode(Number.parseInt(hex, 16));
      }
      case "u": {
        if (this.src[this.pos] === "{") {
          const end = this.src.indexOf("}", this.pos + 1);
          if (end === -1) throw new BrowserCodeSandboxError("sandbox-syntax-error", "Invalid unicode escape");
          const hex = this.src.slice(this.pos + 1, end);
          if (!/^[0-9a-fA-F]+$/.test(hex)) throw new BrowserCodeSandboxError("sandbox-syntax-error", "Invalid unicode escape");
          const cp = Number.parseInt(hex, 16);
          if (cp > 0x10ffff) throw new BrowserCodeSandboxError("sandbox-syntax-error", "Unicode code point out of range");
          this.pos = end + 1;
          return String.fromCodePoint(cp);
        }
        const hex = this.src.slice(this.pos, this.pos + 4);
        if (!/^[0-9a-fA-F]{4}$/.test(hex)) throw new BrowserCodeSandboxError("sandbox-syntax-error", "Invalid unicode escape");
        this.pos += 4;
        return String.fromCharCode(Number.parseInt(hex, 16));
      }
      case "\r":
        if (this.src[this.pos] === "\n") this.pos++;
        return "";
      case "\n":
        return "";
      default:
        return ch;
    }
  }

  private readString(quote: string, start: number): Token {
    let out = "";
    while (this.pos < this.src.length) {
      const ch = this.src[this.pos++] ?? "";
      if (ch === quote) return { kind: "str", value: out, start, end: this.pos };
      if (ch === "\n" || ch === "\r") throw new BrowserCodeSandboxError("sandbox-syntax-error", "Unterminated string literal");
      if (ch === "\\") out += this.readEscape();
      else out += ch;
    }
    throw new BrowserCodeSandboxError("sandbox-syntax-error", "Unterminated string literal");
  }

  readTemplateChunk(start: number): { cooked: string; hasExpr: boolean; end: number } {
    let out = "";
    while (this.pos < this.src.length) {
      const ch = this.src[this.pos++] ?? "";
      if (ch === "`") return { cooked: out, hasExpr: false, end: this.pos };
      if (ch === "$" && this.src[this.pos] === "{") {
        this.pos++;
        return { cooked: out, hasExpr: true, end: this.pos };
      }
      if (ch === "\\") out += this.readEscape();
      else out += ch;
    }
    throw new BrowserCodeSandboxError("sandbox-syntax-error", `Unterminated template literal at offset ${start}`);
  }

  scanRegexFrom(slashStart: number): { pattern: string; flags: string; end: number } {
    let p = slashStart + 1;
    let inClass = false;
    while (p < this.src.length) {
      const ch = this.src[p++] ?? "";
      if (ch === "\n" || ch === "\r") throw new BrowserCodeSandboxError("sandbox-syntax-error", "Unterminated regex literal");
      if (ch === "\\") {
        if (p >= this.src.length) throw new BrowserCodeSandboxError("sandbox-syntax-error", "Unterminated regex escape");
        p++;
        continue;
      }
      if (inClass) {
        if (ch === "]") inClass = false;
        continue;
      }
      if (ch === "[") {
        inClass = true;
        continue;
      }
      if (ch === "/") {
        const pattern = this.src.slice(slashStart + 1, p - 1);
        const flagStart = p;
        while (p < this.src.length && isIdStart(this.src.charCodeAt(p))) p++;
        const flags = this.src.slice(flagStart, p);
        this.pos = p;
        return { pattern, flags, end: p };
      }
    }
    throw new BrowserCodeSandboxError("sandbox-syntax-error", "Unterminated regex literal");
  }

  next(): Token {
    this.skipTrivia();
    const start = this.pos;
    if (start >= this.src.length) return { kind: "eof", value: "", start, end: start };
    const ch = this.src[start] ?? "";
    const code = this.src.charCodeAt(start);

    if (ch === "'" || ch === '"') {
      this.pos++;
      return this.readString(ch, start);
    }
    if (ch === "`") {
      this.pos++;
      return { kind: "tpl", value: "`", start, end: this.pos, tplRawStart: start };
    }
    if ((code >= 48 && code <= 57) || (ch === "." && this.src.charCodeAt(start + 1) >= 48 && this.src.charCodeAt(start + 1) <= 57)) {
      let end = start;
      if (this.src.startsWith("0x", start) || this.src.startsWith("0X", start)) {
        end += 2;
        while (end < this.src.length && /^[0-9a-fA-F_]$/.test(this.src[end] ?? "")) end++;
      } else if (this.src.startsWith("0b", start) || this.src.startsWith("0B", start)) {
        end += 2;
        while (end < this.src.length && /^[01_]$/.test(this.src[end] ?? "")) end++;
      } else if (this.src.startsWith("0o", start) || this.src.startsWith("0O", start)) {
        end += 2;
        while (end < this.src.length && /^[0-7_]$/.test(this.src[end] ?? "")) end++;
      } else {
        while (end < this.src.length && /^[0-9_]$/.test(this.src[end] ?? "")) end++;
        if (this.src[end] === "." && !this.src.startsWith("..", end)) {
          end++;
          while (end < this.src.length && /^[0-9_]$/.test(this.src[end] ?? "")) end++;
        }
        if (this.src[end] === "e" || this.src[end] === "E") {
          end++;
          if (this.src[end] === "+" || this.src[end] === "-") end++;
          if (!/^[0-9]$/.test(this.src[end] ?? "")) throw new BrowserCodeSandboxError("sandbox-syntax-error", "Invalid numeric exponent");
          while (end < this.src.length && /^[0-9_]$/.test(this.src[end] ?? "")) end++;
        }
      }
      this.pos = end;
      return { kind: "num", value: this.src.slice(start, end), start, end };
    }
    if (isIdStart(code)) {
      let end = start + 1;
      while (end < this.src.length && isIdContinue(this.src.charCodeAt(end))) end++;
      this.pos = end;
      return { kind: "id", value: this.src.slice(start, end), start, end };
    }
    for (const op of MULTI_OPS) {
      if (this.src.startsWith(op, start)) {
        this.pos = start + op.length;
        return { kind: op === "..." ? "punc" : "op", value: op, start, end: this.pos };
      }
    }
    this.pos++;
    if ("(){}[];,:?".includes(ch)) return { kind: "punc", value: ch, start, end: this.pos };
    if ("+-*/%<>=!&|^~.".includes(ch)) return { kind: "op", value: ch, start, end: this.pos };
    throw new BrowserCodeSandboxError("sandbox-syntax-error", `Unexpected character ${JSON.stringify(ch)}`);
  }
}

// ---------------------------------------------------------------------------
// AST Nodes
// ---------------------------------------------------------------------------

type Pattern =
  | { type: "id"; name: string }
  | { type: "array"; elements: Array<{ rest: boolean; target: Pattern; defaultExpr?: Expr } | null> }
  | { type: "object"; props: Array<{ key: string; target: Pattern; defaultExpr?: Expr }>; rest?: string };

interface ParamSpec {
  readonly target: Pattern;
  readonly rest: boolean;
  readonly defaultExpr?: Expr;
}

type Stmt =
  | { type: "block"; body: Stmt[] }
  | { type: "empty" }
  | { type: "var"; kind: "const" | "let" | "var"; decls: Array<{ target: Pattern; init?: Expr }> }
  | { type: "fn"; name: string; params: ParamSpec[]; body: Stmt[]; isAsync: boolean }
  | { type: "expr"; expr: Expr }
  | { type: "return"; arg?: Expr }
  | { type: "if"; test: Expr; consequent: Stmt; alternate?: Stmt }
  | { type: "while"; test: Expr; body: Stmt }
  | { type: "doWhile"; test: Expr; body: Stmt }
  | { type: "for"; init?: Stmt | Expr; test?: Expr; update?: Expr; body: Stmt }
  | { type: "forEach"; kind: "of" | "in"; varKind?: "const" | "let" | "var"; target: Pattern; rhs: Expr; body: Stmt }
  | { type: "switch"; disc: Expr; cases: Array<{ test?: Expr; body: Stmt[] }> }
  | { type: "break" }
  | { type: "continue" }
  | { type: "throw"; arg: Expr }
  | { type: "try"; block: Stmt[]; catchParam?: Pattern; catchBlock?: Stmt[]; finallyBlock?: Stmt[] };

type Expr =
  | { type: "lit"; value: unknown }
  | { type: "regex"; compiled: RegExp }
  | { type: "id"; name: string }
  | { type: "array"; elements: Array<{ spread: boolean; expr: Expr } | null> }
  | { type: "object"; props: Array<{ kind: "spread"; expr: Expr } | { kind: "prop"; key: Expr; computed: boolean; value: Expr }> }
  | { type: "tpl"; quasis: TemplatePart[]; exprs: Expr[] }
  | { type: "fn"; name?: string; params: ParamSpec[]; body: Stmt[] | Expr; isAsync: boolean }
  | { type: "unary"; op: string; arg: Expr }
  | { type: "update"; op: "++" | "--"; prefix: boolean; arg: Expr }
  | { type: "await"; arg: Expr }
  | { type: "binary"; op: string; left: Expr; right: Expr }
  | { type: "assign"; op: string; left: Expr; right: Expr }
  | { type: "cond"; test: Expr; consequent: Expr; alternate: Expr }
  | { type: "seq"; exprs: Expr[] }
  | { type: "member"; obj: Expr; prop: Expr; computed: boolean; optional: boolean }
  | { type: "call"; callee: Expr; args: Array<{ spread: boolean; expr: Expr }>; optional: boolean }
  | { type: "new"; callee: Expr; args: Array<{ spread: boolean; expr: Expr }> };

const BINARY_PRECEDENCE: Readonly<Record<string, number>> = {
  "??": 3, "||": 3,
  "&&": 4,
  "|": 5, "^": 6, "&": 7,
  "==": 8, "!=": 8, "===": 8, "!==": 8,
  "<": 9, "<=": 9, ">": 9, ">=": 9, "in": 9,
  "<<": 10, ">>": 10, ">>>": 10,
  "+": 11, "-": 11,
  "*": 12, "/": 12, "%": 12,
  "**": 13,
};

const ASSIGN_OPS = new Set(["=", "+=", "-=", "*=", "/=", "%=", "??=", "||=", "&&="]);

class Parser {
  private cur: Token;
  private prevEnd = 0;

  constructor(private readonly lexer: Lexer) {
    this.cur = lexer.next();
  }

  private bump(): Token {
    const prev = this.cur;
    this.prevEnd = prev.end;
    this.cur = this.lexer.next();
    return prev;
  }

  private is(kind: TokenKind, value?: string): boolean {
    return this.cur.kind === kind && (value === undefined || this.cur.value === value);
  }

  private expect(kind: TokenKind, value?: string): Token {
    if (!this.is(kind, value)) {
      throw new BrowserCodeSandboxError("sandbox-syntax-error", `Expected ${value ?? kind}, got ${JSON.stringify(this.cur.value || this.cur.kind)}`);
    }
    return this.bump();
  }

  private semi(): void {
    if (this.is("punc", ";")) this.bump();
  }

  parseProgram(): Stmt[] {
    const stmts: Stmt[] = [];
    while (!this.is("eof")) {
      stmts.push(this.parseStmt());
    }
    return stmts;
  }

  private parseBlock(): Stmt[] {
    this.expect("punc", "{");
    const stmts: Stmt[] = [];
    while (!this.is("punc", "}")) {
      if (this.is("eof")) throw new BrowserCodeSandboxError("sandbox-syntax-error", "Unterminated block");
      stmts.push(this.parseStmt());
    }
    this.bump();
    return stmts;
  }

  private parseStmt(): Stmt {
    if (this.is("punc", ";")) { this.bump(); return { type: "empty" }; }
    if (this.is("punc", "{")) return { type: "block", body: this.parseBlock() };
    if (this.is("id", "const") || this.is("id", "let") || this.is("id", "var")) {
      const kind = this.bump().value as "const" | "let" | "var";
      const decls = this.parseVarDecls(kind === "const");
      this.semi();
      return { type: "var", kind, decls };
    }
    if (this.is("id", "async") && this.peekAhead(1).value === "function") {
      this.bump();
      return this.parseFunctionDecl(true);
    }
    if (this.is("id", "function")) return this.parseFunctionDecl(false);
    if (this.is("id", "return")) {
      this.bump();
      const hasArg = !this.is("punc", ";") && !this.is("punc", "}") && !this.is("eof") && !this.hasNewlineBeforeCurrent();
      const arg = hasArg ? this.parseExpr() : undefined;
      this.semi();
      return { type: "return", arg };
    }
    if (this.is("id", "if")) {
      this.bump();
      this.expect("punc", "(");
      const test = this.parseExpr();
      this.expect("punc", ")");
      const consequent = this.parseStmt();
      let alternate: Stmt | undefined;
      if (this.is("id", "else")) {
        this.bump();
        alternate = this.parseStmt();
      }
      return { type: "if", test, consequent, alternate };
    }
    if (this.is("id", "while")) {
      this.bump();
      this.expect("punc", "(");
      const test = this.parseExpr();
      this.expect("punc", ")");
      return { type: "while", test, body: this.parseStmt() };
    }
    if (this.is("id", "do")) {
      this.bump();
      const body = this.parseStmt();
      this.expect("id", "while");
      this.expect("punc", "(");
      const test = this.parseExpr();
      this.expect("punc", ")");
      this.semi();
      return { type: "doWhile", test, body };
    }
    if (this.is("id", "for")) return this.parseForStmt();
    if (this.is("id", "switch")) return this.parseSwitchStmt();
    if (this.is("id", "break")) { this.bump(); this.semi(); return { type: "break" }; }
    if (this.is("id", "continue")) { this.bump(); this.semi(); return { type: "continue" }; }
    if (this.is("id", "throw")) {
      this.bump();
      const arg = this.parseExpr();
      this.semi();
      return { type: "throw", arg };
    }
    if (this.is("id", "try")) return this.parseTryStmt();
    if (this.is("id", "import") || this.is("id", "export") || this.is("id", "class")) {
      throw new BrowserCodeSandboxError("sandbox-syntax-error", `${this.cur.value} syntax is not allowed in the browser sandbox`);
    }
    const expr = this.parseExpr();
    this.semi();
    return { type: "expr", expr };
  }

  private hasNewlineBeforeCurrent(): boolean {
    return /[\r\n]/.test(this.lexer.src.slice(this.prevEnd, this.cur.start));
  }

  private peekAhead(steps: number): Token {
    const savedPos = this.lexer.pos;
    const savedCur = this.cur;
    const savedPrevEnd = this.prevEnd;
    let tok = this.cur;
    for (let i = 0; i < steps; i++) tok = this.lexer.next();
    this.lexer.pos = savedPos;
    this.cur = savedCur;
    this.prevEnd = savedPrevEnd;
    return tok;
  }

  private parseVarDecls(requireInit: boolean): Array<{ target: Pattern; init?: Expr }> {
    const decls: Array<{ target: Pattern; init?: Expr }> = [];
    for (;;) {
      const target = this.parsePattern();
      let init: Expr | undefined;
      if (this.is("op", "=")) {
        this.bump();
        init = this.parseAssign();
      } else if (requireInit) {
        throw new BrowserCodeSandboxError("sandbox-syntax-error", "Missing initializer in const declaration");
      }
      decls.push({ target, init });
      if (!this.is("punc", ",")) break;
      this.bump();
    }
    return decls;
  }

  private parsePattern(): Pattern {
    if (this.is("id")) {
      const name = this.bump().value;
      if (FORBIDDEN_PROPS.has(name)) {
        throw new BrowserCodeSandboxError("sandbox-forbidden-property", `Restricted identifier "${name}"`);
      }
      return { type: "id", name };
    }
    if (this.is("punc", "[")) {
      this.bump();
      const elements: Array<{ rest: boolean; target: Pattern; defaultExpr?: Expr } | null> = [];
      while (!this.is("punc", "]")) {
        if (this.is("punc", ",")) { this.bump(); elements.push(null); continue; }
        const rest = this.is("punc", "...");
        if (rest) this.bump();
        const target = this.parsePattern();
        let defaultExpr: Expr | undefined;
        if (!rest && this.is("op", "=")) { this.bump(); defaultExpr = this.parseAssign(); }
        elements.push({ rest, target, defaultExpr });
        if (this.is("punc", ",")) this.bump();
        else break;
      }
      this.expect("punc", "]");
      return { type: "array", elements };
    }
    if (this.is("punc", "{")) {
      this.bump();
      const props: Array<{ key: string; target: Pattern; defaultExpr?: Expr }> = [];
      let rest: string | undefined;
      while (!this.is("punc", "}")) {
        if (this.is("punc", "...")) {
          this.bump();
          rest = this.expect("id").value;
          assertSafePropertyName(rest);
          if (this.is("punc", ",")) this.bump();
          break;
        }
        const keyTok = this.cur.kind === "id" || this.cur.kind === "str" || this.cur.kind === "num"
          ? this.bump()
          : (() => { throw new BrowserCodeSandboxError("sandbox-syntax-error", "Invalid object destructuring key"); })();
        const key = keyTok.value;
        assertSafePropertyName(key);
        let target: Pattern;
        let defaultExpr: Expr | undefined;
        if (this.is("punc", ":")) {
          this.bump();
          target = this.parsePattern();
        } else {
          if (keyTok.kind !== "id") throw new BrowserCodeSandboxError("sandbox-syntax-error", "Shorthand property requires identifier");
          target = { type: "id", name: key };
        }
        if (this.is("op", "=")) { this.bump(); defaultExpr = this.parseAssign(); }
        props.push({ key, target, defaultExpr });
        if (this.is("punc", ",")) this.bump();
        else break;
      }
      this.expect("punc", "}");
      return { type: "object", props, rest };
    }
    throw new BrowserCodeSandboxError("sandbox-syntax-error", `Expected binding pattern, got ${JSON.stringify(this.cur.value)}`);
  }

  private parseParams(): ParamSpec[] {
    this.expect("punc", "(");
    const params: ParamSpec[] = [];
    while (!this.is("punc", ")")) {
      const rest = this.is("punc", "...");
      if (rest) this.bump();
      const target = this.parsePattern();
      let defaultExpr: Expr | undefined;
      if (!rest && this.is("op", "=")) { this.bump(); defaultExpr = this.parseAssign(); }
      params.push({ target, rest, defaultExpr });
      if (this.is("punc", ",")) this.bump();
      else break;
    }
    this.expect("punc", ")");
    return params;
  }

  private parseFunctionDecl(isAsync: boolean): Stmt {
    this.expect("id", "function");
    const name = this.expect("id").value;
    assertSafePropertyName(name);
    const params = this.parseParams();
    const body = this.parseBlock();
    return { type: "fn", name, params, body, isAsync };
  }

  private parseForStmt(): Stmt {
    this.bump();
    this.expect("punc", "(");
    if (this.is("id", "const") || this.is("id", "let") || this.is("id", "var")) {
      const varKind = this.bump().value as "const" | "let" | "var";
      const firstTarget = this.parsePattern();
      if (this.is("id", "of") || this.is("id", "in")) {
        const kind = this.bump().value as "of" | "in";
        const rhs = this.parseExpr();
        this.expect("punc", ")");
        return { type: "forEach", kind, varKind, target: firstTarget, rhs, body: this.parseStmt() };
      }
      const decls: Array<{ target: Pattern; init?: Expr }> = [];
      let initExpr: Expr | undefined;
      if (this.is("op", "=")) { this.bump(); initExpr = this.parseAssign(); }
      else if (varKind === "const") throw new BrowserCodeSandboxError("sandbox-syntax-error", "Missing initializer in const declaration");
      decls.push({ target: firstTarget, init: initExpr });
      while (this.is("punc", ",")) {
        this.bump();
        const t = this.parsePattern();
        let ex: Expr | undefined;
        if (this.is("op", "=")) { this.bump(); ex = this.parseAssign(); }
        decls.push({ target: t, init: ex });
      }
      this.expect("punc", ";");
      const test = this.is("punc", ";") ? undefined : this.parseExpr();
      this.expect("punc", ";");
      const update = this.is("punc", ")") ? undefined : this.parseExpr();
      this.expect("punc", ")");
      return { type: "for", init: { type: "var", kind: varKind, decls }, test, update, body: this.parseStmt() };
    }
    let init: Expr | undefined;
    if (!this.is("punc", ";")) {
      init = this.parseExpr();
      if (init.type === "id" && (this.is("id", "of") || this.is("id", "in"))) {
        const kind = this.bump().value as "of" | "in";
        const rhs = this.parseExpr();
        this.expect("punc", ")");
        return { type: "forEach", kind, target: { type: "id", name: init.name }, rhs, body: this.parseStmt() };
      }
    }
    this.expect("punc", ";");
    const test = this.is("punc", ";") ? undefined : this.parseExpr();
    this.expect("punc", ";");
    const update = this.is("punc", ")") ? undefined : this.parseExpr();
    this.expect("punc", ")");
    return { type: "for", init, test, update, body: this.parseStmt() };
  }

  private parseSwitchStmt(): Stmt {
    this.bump();
    this.expect("punc", "(");
    const disc = this.parseExpr();
    this.expect("punc", ")");
    this.expect("punc", "{");
    const cases: Array<{ test?: Expr; body: Stmt[] }> = [];
    while (!this.is("punc", "}")) {
      if (this.is("id", "case")) {
        this.bump();
        const test = this.parseExpr();
        this.expect("punc", ":");
        const body: Stmt[] = [];
        while (!this.is("id", "case") && !this.is("id", "default") && !this.is("punc", "}")) {
          body.push(this.parseStmt());
        }
        cases.push({ test, body });
      } else if (this.is("id", "default")) {
        this.bump();
        this.expect("punc", ":");
        const body: Stmt[] = [];
        while (!this.is("id", "case") && !this.is("id", "default") && !this.is("punc", "}")) {
          body.push(this.parseStmt());
        }
        cases.push({ body });
      } else {
        throw new BrowserCodeSandboxError("sandbox-syntax-error", "Expected case or default inside switch");
      }
    }
    this.bump();
    return { type: "switch", disc, cases };
  }

  private parseTryStmt(): Stmt {
    this.bump();
    const block = this.parseBlock();
    let catchParam: Pattern | undefined;
    let catchBlock: Stmt[] | undefined;
    let finallyBlock: Stmt[] | undefined;
    if (this.is("id", "catch")) {
      this.bump();
      if (this.is("punc", "(")) {
        this.bump();
        catchParam = this.parsePattern();
        this.expect("punc", ")");
      }
      catchBlock = this.parseBlock();
    }
    if (this.is("id", "finally")) {
      this.bump();
      finallyBlock = this.parseBlock();
    }
    if (!catchBlock && !finallyBlock) {
      throw new BrowserCodeSandboxError("sandbox-syntax-error", "try statement requires catch or finally");
    }
    return { type: "try", block, catchParam, catchBlock, finallyBlock };
  }

  private parseExpr(): Expr {
    const first = this.parseAssign();
    if (!this.is("punc", ",")) return first;
    const exprs = [first];
    while (this.is("punc", ",")) {
      this.bump();
      exprs.push(this.parseAssign());
    }
    return { type: "seq", exprs };
  }

  private parseArrowIfMatches(isAsync: boolean): Expr | null {
    const savedPos = this.lexer.pos;
    const savedCur = this.cur;
    try {
      if (this.is("id") && !this.is("id", "function") && !this.is("id", "async") && !this.is("id", "await")) {
        const name = this.bump().value;
        if (this.is("op", "=>")) {
          assertSafePropertyName(name);
          this.bump();
          const body = this.is("punc", "{") ? this.parseBlock() : this.parseAssign();
          return { type: "fn", params: [{ target: { type: "id", name }, rest: false }], body, isAsync };
        }
      } else if (this.is("punc", "(")) {
        const params = this.parseParams();
        if (this.is("op", "=>")) {
          this.bump();
          const body = this.is("punc", "{") ? this.parseBlock() : this.parseAssign();
          return { type: "fn", params, body, isAsync };
        }
      }
    } catch {
      // Backtrack cleanly to non-arrow expression parsing.
    }
    this.lexer.pos = savedPos;
    this.cur = savedCur;
    return null;
  }

  private parseAssign(): Expr {
    if (this.is("id", "async") && this.peekAhead(1).value !== "function" && this.peekAhead(1).value !== "=>") {
      const savedPos = this.lexer.pos;
      const savedCur = this.cur;
      this.bump();
      const arrow = this.parseArrowIfMatches(true);
      if (arrow) return arrow;
      this.lexer.pos = savedPos;
      this.cur = savedCur;
    } else if (this.is("id") || this.is("punc", "(")) {
      const arrow = this.parseArrowIfMatches(false);
      if (arrow) return arrow;
    }

    const left = this.parseConditional();
    if (this.is("op") && ASSIGN_OPS.has(this.cur.value)) {
      const op = this.bump().value;
      const right = this.parseAssign();
      return { type: "assign", op, left, right };
    }
    return left;
  }

  private parseConditional(): Expr {
    const test = this.parseBinary(1);
    if (!this.is("punc", "?")) return test;
    this.bump();
    const consequent = this.parseAssign();
    this.expect("punc", ":");
    const alternate = this.parseAssign();
    return { type: "cond", test, consequent, alternate };
  }

  private parseBinary(minPrec: number): Expr {
    let left = this.parseUnary();
    while (
      (this.is("op") || this.is("id", "in"))
      && Object.hasOwn(BINARY_PRECEDENCE, this.cur.value)
    ) {
      const op = this.cur.value;
      const prec = BINARY_PRECEDENCE[op];
      if (prec === undefined || prec < minPrec) break;
      this.bump();
      const nextMin = op === "**" ? prec : prec + 1;
      const right = this.parseBinary(nextMin);
      left = { type: "binary", op, left, right };
    }
    return left;
  }

  private parseUnary(): Expr {
    if (this.is("id", "await")) {
      this.bump();
      return { type: "await", arg: this.parseUnary() };
    }
    if (this.is("id", "typeof") || this.is("id", "void")) {
      const op = this.bump().value;
      return { type: "unary", op, arg: this.parseUnary() };
    }
    if (this.is("op", "++") || this.is("op", "--")) {
      const op = this.bump().value as "++" | "--";
      return { type: "update", op, prefix: true, arg: this.parsePostfix() };
    }
    if (this.is("op", "!") || this.is("op", "-") || this.is("op", "+") || this.is("op", "~")) {
      const op = this.bump().value;
      return { type: "unary", op, arg: this.parseUnary() };
    }
    return this.parsePostfix();
  }

  private parsePostfix(): Expr {
    let expr = this.parseMemberCall();
    if (this.is("op", "++") || this.is("op", "--")) {
      const op = this.bump().value as "++" | "--";
      expr = { type: "update", op, prefix: false, arg: expr };
    }
    return expr;
  }

  private parseArgs(): Array<{ spread: boolean; expr: Expr }> {
    this.expect("punc", "(");
    const args: Array<{ spread: boolean; expr: Expr }> = [];
    while (!this.is("punc", ")")) {
      const spread = this.is("punc", "...");
      if (spread) this.bump();
      args.push({ spread, expr: this.parseAssign() });
      if (this.is("punc", ",")) this.bump();
      else break;
    }
    this.expect("punc", ")");
    return args;
  }

  private parseMemberCall(): Expr {
    let expr: Expr;
    if (this.is("id", "new")) {
      this.bump();
      const callee = this.parseNewTarget();
      const args = this.is("punc", "(") ? this.parseArgs() : [];
      expr = { type: "new", callee, args };
    } else {
      expr = this.parsePrimary();
    }

    for (;;) {
      if (this.is("op", "?.")) {
        this.bump();
        if (this.is("punc", "(")) {
          expr = { type: "call", callee: expr, args: this.parseArgs(), optional: true };
        } else if (this.is("punc", "[")) {
          this.bump();
          const prop = this.parseExpr();
          this.expect("punc", "]");
          if (prop.type === "lit" && typeof prop.value === "string") assertSafePropertyName(prop.value);
          expr = { type: "member", obj: expr, prop, computed: true, optional: true };
        } else {
          const name = this.expect("id").value;
          assertSafePropertyName(name);
          expr = { type: "member", obj: expr, prop: { type: "lit", value: name }, computed: false, optional: true };
        }
        continue;
      }
      if (this.is("op", ".")) {
        this.bump();
        const name = this.expect("id").value;
        assertSafePropertyName(name);
        expr = { type: "member", obj: expr, prop: { type: "lit", value: name }, computed: false, optional: false };
        continue;
      }
      if (this.is("punc", "[")) {
        this.bump();
        const prop = this.parseExpr();
        this.expect("punc", "]");
        if (prop.type === "lit" && typeof prop.value === "string") assertSafePropertyName(prop.value);
        expr = { type: "member", obj: expr, prop, computed: true, optional: false };
        continue;
      }
      if (this.is("punc", "(")) {
        if (expr.type === "id" && expr.name === "import") {
          throw new BrowserCodeSandboxError("sandbox-syntax-error", "Dynamic module loading is not allowed");
        }
        expr = { type: "call", callee: expr, args: this.parseArgs(), optional: false };
        continue;
      }
      break;
    }
    return expr;
  }

  private parseNewTarget(): Expr {
    let target = this.parsePrimary();
    while (this.is("op", ".")) {
      this.bump();
      const name = this.expect("id").value;
      assertSafePropertyName(name);
      target = { type: "member", obj: target, prop: { type: "lit", value: name }, computed: false, optional: false };
    }
    return target;
  }

  private parsePrimary(): Expr {
    if (this.is("op", "/") || this.is("op", "/=")) {
      const scanned = this.lexer.scanRegexFrom(this.cur.start);
      this.cur = this.lexer.next();
      return { type: "regex", compiled: validateSafeRegex(scanned.pattern, scanned.flags) };
    }
    if (this.is("num")) {
      const raw = this.bump().value.replaceAll("_", "");
      return { type: "lit", value: Number(raw) };
    }
    if (this.is("str")) return { type: "lit", value: this.bump().value };
    if (this.is("tpl")) {
      const tplTok = this.cur;
      const quasis: TemplatePart[] = [];
      const exprs: Expr[] = [];
      let chunkStart = tplTok.start;
      for (;;) {
        const chunk = this.lexer.readTemplateChunk(chunkStart);
        quasis.push({ cooked: chunk.cooked });
        if (!chunk.hasExpr) {
          this.prevEnd = chunk.end;
          this.cur = this.lexer.next();
          break;
        }
        this.prevEnd = chunk.end;
        this.cur = this.lexer.next();
        exprs.push(this.parseExpr());
        if (!this.is("punc", "}")) {
          throw new BrowserCodeSandboxError("sandbox-syntax-error", "Expected '}' closing template expression");
        }
        chunkStart = this.cur.start;
      }
      return { type: "tpl", quasis, exprs };
    }
    if (this.is("punc", "(")) {
      this.bump();
      const inner = this.parseExpr();
      this.expect("punc", ")");
      return inner;
    }
    if (this.is("punc", "[")) {
      this.bump();
      const elements: Array<{ spread: boolean; expr: Expr } | null> = [];
      while (!this.is("punc", "]")) {
        if (this.is("punc", ",")) { this.bump(); elements.push(null); continue; }
        const spread = this.is("punc", "...");
        if (spread) this.bump();
        elements.push({ spread, expr: this.parseAssign() });
        if (this.is("punc", ",")) this.bump();
        else break;
      }
      this.expect("punc", "]");
      return { type: "array", elements };
    }
    if (this.is("punc", "{")) {
      this.bump();
      const props: Array<{ kind: "spread"; expr: Expr } | { kind: "prop"; key: Expr; computed: boolean; value: Expr }> = [];
      while (!this.is("punc", "}")) {
        if (this.is("punc", "...")) {
          this.bump();
          props.push({ kind: "spread", expr: this.parseAssign() });
        } else if (this.is("punc", "[")) {
          this.bump();
          const key = this.parseExpr();
          this.expect("punc", "]");
          if (key.type === "lit" && typeof key.value === "string") assertSafePropertyName(key.value);
          this.expect("punc", ":");
          props.push({ kind: "prop", key, computed: true, value: this.parseAssign() });
        } else {
          const isAsyncMethod = this.is("id", "async") && (this.peekAhead(1).kind === "id" || this.peekAhead(1).kind === "str" || this.peekAhead(1).kind === "num");
          if (isAsyncMethod) this.bump();
          const keyTok = this.cur.kind === "id" || this.cur.kind === "str" || this.cur.kind === "num"
            ? this.bump()
            : (() => { throw new BrowserCodeSandboxError("sandbox-syntax-error", "Invalid object property key"); })();
          assertSafePropertyName(keyTok.value);
          if (this.is("punc", "(")) {
            const params = this.parseParams();
            const body = this.parseBlock();
            props.push({ kind: "prop", key: { type: "lit", value: keyTok.value }, computed: false, value: { type: "fn", name: keyTok.value, params, body, isAsync: isAsyncMethod } });
          } else if (this.is("punc", ":")) {
            this.bump();
            props.push({ kind: "prop", key: { type: "lit", value: keyTok.value }, computed: false, value: this.parseAssign() });
          } else if (keyTok.kind === "id" && !isAsyncMethod) {
            props.push({ kind: "prop", key: { type: "lit", value: keyTok.value }, computed: false, value: { type: "id", name: keyTok.value } });
          } else {
            throw new BrowserCodeSandboxError("sandbox-syntax-error", "Expected ':' or '(' after property name");
          }
        }
        if (this.is("punc", ",")) this.bump();
        else break;
      }
      this.expect("punc", "}");
      return { type: "object", props };
    }
    if (this.is("id", "async") && this.peekAhead(1).value === "function") {
      this.bump();
      return this.parseFnExpr(true);
    }
    if (this.is("id", "function")) return this.parseFnExpr(false);
    if (this.is("id", "true")) { this.bump(); return { type: "lit", value: true }; }
    if (this.is("id", "false")) { this.bump(); return { type: "lit", value: false }; }
    if (this.is("id", "null")) { this.bump(); return { type: "lit", value: null }; }
    if (this.is("id")) {
      const name = this.bump().value;
      assertSafePropertyName(name);
      return { type: "id", name };
    }
    throw new BrowserCodeSandboxError("sandbox-syntax-error", `Unexpected token ${JSON.stringify(this.cur.value || this.cur.kind)}`);
  }

  private parseFnExpr(isAsync: boolean): Expr {
    this.expect("id", "function");
    const name = this.is("id") ? this.bump().value : undefined;
    if (name) assertSafePropertyName(name);
    const params = this.parseParams();
    const body = this.parseBlock();
    return { type: "fn", name, params, body, isAsync };
  }
}

// ---------------------------------------------------------------------------
// AST Interpreter Runtime
// ---------------------------------------------------------------------------

interface EnvSlot {
  value: unknown;
  isConst: boolean;
}

class Env {
  readonly vars: Record<string, EnvSlot> = Object.create(null);
  constructor(readonly parent: Env | null, readonly isFunctionScope = false) {}

  declare(name: string, value: unknown, isConst: boolean): void {
    assertSafePropertyName(name);
    this.vars[name] = { value, isConst };
  }

  declareVar(name: string, value: unknown): void {
    assertSafePropertyName(name);
    let scope: Env | null = this;
    while (scope && !scope.isFunctionScope && scope.parent) scope = scope.parent;
    const target = scope ?? this;
    if (Object.hasOwn(target.vars, name)) {
      const slot = target.vars[name];
      if (slot && !slot.isConst) slot.value = value;
      return;
    }
    target.vars[name] = { value, isConst: false };
  }

  lookup(name: string): EnvSlot | undefined {
    let scope: Env | null = this;
    while (scope) {
      if (Object.hasOwn(scope.vars, name)) return scope.vars[name];
      scope = scope.parent;
    }
    return undefined;
  }

  assign(name: string, value: unknown): unknown {
    let scope: Env | null = this;
    while (scope) {
      if (Object.hasOwn(scope.vars, name)) {
        const slot = scope.vars[name];
        if (!slot) break;
        if (slot.isConst) throw new BrowserCodeSandboxError("sandbox-type-error", `Assignment to constant variable "${name}"`);
        slot.value = value;
        return value;
      }
      scope = scope.parent;
    }
    throw new BrowserCodeSandboxError("sandbox-reference-error", `Identifier "${name}" is not defined`);
  }
}

type SignalResult =
  | { readonly type: "normal"; readonly value: unknown }
  | { readonly type: "return"; readonly value: unknown }
  | { readonly type: "break" }
  | { readonly type: "continue" };

type SandboxFn = ((...args: unknown[]) => unknown | Promise<unknown>) & {
  readonly __sandboxFn?: true;
  readonly __ns?: Record<string, unknown>;
};

function makeSandboxRecord(entries?: ReadonlyArray<readonly [string, unknown]>): Record<string, unknown> {
  const obj = Object.create(null) as Record<string, unknown>;
  if (entries) {
    for (const [k, v] of entries) {
      if (!FORBIDDEN_PROPS.has(k)) obj[k] = v;
    }
  }
  return obj;
}

/** Number(value) for sandbox values: primitives convert as in JavaScript; arrays and records go through their string form. */
function toSandboxNumber(value: unknown): number {
  if (value === null || value === undefined || typeof value === "number" || typeof value === "boolean" || typeof value === "string" || typeof value === "bigint") {
    return Number(value);
  }
  return Number(safeToString(value));
}

/** Object reads on a callable see only its explicit namespace, never the function's own properties. */
function propertySource(value: unknown): object | undefined {
  if (typeof value === "function" && Object.hasOwn(value, "__ns")) return (value as SandboxFn).__ns;
  return typeof value === "object" && value !== null ? value : undefined;
}

function recordEntries(value: unknown): [string, unknown][] {
  const source = propertySource(value);
  return isPlainObjectRecord(source) ? Object.entries(source).filter(([key]) => !FORBIDDEN_PROPS.has(key)) : [];
}

function safeToString(value: unknown): string {
  if (typeof value === "string") return value;
  if (
    value === null
    || value === undefined
    || typeof value === "number"
    || typeof value === "boolean"
    || typeof value === "bigint"
  ) {
    return String(value);
  }
  if (value instanceof Error) return value.message;
  if (Array.isArray(value)) return value.map((item) => safeToString(item)).join(",");
  if (typeof value === "object") {
    const rec = value as Record<string, unknown>;
    if (Object.hasOwn(rec, "message") && typeof rec.message === "string") {
      const name = Object.hasOwn(rec, "name") && typeof rec.name === "string" ? rec.name : "";
      return name ? `${name}: ${rec.message}` : rec.message;
    }
    return "[object Object]";
  }
  if (typeof value === "function") return "[Function]";
  return String(value);
}

class SandboxPromise {
  constructor(readonly promise: Promise<unknown>) {
    promise.catch(() => {});
  }
}

function unwrapSandboxPromise(value: unknown): Promise<unknown> {
  return value instanceof SandboxPromise ? value.promise : Promise.resolve(value);
}

class SandboxThrownError extends Error {
  constructor(readonly thrownValue: unknown) {
    super(safeToString(thrownValue));
    this.name = "SandboxThrownError";
  }
}

class Interpreter {
  private steps = 0;
  private depth = 0;
  private browserCalls = 0;
  private hostRefusal: BrowserCodeHostRefusalAbort | undefined;
  readonly logs: string[] = [];

  constructor(
    private readonly api: CodeSandboxApi,
    private readonly dispatch: BrowserCodeDispatcher,
    private readonly limits: typeof CODE_SANDBOX_LIMITS,
  ) {}

  private step(): void {
    if (++this.steps > this.limits.maxSteps) {
      throw new BrowserCodeSandboxError("sandbox-limit", `Execution exceeded ${this.limits.maxSteps} step limit`);
    }
  }

  private assertSize(length: number): void {
    if (length > this.limits.maxCollectionSize) {
      throw new BrowserCodeSandboxError("sandbox-limit", `Collection or string size exceeded ${this.limits.maxCollectionSize} limit`);
    }
  }

  private recordLog(args: unknown[]): void {
    if (this.logs.length >= this.limits.maxPrints) {
      throw new BrowserCodeSandboxError("sandbox-limit", `Output exceeded ${this.limits.maxPrints} log lines`);
    }
    const line = args.map((item) => {
      if (typeof item === "string") return item;
      const safe = toSafeJsonValue(item, 0, this.limits.maxCollectionSize);
      return JSON.stringify(safe) ?? safeToString(item);
    }).join(" ").slice(0, this.limits.maxPrintChars);
    this.logs.push(line);
  }

  createRootEnv(): Env {
    const root = new Env(null, true);
    const markFn = (fn: (...args: unknown[]) => unknown): SandboxFn => Object.assign(fn, { __sandboxFn: true as const });

    const sdk = makeSandboxRecord();
    for (const methodName of this.api.methods) {
      sdk[methodName] = markFn((rawArgs?: unknown) => new SandboxPromise((async () => {
        if (++this.browserCalls > this.limits.maxBrowserCalls) {
          throw new BrowserCodeSandboxError("sandbox-limit", `Exceeded ${this.limits.maxBrowserCalls} browser calls per execution`);
        }
        let safeArgs: Record<string, unknown>;
        if (rawArgs === undefined || rawArgs === null) {
          safeArgs = {};
        } else {
          const cloned = toSafeJsonValue(rawArgs, 0, this.limits.maxCollectionSize);
          if (!isPlainObjectRecord(cloned)) {
            throw new BrowserCodeSandboxError("sandbox-invalid-args", browserCodeArgumentError(methodName, rawArgs));
          }
          safeArgs = Object.fromEntries(Object.entries(cloned));
        }
        const reply = await this.dispatch(methodName, safeArgs);
        if (!reply.ok) {
          if (reply.hostRefused) {
            const abort = new BrowserCodeHostRefusalAbort(reply.error);
            this.hostRefusal ??= abort;
            throw abort;
          }
          throw new SandboxThrownError(makeSandboxRecord([["name", "BrowserCallError"], ["message", reply.error], ["error", reply.error]]));
        }
        return toSafeJsonValue(reply.result, 0, this.limits.maxCollectionSize);
      })()));
    }
    Object.freeze(sdk);

    const logFn = markFn((...args: unknown[]) => {
      this.recordLog(args);
      return undefined;
    });

    const jsonNs = Object.freeze(makeSandboxRecord([
      ["parse", markFn((text: unknown) => {
        if (typeof text !== "string") throw new BrowserCodeSandboxError("sandbox-type-error", "JSON.parse requires a string");
        return toSafeJsonValue(JSON.parse(text), 0, this.limits.maxCollectionSize);
      })],
      ["stringify", markFn((value: unknown, _replacer?: unknown, space?: unknown) => {
        const safe = toSafeJsonValue(value, 0, this.limits.maxCollectionSize);
        const safeSpace = typeof space === "number" || typeof space === "string" ? space : undefined;
        return JSON.stringify(safe, undefined, safeSpace);
      })],
    ]));

    const objectNs = Object.freeze(makeSandboxRecord([
      ["keys", markFn((obj: unknown) => {
        const source = propertySource(obj);
        return isPlainObjectRecord(source) ? Object.keys(source).filter((key) => !FORBIDDEN_PROPS.has(key)) : [];
      })],
      ["values", markFn((obj: unknown) => recordEntries(obj).map(([, value]) => value))],
      ["entries", markFn(recordEntries)],
      ["fromEntries", markFn((entries: unknown) => {
        const out = makeSandboxRecord();
        if (!Array.isArray(entries) && !(entries instanceof Map)) return out;
        for (const pair of entries as Iterable<unknown>) {
          if (Array.isArray(pair) && pair.length >= 2) {
            const key = String(pair[0]);
            if (!FORBIDDEN_PROPS.has(key)) out[key] = pair[1];
          }
        }
        return out;
      })],
      ["assign", markFn((target: unknown, ...sources: unknown[]) => {
        if (!isPlainObjectRecord(target)) throw new BrowserCodeSandboxError("sandbox-type-error", "Object.assign target must be a plain object");
        for (const src of sources) {
          for (const [key, value] of recordEntries(src)) target[key] = value;
        }
        return target;
      })],
      ["hasOwn", markFn((obj: unknown, key: unknown) => {
        const name = String(key);
        assertSafePropertyName(name);
        const source = propertySource(obj);
        return source !== undefined && Object.hasOwn(source, name);
      })],
    ]));

    const arrayNs = Object.freeze(makeSandboxRecord([
      ["isArray", markFn((v: unknown) => Array.isArray(v))],
      ["from", markFn(async (iterable: unknown, mapFn?: unknown) => {
        const arr = iterable instanceof Set || iterable instanceof Map || Array.isArray(iterable) || typeof iterable === "string"
          ? [...(iterable as Iterable<unknown>)]
          : [];
        this.assertSize(arr.length);
        if (typeof mapFn === "function") {
          const mapped: unknown[] = [];
          for (let i = 0; i < arr.length; i++) mapped.push(await this.callUserFn(mapFn, [arr[i], i]));
          return mapped;
        }
        return arr;
      })],
    ]));

    const numberNs = Object.freeze(makeSandboxRecord([
      ["isFinite", markFn((v: unknown) => Number.isFinite(v))],
      ["isNaN", markFn((v: unknown) => Number.isNaN(v))],
      ["isInteger", markFn((v: unknown) => Number.isInteger(v))],
      ["parseInt", markFn((v: unknown, r?: unknown) => Number.parseInt(String(v), r === undefined ? undefined : Number(r)))],
      ["parseFloat", markFn((v: unknown) => Number.parseFloat(String(v)))],
    ]));

    const mathEntries = Object.getOwnPropertyNames(Math)
      .filter((k) => !FORBIDDEN_PROPS.has(k))
      .map((k) => {
        const val = (Math as unknown as Record<string, unknown>)[k];
        return [k, typeof val === "function" ? markFn((...a: unknown[]) => (val as (...x: unknown[]) => unknown)(...a)) : val] as const;
      });
    const mathNs = Object.freeze(makeSandboxRecord(mathEntries));

    const promiseNs = Object.freeze(makeSandboxRecord([
      ["all", markFn((items: unknown) => new SandboxPromise((async () => {
        if (!Array.isArray(items)) return [];
        const results = await Promise.allSettled(items.map((x) => unwrapSandboxPromise(x)));
        for (const r of results) {
          if (r.status === "rejected" && r.reason instanceof BrowserCodeHostRefusalAbort) throw r.reason;
        }
        if (this.hostRefusal) throw this.hostRefusal;
        for (const r of results) {
          if (r.status === "rejected") throw r.reason;
        }
        return results.map((r) => (r as PromiseFulfilledResult<unknown>).value);
      })()))],
      ["allSettled", markFn((items: unknown) => new SandboxPromise((async () => {
        if (!Array.isArray(items)) return [];
        const results = await Promise.allSettled(items.map((x) => unwrapSandboxPromise(x)));
        for (const r of results) {
          if (r.status === "rejected" && r.reason instanceof BrowserCodeHostRefusalAbort) throw r.reason;
        }
        if (this.hostRefusal) throw this.hostRefusal;
        return results.map((r) => r.status === "fulfilled"
          ? makeSandboxRecord([["status", "fulfilled"], ["value", r.value]])
          : makeSandboxRecord([["status", "rejected"], ["reason", r.reason instanceof SandboxThrownError ? r.reason.thrownValue : toSafeJsonValue(r.reason, 0, this.limits.maxCollectionSize)]]));
      })()))],
      ["race", markFn((items: unknown) => new SandboxPromise((async () => {
        const list = Array.isArray(items) ? items : [];
        let refusal: BrowserCodeHostRefusalAbort | undefined;
        const guarded = list.map((x) => unwrapSandboxPromise(x).catch((err) => {
          if (err instanceof BrowserCodeHostRefusalAbort) {
            refusal = err;
            this.hostRefusal ??= err;
          }
          throw err;
        }));
        const winner = await Promise.race(guarded);
        if (this.hostRefusal) throw this.hostRefusal;
        if (refusal) throw refusal;
        return winner;
      })()))],
      ["resolve", markFn((v?: unknown) => new SandboxPromise(unwrapSandboxPromise(v)))],
      ["reject", markFn((r?: unknown) => new SandboxPromise(Promise.reject(r instanceof Error ? r : new SandboxThrownError(r))))],
    ]));

    root.declare(this.api.namespace, sdk, true);
    root.declare("print", logFn, true);
    root.declare("console", Object.freeze(makeSandboxRecord([["log", logFn], ["info", logFn], ["warn", logFn], ["error", logFn]])), true);
    root.declare("JSON", jsonNs, true);
    root.declare("Math", mathNs, true);
    root.declare("Object", objectNs, true);
    root.declare("Array", arrayNs, true);
    // Callable like JavaScript's Number, with its helpers read through the namespace record.
    const numberFn = Object.freeze(Object.assign(markFn((...args: unknown[]) => (args.length === 0 ? 0 : toSandboxNumber(args[0]))), { __ns: numberNs }));
    root.declare("Number", numberFn, true);
    root.declare("Promise", promiseNs, true);
    root.declare("String", markFn((...args: unknown[]) => (args.length === 0 ? "" : safeToString(args[0]))), true);
    root.declare("Boolean", markFn((v: unknown) => Boolean(v)), true);
    root.declare("parseInt", numberNs.parseInt, true);
    root.declare("parseFloat", numberNs.parseFloat, true);
    root.declare("isNaN", markFn((v: unknown) => Number.isNaN(Number(v))), true);
    root.declare("isFinite", markFn((v: unknown) => Number.isFinite(Number(v))), true);
    root.declare("encodeURIComponent", markFn((v: unknown) => encodeURIComponent(String(v))), true);
    root.declare("decodeURIComponent", markFn((v: unknown) => decodeURIComponent(String(v))), true);
    root.declare("Date", Object.freeze(makeSandboxRecord([["now", markFn(() => Date.now())], ["parse", markFn((s: unknown) => Date.parse(String(s)))]])), true);
    root.declare("URL", Object.assign(markFn((input: unknown, base?: unknown) => base === undefined ? new URL(String(input)) : new URL(String(input), String(base))), { __ctor: "URL" as const }), true);
    root.declare("URLSearchParams", Object.assign(markFn((input?: unknown) => new URLSearchParams(input === undefined ? undefined : String(input))), { __ctor: "URLSearchParams" as const }), true);
    root.declare("Set", Object.assign(markFn((input?: unknown) => new Set(Array.isArray(input) ? input : input instanceof Set ? input : undefined)), { __ctor: "Set" as const }), true);
    root.declare("Map", Object.assign(markFn((input?: unknown) => new Map(Array.isArray(input) ? input as Array<[unknown, unknown]> : undefined)), { __ctor: "Map" as const }), true);
    root.declare("RegExp", Object.assign(markFn((pattern: unknown, flags?: unknown) => validateSafeRegex(String(pattern), flags === undefined ? "" : String(flags))), { __ctor: "RegExp" as const }), true);
    root.declare("Error", Object.assign(markFn((msg?: unknown) => makeSandboxRecord([["name", "Error"], ["message", msg === undefined ? "" : String(msg)]])), { __ctor: "Error" as const }), true);
    root.declare("undefined", undefined, true);
    root.declare("NaN", Number.NaN, true);
    root.declare("Infinity", Number.POSITIVE_INFINITY, true);
    return root;
  }

  private async bindPattern(target: Pattern, value: unknown, env: Env, mode: "const" | "let" | "var" | "assign"): Promise<void> {
    const bind = (name: string, val: unknown): void => {
      if (mode === "assign") env.assign(name, val);
      else if (mode === "var") env.declareVar(name, val);
      else env.declare(name, val, mode === "const");
    };
    if (target.type === "id") {
      bind(target.name, value);
      return;
    }
    if (target.type === "array") {
      if (!Array.isArray(value) && typeof value !== "string" && !(value instanceof Set) && !(value instanceof Map)) {
        throw new BrowserCodeSandboxError("sandbox-type-error", "Cannot destructure non-iterable value as array");
      }
      const arr = [...(value as Iterable<unknown>)];
      let idx = 0;
      for (const el of target.elements) {
        if (el === null) { idx++; continue; }
        if (el.rest) {
          await this.bindPattern(el.target, arr.slice(idx), env, mode);
          break;
        }
        let item = idx < arr.length ? arr[idx] : undefined;
        if (item === undefined && el.defaultExpr) item = await this.evalExpr(el.defaultExpr, env);
        await this.bindPattern(el.target, item, env, mode);
        idx++;
      }
      return;
    }
    const source = propertySource(value);
    if (!source) {
      throw new BrowserCodeSandboxError("sandbox-type-error", "Cannot destructure null or primitive value as object");
    }
    const usedKeys = new Set<string>();
    for (const prop of target.props) {
      assertSafePropertyName(prop.key);
      usedKeys.add(prop.key);
      let propVal = Object.hasOwn(source, prop.key) ? (source as Record<string, unknown>)[prop.key] : undefined;
      if (propVal === undefined && prop.defaultExpr) propVal = await this.evalExpr(prop.defaultExpr, env);
      await this.bindPattern(prop.target, propVal, env, mode);
    }
    if (target.rest) {
      const restObj = makeSandboxRecord();
      for (const [k, v] of Object.entries(source)) {
        if (!usedKeys.has(k) && !FORBIDDEN_PROPS.has(k)) restObj[k] = v;
      }
      bind(target.rest, restObj);
    }
  }

  private async callUserFn(fn: unknown, args: unknown[]): Promise<unknown> {
    if (typeof fn !== "function" || !(fn as SandboxFn).__sandboxFn) {
      throw new BrowserCodeSandboxError("sandbox-type-error", "Attempted to call non-callable or restricted host function");
    }
    if (++this.depth > this.limits.maxCallDepth) {
      this.depth--;
      throw new BrowserCodeSandboxError("sandbox-limit", `Call stack depth exceeded ${this.limits.maxCallDepth}`);
    }
    let handedOff = false;
    try {
      const out = await (fn as (...a: unknown[]) => unknown)(...args);
      if (out instanceof SandboxPromise) {
        handedOff = true;
        return new SandboxPromise(out.promise.finally(() => { this.depth--; }));
      }
      return out;
    } finally {
      if (!handedOff) this.depth--;
    }
  }

  private buildFunctionValue(node: { params: ParamSpec[]; body: Stmt[] | Expr; isAsync: boolean }, closureEnv: Env): SandboxFn {
    const fn: SandboxFn = Object.assign((...callArgs: unknown[]) => {
      const invoke = async (): Promise<unknown> => {
        const fnEnv = new Env(closureEnv, true);
        for (let i = 0; i < node.params.length; i++) {
          const p = node.params[i];
          if (!p) continue;
          if (p.rest) {
            await this.bindPattern(p.target, callArgs.slice(i), fnEnv, "let");
            break;
          }
          let val = i < callArgs.length ? callArgs[i] : undefined;
          if (val === undefined && p.defaultExpr) val = await this.evalExpr(p.defaultExpr, fnEnv);
          await this.bindPattern(p.target, val, fnEnv, "let");
        }
        if (Array.isArray(node.body)) {
          const res = await this.execBlock(node.body, fnEnv);
          return res.type === "return" ? res.value : undefined;
        }
        return this.evalExpr(node.body, fnEnv);
      };
      return node.isAsync ? new SandboxPromise(invoke()) : invoke();
    }, { __sandboxFn: true as const });
    return fn;
  }

  async runProgram(stmts: Stmt[]): Promise<unknown> {
    const rootEnv = this.createRootEnv();
    const firstStmt = stmts[0];
    if (stmts.length === 1 && firstStmt?.type === "expr" && firstStmt.expr.type === "fn" && firstStmt.expr.params.length === 0) {
      const fn = this.buildFunctionValue(firstStmt.expr, rootEnv);
      const raw = await this.callUserFn(fn, []);
      const resolved = raw instanceof SandboxPromise ? await raw.promise : raw;
      if (this.hostRefusal) throw this.hostRefusal;
      return toSafeJsonValue(resolved, 0, this.limits.maxCollectionSize) ?? null;
    }
    for (const stmt of stmts) {
      if (stmt.type === "fn") rootEnv.declareVar(stmt.name, this.buildFunctionValue(stmt, rootEnv));
    }
    let lastExprValue: unknown;
    let sawReturn = false;
    for (let i = 0; i < stmts.length; i++) {
      const stmt = stmts[i];
      if (!stmt || stmt.type === "fn") continue;
      if (i === stmts.length - 1 && stmt.type === "expr") {
        lastExprValue = await this.evalExpr(stmt.expr, rootEnv);
        break;
      }
      const res = await this.execStmt(stmt, rootEnv);
      if (res.type === "return") {
        sawReturn = true;
        lastExprValue = res.value;
        break;
      }
      if (res.type === "break" || res.type === "continue") {
        throw new BrowserCodeSandboxError("sandbox-syntax-error", `Illegal ${res.type} statement`);
      }
    }
    void sawReturn;
    if (this.hostRefusal) throw this.hostRefusal;
    return toSafeJsonValue(lastExprValue, 0, this.limits.maxCollectionSize) ?? null;
  }

  private async execBlock(stmts: Stmt[], env: Env): Promise<SignalResult> {
    for (const stmt of stmts) {
      if (stmt.type === "fn") env.declareVar(stmt.name, this.buildFunctionValue(stmt, env));
    }
    for (const stmt of stmts) {
      if (stmt.type === "fn") continue;
      const res = await this.execStmt(stmt, env);
      if (res.type !== "normal") return res;
    }
    return { type: "normal", value: undefined };
  }

  private async execStmt(stmt: Stmt, env: Env): Promise<SignalResult> {
    this.step();
    switch (stmt.type) {
      case "empty":
      case "fn":
        return { type: "normal", value: undefined };
      case "block":
        return this.execBlock(stmt.body, new Env(env));
      case "var":
        for (const decl of stmt.decls) {
          const val = decl.init ? await this.evalExpr(decl.init, env) : undefined;
          await this.bindPattern(decl.target, val, env, stmt.kind);
        }
        return { type: "normal", value: undefined };
      case "expr":
        await this.evalExpr(stmt.expr, env);
        return { type: "normal", value: undefined };
      case "return":
        return { type: "return", value: stmt.arg ? await this.evalExpr(stmt.arg, env) : undefined };
      case "break":
        return { type: "break" };
      case "continue":
        return { type: "continue" };
      case "throw":
        throw new SandboxThrownError(await this.evalExpr(stmt.arg, env));
      case "if": {
        const cond = Boolean(await this.evalExpr(stmt.test, env));
        if (cond) return this.execStmt(stmt.consequent, env);
        if (stmt.alternate) return this.execStmt(stmt.alternate, env);
        return { type: "normal", value: undefined };
      }
      case "while": {
        while (await this.evalExpr(stmt.test, env)) {
          this.step();
          const res = await this.execStmt(stmt.body, env);
          if (res.type === "return") return res;
          if (res.type === "break") break;
        }
        return { type: "normal", value: undefined };
      }
      case "doWhile": {
        do {
          this.step();
          const res = await this.execStmt(stmt.body, env);
          if (res.type === "return") return res;
          if (res.type === "break") break;
        } while (await this.evalExpr(stmt.test, env));
        return { type: "normal", value: undefined };
      }
      case "for": {
        const loopEnv = new Env(env);
        if (stmt.init) {
          if ("type" in stmt.init && (stmt.init.type === "var" || stmt.init.type === "block" || stmt.init.type === "expr")) {
            await this.execStmt(stmt.init, loopEnv);
          } else {
            await this.evalExpr(stmt.init as Expr, loopEnv);
          }
        }
        while (!stmt.test || (await this.evalExpr(stmt.test, loopEnv))) {
          this.step();
          const res = await this.execStmt(stmt.body, new Env(loopEnv));
          if (res.type === "return") return res;
          if (res.type === "break") break;
          if (stmt.update) await this.evalExpr(stmt.update, loopEnv);
        }
        return { type: "normal", value: undefined };
      }
      case "forEach": {
        const targetVal = await this.evalExpr(stmt.rhs, env);
        const source = propertySource(targetVal);
        const items: unknown[] = stmt.kind === "in"
          ? (source ? Object.keys(source).filter((k) => !FORBIDDEN_PROPS.has(k)) : [])
          : (Array.isArray(targetVal) || typeof targetVal === "string" || targetVal instanceof Set || targetVal instanceof Map
            ? [...(targetVal as Iterable<unknown>)]
            : []);
        for (const item of items) {
          this.step();
          const iterEnv = new Env(env);
          await this.bindPattern(stmt.target, item, iterEnv, stmt.varKind ?? "assign");
          const res = await this.execStmt(stmt.body, iterEnv);
          if (res.type === "return") return res;
          if (res.type === "break") break;
        }
        return { type: "normal", value: undefined };
      }
      case "switch": {
        const disc = await this.evalExpr(stmt.disc, env);
        const switchEnv = new Env(env);
        let matched = false;
        let defaultIdx = -1;
        for (let i = 0; i < stmt.cases.length; i++) {
          const c = stmt.cases[i];
          if (!c?.test) { defaultIdx = i; continue; }
          if (await this.evalExpr(c.test, switchEnv) === disc) {
            matched = true;
            for (let j = i; j < stmt.cases.length; j++) {
              const branchCase = stmt.cases[j];
              if (!branchCase) continue;
              const res = await this.execBlock(branchCase.body, switchEnv);
              if (res.type === "return") return res;
              if (res.type === "break") return { type: "normal", value: undefined };
            }
            return { type: "normal", value: undefined };
          }
        }
        if (!matched && defaultIdx !== -1) {
          for (let j = defaultIdx; j < stmt.cases.length; j++) {
            const defCase = stmt.cases[j];
            if (!defCase) continue;
            const res = await this.execBlock(defCase.body, switchEnv);
            if (res.type === "return") return res;
            if (res.type === "break") return { type: "normal", value: undefined };
          }
        }
        return { type: "normal", value: undefined };
      }
      case "try": {
        let pendingResult: SignalResult = { type: "normal", value: undefined };
        let unhandled: unknown;
        let hasUnhandled = false;
        try {
          pendingResult = await this.execBlock(stmt.block, new Env(env));
        } catch (err) {
          if (err instanceof BrowserCodeHostRefusalAbort) throw err;
          if (err instanceof BrowserCodeSandboxError && err.code === "sandbox-limit") throw err;
          if (stmt.catchBlock) {
            const catchEnv = new Env(env);
            if (stmt.catchParam) {
              const caughtVal = err instanceof SandboxThrownError
                ? err.thrownValue
                : toSafeJsonValue(err, 0, this.limits.maxCollectionSize);
              await this.bindPattern(stmt.catchParam, caughtVal, catchEnv, "let");
            }
            try {
              pendingResult = await this.execBlock(stmt.catchBlock, catchEnv);
            } catch (catchErr) {
              if (catchErr instanceof BrowserCodeHostRefusalAbort) throw catchErr;
              if (catchErr instanceof BrowserCodeSandboxError && catchErr.code === "sandbox-limit") throw catchErr;
              unhandled = catchErr;
              hasUnhandled = true;
            }
          } else {
            unhandled = err;
            hasUnhandled = true;
          }
        }
        if (stmt.finallyBlock) {
          const finRes = await this.execBlock(stmt.finallyBlock, new Env(env));
          if (finRes.type !== "normal") return finRes;
        }
        if (hasUnhandled) throw unhandled;
        return pendingResult;
      }
    }
  }

  private async evalArgs(args: Array<{ spread: boolean; expr: Expr }>, env: Env): Promise<unknown[]> {
    const out: unknown[] = [];
    for (const a of args) {
      const val = await this.evalExpr(a.expr, env);
      if (a.spread) {
        if (!Array.isArray(val) && !(val instanceof Set) && typeof val !== "string") {
          throw new BrowserCodeSandboxError("sandbox-type-error", "Spread argument must be iterable");
        }
        out.push(...(val as Iterable<unknown>));
        this.assertSize(out.length);
      } else {
        out.push(val);
      }
    }
    return out;
  }

  private async resolvePropName(node: { prop: Expr; computed: boolean }, env: Env): Promise<string | number> {
    if (!node.computed) return (node.prop as { type: "lit"; value: string }).value;
    const raw = await this.evalExpr(node.prop, env);
    if (typeof raw === "number") return raw;
    const key = String(raw);
    assertSafePropertyName(key);
    return key;
  }

  private readMember(obj: unknown, key: string | number, optional: boolean): unknown {
    if (obj === null || obj === undefined) {
      if (optional) return undefined;
      throw new BrowserCodeSandboxError("sandbox-type-error", `Cannot read properties of ${String(obj)} (reading ${JSON.stringify(key)})`);
    }
    if (typeof key === "string") assertSafePropertyName(key);
    if (Array.isArray(obj)) {
      if (key === "length") return obj.length;
      if (key === "index" && Object.hasOwn(obj, "index")) return (obj as unknown as Record<string, unknown>).index;
      if (key === "groups" && Object.hasOwn(obj, "groups")) return (obj as unknown as Record<string, unknown>).groups;
      if (typeof key === "number" && Number.isInteger(key) && key >= 0 && key < obj.length) return obj[key];
      if (typeof key === "string" && /^\d+$/.test(key)) return obj[Number(key)];
      return undefined;
    }
    if (typeof obj === "string") {
      if (key === "length") return obj.length;
      if (typeof key === "number" && Number.isInteger(key) && key >= 0 && key < obj.length) return obj[key];
      if (typeof key === "string" && /^\d+$/.test(key)) return obj[Number(key)];
      return undefined;
    }
    if (obj instanceof Set || obj instanceof Map) {
      if (key === "size") return obj.size;
      return undefined;
    }
    if (obj instanceof URL) {
      const allowedUrlProps = new Set(["href", "origin", "protocol", "hostname", "host", "port", "pathname", "search", "searchParams", "hash"]);
      return typeof key === "string" && allowedUrlProps.has(key) ? (obj as unknown as Record<string, unknown>)[key] : undefined;
    }
    const source = propertySource(obj);
    if (source) {
      const k = String(key);
      assertSafePropertyName(k);
      return Object.hasOwn(source, k) ? (source as Record<string, unknown>)[k] : undefined;
    }
    return undefined;
  }

  private async evalMethodCall(receiver: unknown, propName: string, args: unknown[], optional: boolean): Promise<unknown> {
    if (receiver === null || receiver === undefined) {
      if (optional) return undefined;
      throw new BrowserCodeSandboxError("sandbox-type-error", `Cannot call method "${propName}" on ${String(receiver)}`);
    }
    assertSafePropertyName(propName);

    if (receiver instanceof SandboxPromise) {
      if (propName === "then") {
        return new SandboxPromise(receiver.promise.then(
          async (val) => (typeof args[0] === "function" ? unwrapSandboxPromise(await this.callUserFn(args[0], [val])) : val),
          async (err) => {
            if (err instanceof BrowserCodeHostRefusalAbort) throw err;
            if (err instanceof BrowserCodeSandboxError && err.code === "sandbox-limit") throw err;
            if (typeof args[1] === "function") {
              const val = err instanceof SandboxThrownError ? err.thrownValue : toSafeJsonValue(err, 0, this.limits.maxCollectionSize);
              return unwrapSandboxPromise(await this.callUserFn(args[1], [val]));
            }
            throw err;
          },
        ));
      }
      if (propName === "catch") {
        return new SandboxPromise(receiver.promise.catch(async (err) => {
          if (err instanceof BrowserCodeHostRefusalAbort) throw err;
          if (err instanceof BrowserCodeSandboxError && err.code === "sandbox-limit") throw err;
          if (typeof args[0] === "function") {
            const val = err instanceof SandboxThrownError ? err.thrownValue : toSafeJsonValue(err, 0, this.limits.maxCollectionSize);
            return unwrapSandboxPromise(await this.callUserFn(args[0], [val]));
          }
          throw err;
        }));
      }
      if (propName === "finally") {
        return new SandboxPromise(receiver.promise.finally(async () => {
          if (typeof args[0] === "function") await unwrapSandboxPromise(await this.callUserFn(args[0], []));
        }));
      }
      throw new BrowserCodeSandboxError("sandbox-type-error", `Promise.${propName} is not supported in browser sandbox`);
    }

    if (Array.isArray(receiver)) {
      switch (propName) {
        case "includes": return receiver.includes(args[0]);
        case "indexOf": return receiver.indexOf(args[0], args[1] === undefined ? undefined : Number(args[1]));
        case "lastIndexOf": return receiver.lastIndexOf(args[0]);
        case "at": return receiver.at(Number(args[0] ?? 0));
        case "slice": return receiver.slice(args[0] === undefined ? undefined : Number(args[0]), args[1] === undefined ? undefined : Number(args[1]));
        case "concat": {
          const joined = receiver.concat(...args);
          this.assertSize(joined.length);
          return joined;
        }
        case "join": {
          const out = receiver.join(args[0] === undefined ? "," : String(args[0]));
          this.assertSize(out.length);
          return out;
        }
        case "push": {
          const next = receiver.push(...args);
          this.assertSize(next);
          return next;
        }
        case "pop": return receiver.pop();
        case "shift": return receiver.shift();
        case "unshift": {
          const next = receiver.unshift(...args);
          this.assertSize(next);
          return next;
        }
        case "reverse": return receiver.reverse();
        case "flat": {
          const flattened = receiver.flat(args[0] === undefined ? 1 : Math.min(8, Number(args[0])));
          this.assertSize(flattened.length);
          return flattened;
        }
        case "map": {
          const out: unknown[] = [];
          for (let i = 0; i < receiver.length; i++) out.push(await this.callUserFn(args[0], [receiver[i], i, receiver]));
          return out;
        }
        case "filter": {
          const out: unknown[] = [];
          for (let i = 0; i < receiver.length; i++) {
            if (await this.callUserFn(args[0], [receiver[i], i, receiver])) out.push(receiver[i]);
          }
          return out;
        }
        case "find": {
          for (let i = 0; i < receiver.length; i++) {
            if (await this.callUserFn(args[0], [receiver[i], i, receiver])) return receiver[i];
          }
          return undefined;
        }
        case "findIndex": {
          for (let i = 0; i < receiver.length; i++) {
            if (await this.callUserFn(args[0], [receiver[i], i, receiver])) return i;
          }
          return -1;
        }
        case "some": {
          for (let i = 0; i < receiver.length; i++) {
            if (await this.callUserFn(args[0], [receiver[i], i, receiver])) return true;
          }
          return false;
        }
        case "every": {
          for (let i = 0; i < receiver.length; i++) {
            if (!await this.callUserFn(args[0], [receiver[i], i, receiver])) return false;
          }
          return true;
        }
        case "forEach": {
          for (let i = 0; i < receiver.length; i++) await this.callUserFn(args[0], [receiver[i], i, receiver]);
          return undefined;
        }
        case "reduce": {
          let i = 0;
          let acc = args.length >= 2 ? args[1] : receiver[i++];
          if (args.length < 2 && receiver.length === 0) {
            throw new BrowserCodeSandboxError("sandbox-type-error", "Reduce of empty array with no initial value");
          }
          for (; i < receiver.length; i++) acc = await this.callUserFn(args[0], [acc, receiver[i], i, receiver]);
          return acc;
        }
        case "flatMap": {
          const out: unknown[] = [];
          for (let i = 0; i < receiver.length; i++) {
            const mapped = await this.callUserFn(args[0], [receiver[i], i, receiver]);
            if (Array.isArray(mapped)) out.push(...mapped);
            else out.push(mapped);
            this.assertSize(out.length);
          }
          return out;
        }
        case "sort": {
          if (args[0] === undefined) {
            return receiver.sort();
          }
          const copy = [...receiver];
          const pairs: Array<{ item: unknown; index: number }> = copy.map((item, index) => ({ item, index }));
          // Async comparator insertion sort keeps step accounting bounded cleanly.
          for (let i = 1; i < pairs.length; i++) {
            const current = pairs[i];
            if (!current) continue;
            let j = i - 1;
            while (j >= 0) {
              const prev = pairs[j];
              if (!prev || Number(await this.callUserFn(args[0], [prev.item, current.item])) <= 0) break;
              this.step();
              pairs[j + 1] = prev;
              j--;
            }
            pairs[j + 1] = current;
          }
          for (let i = 0; i < pairs.length; i++) {
            const entry = pairs[i];
            if (entry) receiver[i] = entry.item;
          }
          return receiver;
        }
        default:
          throw new BrowserCodeSandboxError("sandbox-type-error", `Array.${propName} is not supported in browser sandbox`);
      }
    }

    if (typeof receiver === "string") {
      switch (propName) {
        case "trim": return receiver.trim();
        case "trimStart": return receiver.trimStart();
        case "trimEnd": return receiver.trimEnd();
        case "toLowerCase": return receiver.toLowerCase();
        case "toUpperCase": return receiver.toUpperCase();
        case "slice": return receiver.slice(args[0] === undefined ? undefined : Number(args[0]), args[1] === undefined ? undefined : Number(args[1]));
        case "substring": return receiver.substring(Number(args[0] ?? 0), args[1] === undefined ? undefined : Number(args[1]));
        case "split": {
          const sep = args[0] instanceof RegExp ? args[0] : String(args[0] ?? "");
          const lim = args[1] === undefined ? undefined : Number(args[1]);
          const parts = receiver.split(sep, lim);
          this.assertSize(parts.length);
          return parts;
        }
        case "includes": return receiver.includes(String(args[0] ?? ""), args[1] === undefined ? undefined : Number(args[1]));
        case "startsWith": return receiver.startsWith(String(args[0] ?? ""), args[1] === undefined ? undefined : Number(args[1]));
        case "endsWith": return receiver.endsWith(String(args[0] ?? ""), args[1] === undefined ? undefined : Number(args[1]));
        case "indexOf": return receiver.indexOf(String(args[0] ?? ""), args[1] === undefined ? undefined : Number(args[1]));
        case "lastIndexOf": return receiver.lastIndexOf(String(args[0] ?? ""), args[1] === undefined ? undefined : Number(args[1]));
        case "repeat": {
          const count = Math.max(0, Math.floor(Number(args[0] ?? 0)));
          this.assertSize(receiver.length * count);
          return receiver.repeat(count);
        }
        case "padStart": {
          const len = Math.floor(Number(args[0] ?? 0));
          this.assertSize(len);
          return receiver.padStart(len, args[1] === undefined ? undefined : String(args[1]));
        }
        case "padEnd": {
          const len = Math.floor(Number(args[0] ?? 0));
          this.assertSize(len);
          return receiver.padEnd(len, args[1] === undefined ? undefined : String(args[1]));
        }
        case "replace": {
          const target = args[0] instanceof RegExp ? args[0] : String(args[0] ?? "");
          const out = receiver.replace(target, String(args[1] ?? ""));
          this.assertSize(out.length);
          return out;
        }
        case "replaceAll": {
          const target = args[0] instanceof RegExp ? args[0] : String(args[0] ?? "");
          const out = receiver.replaceAll(target, String(args[1] ?? ""));
          this.assertSize(out.length);
          return out;
        }
        case "match": {
          const re = args[0] instanceof RegExp ? args[0] : validateSafeRegex(String(args[0] ?? ""));
          const matched = receiver.match(re);
          return matched ? this.safeRegexMatchResult(matched) : null;
        }
        case "matchAll": {
          const re = args[0] instanceof RegExp ? args[0] : validateSafeRegex(String(args[0] ?? ""), "g");
          if (!re.global) throw new BrowserCodeSandboxError("sandbox-type-error", "matchAll requires a global RegExp");
          const out: unknown[] = [];
          for (const m of receiver.matchAll(re)) {
            out.push(this.safeRegexMatchResult(m));
            this.assertSize(out.length);
          }
          return out;
        }
        case "search": {
          const re = args[0] instanceof RegExp ? args[0] : validateSafeRegex(String(args[0] ?? ""));
          return receiver.search(re);
        }
        case "at": return receiver.at(Number(args[0] ?? 0));
        case "charAt": return receiver.charAt(Number(args[0] ?? 0));
        case "charCodeAt": return receiver.charCodeAt(Number(args[0] ?? 0));
        default:
          throw new BrowserCodeSandboxError("sandbox-type-error", `String.${propName} is not supported in browser sandbox`);
      }
    }

    if (typeof receiver === "number") {
      if (propName === "toFixed") return receiver.toFixed(args[0] === undefined ? undefined : Number(args[0]));
      if (propName === "toString") return receiver.toString(args[0] === undefined ? undefined : Number(args[0]));
      throw new BrowserCodeSandboxError("sandbox-type-error", `Number.${propName} is not supported in browser sandbox`);
    }

    if (receiver instanceof RegExp) {
      if (propName === "test") return receiver.test(String(args[0] ?? ""));
      if (propName === "exec") {
        const matched = receiver.exec(String(args[0] ?? ""));
        return matched ? this.safeRegexMatchResult(matched) : null;
      }
      throw new BrowserCodeSandboxError("sandbox-type-error", `RegExp.${propName} is not supported in browser sandbox`);
    }

    if (receiver instanceof Set) {
      switch (propName) {
        case "has": return receiver.has(args[0]);
        case "add": { this.assertSize(receiver.size + 1); receiver.add(args[0]); return receiver; }
        case "delete": return receiver.delete(args[0]);
        case "clear": receiver.clear(); return undefined;
        case "values":
        case "keys": return [...receiver.values()];
        default: throw new BrowserCodeSandboxError("sandbox-type-error", `Set.${propName} is not supported in browser sandbox`);
      }
    }

    if (receiver instanceof Map) {
      switch (propName) {
        case "get": return receiver.get(args[0]);
        case "has": return receiver.has(args[0]);
        case "set": { this.assertSize(receiver.size + 1); receiver.set(args[0], args[1]); return receiver; }
        case "delete": return receiver.delete(args[0]);
        case "clear": receiver.clear(); return undefined;
        case "keys": return [...receiver.keys()];
        case "values": return [...receiver.values()];
        case "entries": return [...receiver.entries()];
        default: throw new BrowserCodeSandboxError("sandbox-type-error", `Map.${propName} is not supported in browser sandbox`);
      }
    }

    if (receiver instanceof URLSearchParams) {
      switch (propName) {
        case "get": return receiver.get(String(args[0] ?? ""));
        case "getAll": return receiver.getAll(String(args[0] ?? ""));
        case "has": return receiver.has(String(args[0] ?? ""));
        case "set": receiver.set(String(args[0] ?? ""), String(args[1] ?? "")); return undefined;
        case "append": receiver.append(String(args[0] ?? ""), String(args[1] ?? "")); return undefined;
        case "delete": receiver.delete(String(args[0] ?? "")); return undefined;
        case "toString": return receiver.toString();
        case "entries": return [...receiver.entries()];
        default: throw new BrowserCodeSandboxError("sandbox-type-error", `URLSearchParams.${propName} is not supported in browser sandbox`);
      }
    }

    if (receiver instanceof URL) {
      if (propName === "toString") return receiver.toString();
      throw new BrowserCodeSandboxError("sandbox-type-error", `URL.${propName} is not supported in browser sandbox`);
    }

    const source = propertySource(receiver);
    if (source) {
      const fn = Object.hasOwn(source, propName) ? (source as Record<string, unknown>)[propName] : undefined;
      if (fn === undefined && optional) return undefined;
      return this.callUserFn(fn, args);
    }

    throw new BrowserCodeSandboxError("sandbox-type-error", `${propName} is not a function`);
  }

  private safeRegexMatchResult(match: RegExpMatchArray): unknown[] {
    const out: unknown[] = [...match];
    const groups = match.groups ? makeSandboxRecord(Object.entries(match.groups)) : undefined;
    Object.defineProperty(out, "index", { value: match.index, enumerable: true });
    if (groups) Object.defineProperty(out, "groups", { value: groups, enumerable: true });
    return out;
  }

  private writeMember(obj: unknown, key: string | number, value: unknown): unknown {
    if (typeof obj !== "object" || obj === null) {
      throw new BrowserCodeSandboxError("sandbox-type-error", `Cannot set property ${JSON.stringify(key)} on ${String(obj)}`);
    }
    if (typeof key === "string") assertSafePropertyName(key);
    if (Array.isArray(obj)) {
      if (typeof key === "number" && Number.isInteger(key) && key >= 0) {
        this.assertSize(key + 1);
        obj[key] = value;
        return value;
      }
      if (typeof key === "string" && /^\d+$/.test(key)) {
        const index = Number(key);
        this.assertSize(index + 1);
        obj[index] = value;
        return value;
      }
      throw new BrowserCodeSandboxError("sandbox-type-error", "Arbitrary property assignment on Array is not supported");
    }
    if (!isPlainObjectRecord(obj)) {
      throw new BrowserCodeSandboxError("sandbox-type-error", "Property assignment is only permitted on plain objects");
    }
    const prop = String(key);
    assertSafePropertyName(prop);
    obj[prop] = value;
    return value;
  }

  private async evalExpr(expr: Expr, env: Env): Promise<unknown> {
    this.step();
    switch (expr.type) {
      case "lit":
        return expr.value;
      case "regex":
        return new RegExp(expr.compiled.source, expr.compiled.flags);
      case "id": {
        assertSafePropertyName(expr.name);
        if (FORBIDDEN_GLOBALS.has(expr.name) && !env.lookup(expr.name)) {
          throw new BrowserCodeSandboxError("sandbox-reference-error", `Restricted host identifier "${expr.name}" is not available`);
        }
        const slot = env.lookup(expr.name);
        if (!slot) throw new BrowserCodeSandboxError("sandbox-reference-error", `Identifier "${expr.name}" is not defined`);
        return slot.value;
      }
      case "fn":
        return this.buildFunctionValue(expr, env);
      case "array": {
        const out: unknown[] = [];
        for (const el of expr.elements) {
          if (el === null) {
            out.push(undefined);
          } else if (el.spread) {
            const val = await this.evalExpr(el.expr, env);
            if (!Array.isArray(val) && !(val instanceof Set) && typeof val !== "string") {
              throw new BrowserCodeSandboxError("sandbox-type-error", "Spread element must be iterable");
            }
            out.push(...(val as Iterable<unknown>));
          } else {
            out.push(await this.evalExpr(el.expr, env));
          }
          this.assertSize(out.length);
        }
        return out;
      }
      case "object": {
        const out = makeSandboxRecord();
        for (const prop of expr.props) {
          if (prop.kind === "spread") {
            const src = propertySource(await this.evalExpr(prop.expr, env));
            if (src) {
              for (const [k, v] of Object.entries(src)) {
                if (!FORBIDDEN_PROPS.has(k)) out[k] = v;
              }
            }
          } else {
            const key = prop.computed ? String(await this.evalExpr(prop.key, env)) : String((prop.key as { type: "lit"; value: string }).value);
            assertSafePropertyName(key);
            out[key] = await this.evalExpr(prop.value, env);
          }
        }
        return out;
      }
      case "tpl": {
        let out = expr.quasis[0]?.cooked ?? "";
        for (let i = 0; i < expr.exprs.length; i++) {
          const sub = expr.exprs[i];
          const val = sub ? await this.evalExpr(sub, env) : undefined;
          out += safeToString(val) + (expr.quasis[i + 1]?.cooked ?? "");
          this.assertSize(out.length);
        }
        return out;
      }
      case "unary": {
        const v = await this.evalExpr(expr.arg, env);
        switch (expr.op) {
          case "!": return !v;
          case "-": return -(v as number);
          case "+": return +(v as number);
          case "~": return ~(v as number);
          case "typeof": return typeof v;
          case "void": return undefined;
          default: throw new BrowserCodeSandboxError("sandbox-syntax-error", `Unsupported unary operator ${expr.op}`);
        }
      }
      case "await": {
        const awaited = await this.evalExpr(expr.arg, env);
        return awaited instanceof SandboxPromise ? awaited.promise : awaited;
      }
      case "update": {
        const delta = expr.op === "++" ? 1 : -1;
        if (expr.arg.type === "id") {
          const prev = Number(await this.evalExpr(expr.arg, env));
          const next = prev + delta;
          env.assign(expr.arg.name, next);
          return expr.prefix ? next : prev;
        }
        if (expr.arg.type === "member") {
          const obj = await this.evalExpr(expr.arg.obj, env);
          const key = await this.resolvePropName(expr.arg, env);
          const prev = Number(this.readMember(obj, key, false));
          const next = prev + delta;
          this.writeMember(obj, key, next);
          return expr.prefix ? next : prev;
        }
        throw new BrowserCodeSandboxError("sandbox-syntax-error", "Invalid update target");
      }
      case "binary": {
        if (expr.op === "&&") {
          const l = await this.evalExpr(expr.left, env);
          return l ? this.evalExpr(expr.right, env) : l;
        }
        if (expr.op === "||") {
          const l = await this.evalExpr(expr.left, env);
          return l ? l : this.evalExpr(expr.right, env);
        }
        if (expr.op === "??") {
          const l = await this.evalExpr(expr.left, env);
          return l !== null && l !== undefined ? l : this.evalExpr(expr.right, env);
        }
        const l = await this.evalExpr(expr.left, env);
        const r = await this.evalExpr(expr.right, env);
        switch (expr.op) {
          case "+": {
            if (
              typeof l === "string"
              || typeof r === "string"
              || (typeof l === "object" && l !== null && Object.getPrototypeOf(l) === null)
              || (typeof r === "object" && r !== null && Object.getPrototypeOf(r) === null)
            ) {
              const s = safeToString(l) + safeToString(r);
              this.assertSize(s.length);
              return s;
            }
            const res: unknown = (l as never) + (r as never);
            if (typeof res === "string") this.assertSize(res.length);
            return res;
          }
          case "-": return (l as number) - (r as number);
          case "*": return (l as number) * (r as number);
          case "/": return (l as number) / (r as number);
          case "%": return (l as number) % (r as number);
          case "**": return (l as number) ** (r as number);
          case "===": return l === r;
          case "!==": return l !== r;
          // biome-ignore lint/suspicious/noDoubleEquals: intentional JS == semantics in AST interpreter
          case "==": return l == r;
          // biome-ignore lint/suspicious/noDoubleEquals: intentional JS != semantics in AST interpreter
          case "!=": return l != r;
          case "<": return (l as number) < (r as number);
          case "<=": return (l as number) <= (r as number);
          case ">": return (l as number) > (r as number);
          case ">=": return (l as number) >= (r as number);
          case "&": return (l as number) & (r as number);
          case "|": return (l as number) | (r as number);
          case "^": return (l as number) ^ (r as number);
          case "<<": return (l as number) << (r as number);
          case ">>": return (l as number) >> (r as number);
          case ">>>": return (l as number) >>> (r as number);
          case "in": {
            const key = String(l);
            if (FORBIDDEN_PROPS.has(key)) return false;
            const source = propertySource(r);
            return source !== undefined && Object.hasOwn(source, key);
          }
          default:
            throw new BrowserCodeSandboxError("sandbox-syntax-error", `Unsupported binary operator ${expr.op}`);
        }
      }
      case "cond":
        return (await this.evalExpr(expr.test, env))
          ? this.evalExpr(expr.consequent, env)
          : this.evalExpr(expr.alternate, env);
      case "seq": {
        let last: unknown;
        for (const item of expr.exprs) last = await this.evalExpr(item, env);
        return last;
      }
      case "assign": {
        const applyOp = async (current: unknown): Promise<unknown> => {
          if (expr.op === "=") return this.evalExpr(expr.right, env);
          if (expr.op === "??=") return current !== null && current !== undefined ? current : this.evalExpr(expr.right, env);
          if (expr.op === "||=") return current ? current : this.evalExpr(expr.right, env);
          if (expr.op === "&&=") return current ? this.evalExpr(expr.right, env) : current;
          const r = await this.evalExpr(expr.right, env);
          switch (expr.op) {
            case "+=": {
              if (
                typeof current === "string"
                || typeof r === "string"
                || (typeof current === "object" && current !== null && Object.getPrototypeOf(current) === null)
                || (typeof r === "object" && r !== null && Object.getPrototypeOf(r) === null)
              ) {
                const s = safeToString(current) + safeToString(r);
                this.assertSize(s.length);
                return s;
              }
              const out: unknown = (current as never) + (r as never);
              if (typeof out === "string") this.assertSize(out.length);
              return out;
            }
            case "-=": return (current as number) - (r as number);
            case "*=": return (current as number) * (r as number);
            case "/=": return (current as number) / (r as number);
            case "%=": return (current as number) % (r as number);
            default: throw new BrowserCodeSandboxError("sandbox-syntax-error", `Unsupported assignment operator ${expr.op}`);
          }
        };
        if (expr.left.type === "id") {
          const curVal = expr.op === "=" ? undefined : env.lookup(expr.left.name)?.value;
          const next = await applyOp(curVal);
          return env.assign(expr.left.name, next);
        }
        if (expr.left.type === "member") {
          const obj = await this.evalExpr(expr.left.obj, env);
          const key = await this.resolvePropName(expr.left, env);
          const curVal = expr.op === "=" ? undefined : this.readMember(obj, key, false);
          const next = await applyOp(curVal);
          return this.writeMember(obj, key, next);
        }
        throw new BrowserCodeSandboxError("sandbox-syntax-error", "Invalid assignment target");
      }
      case "member": {
        const obj = await this.evalExpr(expr.obj, env);
        if (expr.optional && (obj === null || obj === undefined)) return undefined;
        const key = await this.resolvePropName(expr, env);
        return this.readMember(obj, key, expr.optional);
      }
      case "call": {
        if (expr.callee.type === "member") {
          const obj = await this.evalExpr(expr.callee.obj, env);
          if ((expr.callee.optional || expr.optional) && (obj === null || obj === undefined)) return undefined;
          const key = await this.resolvePropName(expr.callee, env);
          const args = await this.evalArgs(expr.args, env);
          return this.evalMethodCall(obj, String(key), args, expr.callee.optional || expr.optional);
        }
        const fn = await this.evalExpr(expr.callee, env);
        if (expr.optional && (fn === null || fn === undefined)) return undefined;
        const args = await this.evalArgs(expr.args, env);
        return this.callUserFn(fn, args);
      }
      case "new": {
        const target = await this.evalExpr(expr.callee, env) as { __ctor?: string };
        const ctor = target?.__ctor;
        if (ctor !== "URL" && ctor !== "URLSearchParams" && ctor !== "Set" && ctor !== "Map" && ctor !== "RegExp" && ctor !== "Error") {
          throw new BrowserCodeSandboxError("sandbox-type-error", "Constructing arbitrary classes is not allowed in browser sandbox");
        }
        const args = await this.evalArgs(expr.args, env);
        return this.callUserFn(target, args);
      }
    }
  }
}

/** Parse and run code inside the air-gapped pure-TS AST evaluator with deterministic resource caps. */
export async function runCodeInSandbox(
  api: CodeSandboxApi,
  code: string,
  dispatch: BrowserCodeDispatcher,
  overrides: Partial<typeof CODE_SANDBOX_LIMITS> = {},
): Promise<{ readonly value: unknown; readonly logs: string[] }> {
  const limits = { ...CODE_SANDBOX_LIMITS, ...overrides };
  if (typeof code !== "string" || code.trim().length === 0 || code.length > limits.maxCodeChars) {
    throw new BrowserCodeSandboxError("sandbox-invalid-code", `Code must be a non-empty string of at most ${limits.maxCodeChars} characters`);
  }
  const lexer = new Lexer(code);
  const parser = new Parser(lexer);
  const stmts = parser.parseProgram();
  const interpreter = new Interpreter(api, dispatch, limits);
  const value = await interpreter.runProgram(stmts);
  return { value, logs: [...interpreter.logs] };
}

export const runBrowserCodeInSandbox = runCodeInSandbox.bind(null, BROWSER_CODE_API);
