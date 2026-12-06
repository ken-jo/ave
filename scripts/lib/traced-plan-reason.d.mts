export const SUITE_PLAN_RULES: Readonly<{ push: readonly string[]; pull_request: readonly string[] }>;
export const TRACED_AFFECTED_REASON: RegExp;
export function tracedPlanReason(eventName: string, reason: string): boolean;
