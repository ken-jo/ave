import { createHash } from "node:crypto";
import { win32 as winPath } from "node:path";
import { isDeepStrictEqual } from "node:util";

import { appOwnedSandboxPrivateRoots, getSandboxPolicySettings, runWithSandboxWritePreflight, scopedWindowsDocumentsPath } from "../permissions/os-sandbox.js";
import { getConfiguredSessionReadPolicy } from "../permissions/sensitive-paths.js";
import { policyHomeAnchors } from "../shared/policy-home.js";
import { windowsSystemRoot } from "../shared/windows-system-path.js";

/**
 * Whether PowerShell may load something from the working directory while it parses this text: a `using` statement, or a
 * `Configuration` block with its modules. Either word anywhere is enough, so a wrong answer only costs time.
 */
export function mayParseFromWorkingDirectory(command: string): boolean {
  return /using|configuration/iu.test(command);
}

/** What a container's rules are made from, next to its own folders. `settings` is compared by identity: a policy change installs a new object. */
interface ContainerRuleInputs { readonly settings: object | undefined; readonly facts: string }

async function parserRuleInputs(home: string, signal?: AbortSignal): Promise<ContainerRuleInputs> {
  return containerRuleInputs(home, await runWithSandboxWritePreflight(signal, () => scopedWindowsDocumentsPath()?.()));
}

/** Without `documents`, whose lookup starts a program, a moved Documents folder is not noticed. */
export function containerRuleInputs(home: string, documents?: string): ContainerRuleInputs {
  const settings = getSandboxPolicySettings();
  const facts = JSON.stringify([
    winPath.dirname(home), policyHomeAnchors(), appOwnedSandboxPrivateRoots(), getConfiguredSessionReadPolicy(), documents ?? null,
    settings?.userDataDir ?? null, settings?.denyRead ?? [], settings?.denyWrite ?? [], windowsSystemRoot(), process.cwd(),
    Object.entries(process.env).sort(([a], [b]) => a < b ? -1 : 1),
  ]);
  return { settings, facts: createHash("sha256").update(facts).digest("hex") };
}

export const sameContainerRuleInputs = (a: ContainerRuleInputs, b: ContainerRuleInputs): boolean => a.settings === b.settings && a.facts === b.facts;

let prepared: { readonly inputs: ContainerRuleInputs; readonly home: string; readonly rules: string } | undefined;

export function _resetParserContainerRulesForTest(): void {
  prepared = undefined;
}

/** `value` with the HOME `from` named as `to`, in the letter case each text uses, or undefined when a text mixes them. */
function movedHome<T>(value: T, from: string, to: string): T | undefined {
  const [old, next] = [winPath.basename(from), winPath.basename(to)];
  let unclear = false;
  const move = (part: unknown): unknown => {
    if (typeof part === "string") {
      const moved = part.replaceAll(old, next).replaceAll(old.toLowerCase(), next.toLowerCase());
      unclear ||= moved.toLowerCase().includes(old.toLowerCase());
      return moved;
    }
    if (Array.isArray(part)) return part.map(move);
    if (part !== null && typeof part === "object") return Object.fromEntries(Object.entries(part).map(([key, entry]) => [key, move(entry)]));
    return part;
  };
  const moved = move(value) as T;
  return unclear ? undefined : moved;
}

/**
 * The composed rules of a parser that works in its own fresh HOME. They name nothing of a command or a session, so one
 * composition serves later parsers with only the HOME replaced. The launch ranks them against the live read floors,
 * but takes the write floor as it was composed. That is enough for a parser, whose one write root is its fresh HOME; look at
 * it again before any reuse with write roots.
 * `compose` returns plain data; anything else is used once and not kept.
 */
export async function parserContainerRules<T>(home: string, compose: () => Promise<T>, signal?: AbortSignal): Promise<T> {
  const inputs = await parserRuleInputs(home, signal);
  if (prepared !== undefined && sameContainerRuleInputs(prepared.inputs, inputs)) {
    const rules = movedHome(JSON.parse(prepared.rules) as T, prepared.home, home);
    if (rules !== undefined) return rules;
  }
  prepared = undefined;
  const rules = await compose();
  const text = JSON.stringify(rules);
  // Kept only when nothing moved while they were composed.
  if (isDeepStrictEqual(JSON.parse(text), rules) && sameContainerRuleInputs(inputs, await parserRuleInputs(home, signal))) {
    prepared = { inputs, home, rules: text };
  }
  return rules;
}
