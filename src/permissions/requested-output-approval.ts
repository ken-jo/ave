import type { TailnetControllerAuthority } from "../shared/chat-origin.js";
import type { RequestedOutputCardResolution, RequestedOutputGateBinding } from "../shared/requested-output-card.js";
import type { WorkDecisionAuthority } from "../work-board/work-decision-authority.js";

export interface RequestedOutputApproval {
  readonly binding: RequestedOutputGateBinding & { readonly outputId: string };
  readonly toolName: string;
  readonly source: "plugin" | "mcp";
  readonly ownerId: string;
  readonly serviceEndpoint?: string;
  readonly projectRoot?: string;
  readonly signal: AbortSignal;
  readonly canExecute: () => boolean;
  readonly refuseDisplay: () => void;
  readonly recordWinner: (winner: WorkDecisionAuthority | undefined) => void;
}

/** What the gate's phone-offerable slot needs from whoever raised the card. */
export interface RequestedOutputSlotInvocation {
  /** The work-board output the card executes; absent for an app-control card. */
  readonly binding?: RequestedOutputApproval["binding"];
  readonly projectRoot?: string;
  readonly canExecute: () => boolean;
  readonly recordWinner: (winner: WorkDecisionAuthority | undefined) => void;
}

export interface RequestedOutputPage {
  readonly id: string;
  readonly login: string;
  readonly authority: WorkDecisionAuthority;
  readonly canViewProject: (root: string | undefined) => boolean;
  /** The conversation the page shows, and who sits at it. With both the page answers that conversation's approval cards as the window does. */
  readonly conversation?: { readonly sessionId: string; readonly controller: TailnetControllerAuthority };
}

export interface RequestedOutputResolution {
  readonly by: RequestedOutputCardResolution;
  readonly expiresAt: number;
  readonly projectRoot?: string;
  /** Set for an approval card: the conversation it belonged to. */
  readonly conversationId?: string;
}
