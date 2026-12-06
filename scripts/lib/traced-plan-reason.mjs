// Whether a suite plan's affected reason is a traced selection. Built-ins only: the
// Windows shard runner reaches this through jobs installed with --production.
// The rules planCiSuite prefixes to an affected plan's reason, per event; the pull request rule ends with the base ref.
export const SUITE_PLAN_RULES = Object.freeze({
  push: ["main push: trusted selection over before..HEAD"],
  pull_request: ["test-only category merge", "category merge: affected checks", "pull request into "],
});
const escapeRegExp = text => text.replace(/[.*+?^${}()|[\]\\]/gu, "\\$&");
const SUITE_PLAN_RULE = Object.fromEntries(Object.entries(SUITE_PLAN_RULES).map(([event, rules]) => [event,
  new RegExp(`^(?:${rules.map(rule => rule.endsWith(" ") ? `${escapeRegExp(rule)}\\S+` : escapeRegExp(rule)).join("|")}); `, "u")]));
// The whole remainder must be the selectCiTests summary; any warning text before it is best-effort.
export const TRACED_AFFECTED_REASON = /^(?:test-only diff: affected tests on every base; |integration base: traced selection, strict fallback at the main boundary; )?\d+ changed module\(s\) reach \d+ test file\(s\); \d+ changed test file\(s\); \d+ test file\(s\) name a changed path; \d+ lock suite file\(s\); \d+ must-run file\(s\)$/u;

/** True only for a reason of the form "<known rule for the event>; <traced summary>". */
export function tracedPlanReason(eventName, reason) {
  const rule = SUITE_PLAN_RULE[eventName]?.exec(reason);
  return rule !== null && rule !== undefined && TRACED_AFFECTED_REASON.test(reason.slice(rule[0].length));
}
