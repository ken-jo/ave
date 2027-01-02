import { isBinaryExpression, isCallExpression, isConditionalExpression, isIdentifier, isPropertyAccessExpression, isStringLiteral, SyntaxKind } from "typescript/ast";

// The only file that may turn a failed read of a chat's record into "nothing".
const PRIMITIVE = "src/memory/session-metadata-read.ts";
// What these give when nothing could be read is not "there is none", so no default may stand in for it on the spot.
const READERS = new Set(["readSessionMetadataStrict", "metadataIfReadable"]);
const DEFAULTS = new Set([SyntaxKind.QuestionQuestionToken, SyntaxKind.BarBarToken]);

function inner(node) {
  while (node.kind === SyntaxKind.ParenthesizedExpression || node.kind === SyntaxKind.NonNullExpression || node.kind === SyntaxKind.AsExpression) node = node.expression;
  return node;
}

function readerCall(node) {
  const call = inner(node);
  if (!isCallExpression(call)) return undefined;
  const callee = isPropertyAccessExpression(call.expression) ? call.expression.name : call.expression;
  return isIdentifier(callee) && READERS.has(callee.text) ? callee.text : undefined;
}

function isEmpty(node) {
  const value = inner(node);
  return value.kind === SyntaxKind.NullKeyword || value.kind === SyntaxKind.FalseKeyword
    || isIdentifier(value) && value.text === "undefined"
    || value.kind === SyntaxKind.ObjectLiteralExpression && value.properties.length === 0
    || value.kind === SyntaxKind.ArrayLiteralExpression && value.elements.length === 0;
}

// The branch a failed read takes in `"metadata" in read ? … : …` and `"failure" in read ? … : …`.
function failureBranch(node) {
  const test = inner(node.condition);
  if (!isBinaryExpression(test) || test.operatorToken.kind !== SyntaxKind.InKeyword || !isStringLiteral(test.left)) return undefined;
  return { metadata: node.whenFalse, failure: node.whenTrue }[test.left.text];
}

/** Places that let "could not be read" pass for "there is none". */
export function storedReadViolations(file, source) {
  if (file === PRIMITIVE) return [];
  const found = [];
  const visit = (node) => {
    if (isBinaryExpression(node) && DEFAULTS.has(node.operatorToken.kind) && readerCall(node.left)) {
      found.push(`a default directly on ${readerCall(node.left)}()`);
    } else if (node.questionDotToken && node.expression && readerCall(node.expression)) {
      found.push(`?. directly on ${readerCall(node.expression)}()`);
    } else if (isConditionalExpression(node)) {
      const branch = failureBranch(node);
      if (branch && isEmpty(branch)) found.push("a failed read answered with nothing");
    }
    node.forEachChild((child) => { visit(child); });
  };
  visit(source);
  return found;
}
