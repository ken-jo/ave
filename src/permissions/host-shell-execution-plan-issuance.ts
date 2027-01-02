import type { ConversationShellRouteSelection } from "./conversation-shell-route-store.js";
import type { HostShellExecutionPlan } from "./host-shell-execution-plan.js";

// Plans the host's live provider issued, with the capability generation and the shell route they were issued under. A leaf module so
// startup proof and spawn admission read the same registry without importing sandbox-capability.
const issuedPlans = new WeakMap<HostShellExecutionPlan, {
  generation: string;
  shellRoute: string;
  conversationRoute?: ConversationShellRouteSelection;
}>();
let currentShellRoute: (() => string) | undefined;

// sandbox-capability claims the only recorder when it loads and binds its shell route; nothing else can issue.
export function claimHostShellExecutionPlanIssuer(
  shellRoute: () => string,
): (plan: HostShellExecutionPlan, generation: string, issuedShellRoute: string, conversationRoute?: ConversationShellRouteSelection) => void {
  if (currentShellRoute !== undefined) throw new Error("The host shell execution plan issuer is already claimed.");
  currentShellRoute = shellRoute;
  return (plan, generation, issuedShellRoute, conversationRoute) => { issuedPlans.set(plan, { generation, shellRoute: issuedShellRoute, conversationRoute }); };
}

export function issuedHostShellExecutionPlanGeneration(plan: unknown): string | undefined {
  return typeof plan === "object" && plan !== null ? issuedPlans.get(plan as HostShellExecutionPlan)?.generation : undefined;
}

// Issued for the shell route that is live now; a stale plan proves nothing. An MCP server or plugin worker that comes or goes replaces no shell plan.
export function isCurrentIssuedHostShellExecutionPlan(plan: unknown): boolean {
  const issued = typeof plan === "object" && plan !== null ? issuedPlans.get(plan as HostShellExecutionPlan) : undefined;
  return issued !== undefined && issued.shellRoute === currentShellRoute?.();
}

export class ConversationShellRouteChangedError extends Error {
  constructor() {
    super("Conversation shell route changed before execution.");
    this.name = "ConversationShellRouteChangedError";
  }
}

export function issuedConversationShellRouteSignal(plan: HostShellExecutionPlan | undefined): AbortSignal | undefined {
  return plan && issuedPlans.get(plan)?.conversationRoute?.invalidated;
}

export function isIssuedConversationShellRouteCurrent(plan: HostShellExecutionPlan | undefined): boolean {
  return plan === undefined || issuedPlans.get(plan)?.conversationRoute?.isCurrent() !== false;
}

export function assertIssuedConversationShellRoute(plan: HostShellExecutionPlan | undefined): void {
  if (!isIssuedConversationShellRouteCurrent(plan)) {
    throw new ConversationShellRouteChangedError();
  }
}
