import { BROWSER_EVAL_MAX_EXPRESSION_CHARS } from "../../shared/browser-tools.js";
import { createRequire } from "node:module";
import type { AnyNode, MemberExpression, Program } from "acorn";

// Permission checks are synchronous. Load the packaged parser only on the
// first page expression, and let the module cache serve subsequent checks.
const requireParser = createRequire(import.meta.url);

export const BROWSER_EVAL_ACTIVATION_CATEGORIES = [
  "activation-method", "event-construction", "dynamic-member", "form-mutation", "unverified-syntax",
] as const;
type Activation = typeof BROWSER_EVAL_ACTIVATION_CATEGORIES[number];

function memberName(member: MemberExpression): string | undefined {
  const key = member.property;
  if (!member.computed && key.type === "Identifier") return key.name;
  if (key.type === "Literal") return String(key.value);
  if (key.type === "TemplateLiteral" && key.expressions.length === 0) return key.quasis[0]?.value.cooked ?? undefined;
  return undefined;
}

function calledName(node: AnyNode): string | undefined {
  if (node.type === "Identifier") return node.name;
  if (node.type === "MemberExpression") return memberName(node);
  return undefined;
}

const ACTIVATION = /^(?:submit|requestSubmit|click|dispatchEvent|init\w*Event)$/;
const FORM_TARGET = /^(?:action|method|formaction|formmethod)$/i;

// This is a syntax screen, not a JavaScript execution environment. Unknown
// computed method names cannot establish that the operation is non-activating.
export function browserEvalActivation(expression: string): Activation | "analysis-limit" | undefined {
  if (expression.length > BROWSER_EVAL_MAX_EXPRESSION_CHARS) return "analysis-limit";
  const deadline = performance.now() + 100;
  let tokens = 0;
  let nodes = 0;
  const exhausted = () => tokens > 8192 || nodes > 8192 || performance.now() >= deadline;
  let program: Program;
  try {
    const { parse } = requireParser("acorn") as typeof import("acorn");
    program = parse(expression, { ecmaVersion: "latest", allowAwaitOutsideFunction: true, allowReturnOutsideFunction: true,
      onToken: () => { tokens++; if (exhausted()) throw new Error("syntax budget exhausted"); },
    });
  } catch {
    return exhausted() ? "analysis-limit" : "unverified-syntax";
  }
  const pending: AnyNode[] = [program];
  while (pending.length) {
    nodes++;
    if (exhausted()) return "analysis-limit";
    const node = pending.pop();
    if (!node) break;
    if (node.type === "MemberExpression") {
      const name = memberName(node);
      if (name === undefined) return "dynamic-member";
      if (ACTIVATION.test(name)) return "activation-method";
    }
    if (node.type === "CallExpression" || node.type === "NewExpression") {
      const name = calledName(node.callee);
      if (name && ACTIVATION.test(name)) return "activation-method";
      if (node.type === "NewExpression" && name?.endsWith("Event")) return "event-construction";
      if (name && /^(?:setAttribute|removeAttribute|toggleAttribute)$/.test(name)) {
        const key = node.arguments[0];
        if (key?.type !== "Literal" || FORM_TARGET.test(String(key.value))) return "form-mutation";
      }
    }
    const write = node.type === "AssignmentExpression" ? node.left
      : node.type === "UpdateExpression" || (node.type === "UnaryExpression" && node.operator === "delete") ? node.argument : undefined;
    if (write?.type === "MemberExpression" && FORM_TARGET.test(memberName(write) ?? "")) return "form-mutation";
    for (const child of Object.values(node)) {
      if (Array.isArray(child)) {
        for (const entry of child) if (entry?.type) pending.push(entry);
      } else if (child?.type) pending.push(child);
    }
  }
  if (exhausted()) return "analysis-limit";
  return undefined;
}
