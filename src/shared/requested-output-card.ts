import type { ExtensionStartChoice } from "./permissions-events.js";

export interface RequestedOutputGateBinding {
  readonly itemId: number;
  readonly runId: string;
  readonly stageId: string;
  readonly attempt: number;
  readonly resultHash: string;
  readonly outputHash: string;
}

export interface RequestedOutputCardContent {
  readonly toolName: string;
  readonly ownerId: string;
  readonly argsText: string;
  readonly target?: string;
  readonly canonicalTarget?: string;
  readonly serviceEndpoint?: string;
}

/** A host app-control card (archive, delete, remove, plugin off or uninstall) as the owner page shows it. */
export interface AppControlCardContent {
  readonly kind: "app-control";
  readonly toolName: string;
  readonly reason: string;
  readonly argsText: string;
}

/** An approval card of the conversation the page shows. */
export interface ApprovalCardContent {
  readonly kind: "approval";
  readonly title: string;
  readonly text: string;
  readonly reason: string;
  readonly argsText: string;
  readonly helper?: string;
  readonly folder?: string;
  readonly isolation?: string;
  /** Starts without isolation: each has its own answer, sent as `starts` of the decision. */
  readonly starts?: readonly { readonly id: string; readonly label: string; readonly detail: readonly string[]; readonly choices: readonly { readonly choice: ExtensionStartChoice; readonly label: string }[] }[];
  /** The page can only refuse; allowing is left to the computer. */
  readonly allowAtComputer?: true;
  readonly choices: readonly RequestedOutputCardChoice[];
}

/** "allow-session" exists on an approval card alone. */
export type RequestedOutputCardChoice = "allow-once" | "allow-session" | "deny-once";
export type RequestedOutputCardResolution = "desk" | "tailnet-surface" | "expired";

/** Argument text as it stands, or an encoded file in place of its value: size, and the type and name the arguments state. */
export type OutputCardArgsPart = string | { readonly size: string; readonly type?: string; readonly name?: string };

export type RequestedOutputCardView = { requestId: string } & (
  /** `argsParts`: set when the arguments hold encoded files. `content.argsText` is always the full text. */
  | { content: RequestedOutputCardContent | AppControlCardContent | ApprovalCardContent; handle: string; argsParts?: readonly OutputCardArgsPart[] }
  | { resolvedBy: RequestedOutputCardResolution }
);
