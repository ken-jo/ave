/** Route untrusted elicitation through per-server host approval, never user-command dispatch.
 * URL mode asks consent; forms return captured input; unsupported input methods throw. */
import { randomUUID } from "node:crypto";
import { currentEffectGateContext } from "../permissions/effect-enforcement.js";
import { nobodyToAsk } from "../shared/turn-start.js";
import {
  admitApprovalAnswer,
  approvalFailureKind,
  type ApprovalFailureKind,
  type ApprovalPort,
} from "../permissions/approval-gate.js";
import type { McpInputRequestResolver } from "./mcp-client.js";
import {
  parseElicitationSchema,
  type ElicitationSchemaField,
  type ParsedElicitationSchema,
} from "../shared/mcp-elicitation-schema.js";
import { isRecord } from "../shared/is-record.js";
import { surroundingSwitchOff } from "../plugins/switched-off-call.js";

export interface ElicitResult {
  action: "accept" | "decline" | "cancel";
  content?: Record<string, unknown>;
}

const ELICITATION_METHOD = "elicitation/create";

export type ElicitationApprovalGate = Pick<ApprovalPort, "requestAndWait">;

function isElicitation(request: Record<string, unknown>): boolean {
  if (request.method === ELICITATION_METHOD) return true;
  // Tolerate a method-less Elicit shape (mode + message) for forward-compat.
  return (
    request.method === undefined &&
    typeof request.message === "string" &&
    (request.mode === "form" || request.mode === "url" || request.requestedSchema !== undefined)
  );
}

function hasOwnRecordKey(value: Record<string, unknown>, key: string): boolean {
  return Object.prototype.hasOwnProperty.call(value, key);
}

function isValidFieldValue(value: unknown, field: ElicitationSchemaField): boolean {
  if (field.enumValues) {
    return field.enumValues.some((candidate) => Object.is(candidate, value));
  }
  if (field.kind === "string") return typeof value === "string";
  if (field.kind === "boolean") return typeof value === "boolean";
  if (field.kind === "number") return typeof value === "number" && Number.isFinite(value);
  return typeof value === "number" && Number.isFinite(value) && Number.isInteger(value);
}

function validateElicitationContent(
  schema: ParsedElicitationSchema,
  content: Record<string, unknown>,
): boolean {
  const declaredNames = new Set(schema.fields.map((field) => field.name));
  for (const name of Object.keys(content)) {
    if (!declaredNames.has(name)) return false;
  }
  for (const field of schema.fields) {
    if (!hasOwnRecordKey(content, field.name)) {
      if (field.required) return false;
      continue;
    }
    if (!isValidFieldValue(content[field.name], field)) return false;
  }
  return true;
}

function shouldValidateFormContent(request: Record<string, unknown>): boolean {
  return request.mode === "form" || (request.mode !== "url" && request.requestedSchema !== undefined);
}

/** Bind server identity per resolver so approval attribution cannot be selected by the caller. */
export function createElicitationResolverFactory(deps: {
  approvalGate: ElicitationApprovalGate;
  onApprovalFailure?: (requestId: string, outcome: ApprovalFailureKind) => void;
}): (serverId: string) => McpInputRequestResolver {
  return (serverId: string): McpInputRequestResolver => {
    return async (id: string, request: Record<string, unknown>, signal?: AbortSignal): Promise<ElicitResult> => {
      if (!isElicitation(request)) {
        const method = typeof request.method === "string" ? request.method : "(unknown)";
        throw new Error(
          `[mcp-elicitation] server '${serverId}' inputRequest '${id}' uses '${method}' — only ` +
            `'elicitation/create' is supported (sampling/roots are deprecated upstream, SEP-2577); ` +
            `not fabricating a response (No-Fallback).`,
        );
      }

      // A call that has nobody to ask (a schedule whose chat no window shows, a run with nobody there) gets no card: it would
      // go to a window nobody watches and, since a card may wait without end, hold the run. The server is told "cancel".
      if (nobodyToAsk(currentEffectGateContext())) return { action: "cancel" };

      const message =
        typeof request.message === "string" ? request.message : "An MCP server requests your input.";
      const isUrl = request.mode === "url";
      const args = isUrl
        ? { message, url: request.url, elicitationId: request.elicitationId }
        : { message, requestedSchema: request.requestedSchema };

      const requestId = randomUUID();
      const toolName = `mcp:${serverId}:elicitation`;
      const switchedOff = surroundingSwitchOff();
      const cardOwner = signal && switchedOff ? AbortSignal.any([signal, switchedOff]) : signal ?? switchedOff;
      const refuse = (outcome: ApprovalFailureKind): ElicitResult => {
        try { deps.onApprovalFailure?.(requestId, outcome); } catch { /* Audit failures cannot change the answer. */ }
        return { action: outcome === "denied" ? "decline" : "cancel" };
      };
      try {
        const decision = await deps.approvalGate.requestAndWait({
          id: requestId,
          category: "agent-action",
          kind: "agent-action",
          allowedChoices: ["allow-once", "deny-once"],
          durableApprovalRecordAllowed: false,
          toolName,
          toolCategory: "meta",
          args,
          reason: message,
          source: "mcp",
          createdAt: Date.now(),
          trustOrigin: "plugin-emitted",
          // The card's owner is the call the server interrupted: it ends when that call ends (the person's stop, the end of
          // the run) or when its extension is switched off. Without one it would outlive its turn and still take an answer.
          ...(cardOwner === undefined ? {} : { abortSignal: cardOwner }),
        });
        const admitted = admitApprovalAnswer(decision, { requestId, toolName, toolUseId: undefined });
        if (admitted?.choice !== "allow-once") return refuse(approvalFailureKind(decision) ?? "rejected");

        if (shouldValidateFormContent(request)) {
          const schema = parseElicitationSchema(request.requestedSchema);
          if (!schema || !isRecord(decision.elicitationContent) || !validateElicitationContent(schema, decision.elicitationContent)) {
            return refuse("rejected");
          }
          return { action: "accept", content: decision.elicitationContent };
        }
        return { action: "accept", content: {} };
      } catch {
        return refuse("rejected");
      }
    };
  };
}
