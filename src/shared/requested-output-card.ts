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

export type RequestedOutputCardChoice = "allow-once" | "deny-once";
export type RequestedOutputCardResolution = "desk" | "tailnet-surface" | "expired";

/** Argument text as it stands, or an encoded file in place of its value: size, and the type and name the arguments state. */
export type OutputCardArgsPart = string | { readonly size: string; readonly type?: string; readonly name?: string };

export type RequestedOutputCardView = { requestId: string } & (
  /** `argsParts`: set when the arguments hold encoded files. `content.argsText` is always the full text. */
  | { content: RequestedOutputCardContent | AppControlCardContent; handle: string; argsParts?: readonly OutputCardArgsPart[] }
  | { resolvedBy: RequestedOutputCardResolution }
);
