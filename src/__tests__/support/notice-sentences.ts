import { globSync, readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { ts } from "ts-morph";
import { en } from "../../i18n/messages/en.js";
import { NOTIFICATION_KINDS } from "../../main/notification-service.js";

const SENDERS = new Set(["postNotice", "deliverNotice"]);
const parsed = new Map<string, ts.SourceFile>();

function parse(path: string): ts.SourceFile {
  const known = parsed.get(path);
  if (known) return known;
  const file = ts.createSourceFile(path, readFileSync(path, "utf8"), ts.ScriptTarget.Latest, true);
  parsed.set(path, file);
  return file;
}

function bare(node: ts.Expression): ts.Expression {
  while (ts.isParenthesizedExpression(node) || ts.isAsExpression(node) || ts.isSatisfiesExpression(node) || ts.isNonNullExpression(node) || ts.isAwaitExpression(node)) node = node.expression;
  return node;
}

/** The value a name was declared with: in the blocks around its use, or in the module it is imported from. */
function declared(name: string, use: ts.Node): ts.Expression | undefined {
  for (let scope: ts.Node | undefined = use.parent; scope; scope = scope.parent) {
    if (ts.isFunctionLike(scope) && scope.parameters.some((parameter) => parameter.name.getText().match(/\w+/gu)?.includes(name))) return undefined;
    if (!ts.isBlock(scope) && !ts.isSourceFile(scope)) continue;
    for (const statement of scope.statements) {
      if (ts.isVariableStatement(statement) && statement.declarationList.flags & ts.NodeFlags.Const) {
        const found = statement.declarationList.declarations.find((item) => ts.isIdentifier(item.name) && item.name.text === name);
        if (found?.initializer) return found.initializer;
      }
      if (ts.isImportDeclaration(statement) && ts.isStringLiteral(statement.moduleSpecifier) && statement.moduleSpecifier.text.startsWith(".")
        && statement.importClause?.namedBindings?.getText().match(/\w+/gu)?.includes(name)) {
        const source = parse(join(dirname(use.getSourceFile().fileName), statement.moduleSpecifier.text.replace(/\.js$/u, ".ts")));
        return declared(name, source.endOfFileToken);
      }
    }
  }
  return undefined;
}

export interface NoticeSentences {
  /** Catalog keys that a notice shows. */
  titles: Set<string>;
  bodies: Set<string>;
  /** `file: expression` of each text that is no sentence of the catalog, such as an answer, a path or a name. */
  unresolved: Set<string>;
  sites: number;
}

/** Reads every notice in the source, so that a new one needs no entry in a list of sentences. */
export function findNoticeSentences(files = globSync("src/**/*.{ts,tsx}").filter((path) => !/__tests__|\.test\.|[\\/]testing[\\/]/u.test(path))): NoticeSentences {
  const found: NoticeSentences = { titles: new Set(), bodies: new Set(), unresolved: new Set(), sites: 0 };
  const catalog = Object.keys(en);
  const unresolved = (node: ts.Node): void => {
    found.unresolved.add(`${node.getSourceFile().fileName.replaceAll("\\", "/")}: ${node.getText().replace(/\s+/gu, " ")}`);
  };
  const keys = (raw: ts.Expression, into: Set<string>): void => {
    const node = bare(raw);
    if (ts.isStringLiteralLike(node)) {
      if (catalog.includes(node.text)) into.add(node.text); else unresolved(node);
    } else if (ts.isConditionalExpression(node)) {
      keys(node.whenTrue, into);
      keys(node.whenFalse, into);
    } else if (ts.isTemplateExpression(node)) {
      const literal = (text: string): string => text.replace(/[.*+?^${}()|[\]\\]/gu, "\\$&");
      const pattern = new RegExp(`^${literal(node.head.text)}${node.templateSpans.map((span) => `.+${literal(span.literal.text)}`).join("")}$`, "u");
      const matches = catalog.filter((key) => pattern.test(key));
      if (matches.length === 0) unresolved(node);
      for (const key of matches) into.add(key);
    } else if (ts.isObjectLiteralExpression(node)) {
      for (const item of node.properties) if (ts.isPropertyAssignment(item)) keys(item.initializer, into); else unresolved(item);
    } else {
      const name = ts.isElementAccessExpression(node) || ts.isPropertyAccessExpression(node) ? bare(node.expression) : node;
      const value = ts.isIdentifier(name) ? declared(name.text, name) : undefined;
      const entry = value && bare(value);
      const chosen = ts.isElementAccessExpression(node) && ts.isStringLiteral(node.argumentExpression) ? node.argumentExpression.text
        : ts.isPropertyAccessExpression(node) ? node.name.text : undefined;
      const only = chosen !== undefined && entry && ts.isObjectLiteralExpression(entry)
        ? entry.properties.find((item) => item.name && (ts.isStringLiteral(item.name) || ts.isIdentifier(item.name)) && item.name.text === chosen) : undefined;
      if (only && ts.isPropertyAssignment(only)) keys(only.initializer, into);
      else if (value && chosen === undefined) keys(value, into);
      else unresolved(node);
    }
  };
  const text = (raw: ts.Expression, into: Set<string>): void => {
    const node = bare(raw);
    if (ts.isCallExpression(node) && ts.isIdentifier(node.expression) && node.expression.text === "t" && node.arguments[0]) keys(node.arguments[0], into);
    else if (ts.isConditionalExpression(node)) {
      text(node.whenTrue, into);
      text(node.whenFalse, into);
    } else if (ts.isBinaryExpression(node) && [ts.SyntaxKind.QuestionQuestionToken, ts.SyntaxKind.BarBarToken].includes(node.operatorToken.kind)) {
      text(node.left, into);
      text(node.right, into);
    } else if (ts.isTemplateExpression(node)) for (const span of node.templateSpans) text(span.expression, into);
    else if (ts.isStringLiteralLike(node) && node.text === "") return;
    else {
      const value = ts.isIdentifier(node) ? declared(node.text, node) : undefined;
      if (value) text(value, into); else unresolved(node);
    }
  };
  /** The title and body of a notice, also where a condition spreads them in. */
  const parts = (raw: ts.Expression): { title: ts.Expression[]; body: ts.Expression[]; kind: boolean } => {
    const node = bare(raw);
    const all = { title: [] as ts.Expression[], body: [] as ts.Expression[], kind: false };
    const add = (more: ReturnType<typeof parts>): void => { all.title.push(...more.title); all.body.push(...more.body); all.kind ||= more.kind; };
    if (ts.isConditionalExpression(node)) { add(parts(node.whenTrue)); add(parts(node.whenFalse)); }
    if (!ts.isObjectLiteralExpression(node)) return all;
    for (const item of node.properties) {
      if (ts.isSpreadAssignment(item)) add(parts(item.expression));
      const name = item.name?.getText();
      const value = ts.isPropertyAssignment(item) ? item.initializer : ts.isShorthandPropertyAssignment(item) ? item.name : undefined;
      if (!value) continue;
      if (name === "title" || name === "body") all[name].push(value);
      if (name === "kind" && ts.isStringLiteral(bare(value)) && NOTIFICATION_KINDS.has((bare(value) as ts.StringLiteral).text as never)) all.kind = true;
    }
    return all;
  };
  const sends = (call: ts.CallExpression): boolean => ts.isIdentifier(call.expression) ? SENDERS.has(call.expression.text)
    : ts.isPropertyAccessExpression(call.expression) && (call.expression.name.text === "fire"
      || call.expression.name.text === "deliver" && /service$/iu.test(call.expression.expression.getText()));
  const visit = (node: ts.Node): void => {
    const notice = ts.isObjectLiteralExpression(node) ? parts(node) : undefined;
    if (notice?.kind && notice.title.length > 0 && notice.body.length > 0) {
      found.sites += 1;
      for (const title of notice.title) text(title, found.titles);
      for (const body of notice.body) text(body, found.bodies);
      return;
    }
    if (ts.isCallExpression(node) && sends(node)) {
      const cue = node.arguments.at(-1);
      const given = cue && parts(cue);
      if (cue && !(given?.kind && given.title.length > 0 && given.body.length > 0)) unresolved(node);
    }
    // A notification of the page itself: title first, then its options.
    if (ts.isNewExpression(node) && node.expression.getText() === "Notification" && node.arguments && node.arguments.length > 1) {
      const [title, options] = node.arguments;
      found.sites += 1;
      if (title) text(title, found.titles);
      const bodies = options ? parts(options).body : [];
      if (options && bodies.length === 0) unresolved(options);
      for (const body of bodies) text(body, found.bodies);
    }
    ts.forEachChild(node, visit);
  };
  for (const path of files) {
    if (/\b(?:postNotice|deliverNotice|fire|deliver|Notification)\(|\bbody\b/u.test(readFileSync(path, "utf8"))) visit(parse(path));
  }
  return found;
}
