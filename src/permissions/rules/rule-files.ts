// Corrupt rule files throw and writers refuse to overwrite them; nothing is silently dropped. Stored broad wildcards remain visible/removable but inert, survive unrelated writes unchanged, and cannot be newly saved.
import { t } from "../../i18n/index.js";
import { isEntryMissing } from "../../lib/entry-state.js";
import { isAveHomeInputRecorded, readAveHomeInput, type AveHomeInput, type AveHomeTrustReason } from "../../shared/ave-home-trust.js";
import { classifyWindowsSpelling } from "../../shared/windows-paths/spelling.js";
import type { PermissionRule } from "../permission-manager.js";
import { isShellExecutableIdentity } from "./git-bash-executable.js";
import {
  namesShare,
  ENFORCED_RULE_KINDS,
  RuleSpecifierError,
  formatRuleSpecifier,
  isRuleSpecifier,
  parseRuleSpecifier,
  literalRuleWord,
  type RuleSpecifier,
} from "./rule-specifier.js";
import { refusedShellPrefix } from "./shell-prefix-values.js";
import type { StoredRuleInvalidReason } from "../../shared/permissions-events.js";

// A broad allow wildcard is refused at save but retained inert when already stored.
class BroadShellWildcardError extends RuleSpecifierError {}
class RetiredRuleError extends RuleSpecifierError {}
// Refused at save. A hand-written one is listed with its reason and does nothing, and the other rules of the file stay in force.
class ReadRuleActionError extends RuleSpecifierError {}

export function isRetiredHostTerminalRule(pattern: string): boolean {
  return pattern.startsWith("HostTerminal(");
}

// The reason a stored rule is inert, or null for a rule in force. Decisions skip such a rule and Settings lists it with this reason.
export function storedRuleInvalidReason(rule: { pattern: string; action: string; source?: string | undefined }, parsed?: RuleSpecifier): StoredRuleInvalidReason | null {
  if (isRetiredHostTerminalRule(rule.pattern)) return "retired-host-terminal";
  if (rule.action === "deny" || rule.source !== undefined || !isRuleSpecifier(rule.pattern)) return null;
  if (rule.action === "ask") return rule.pattern.startsWith("Read(") ? "read-takes-deny" : null;
  const spec = parsed ?? parseRuleSpecifier(rule.pattern);
  if (spec.kind === "read") return "read-takes-deny";
  return spec.kind === "bash" && refusedShellPrefix(spec.tokens.map((token) => literalRuleWord(token, "bash")!), spec.wildcard || spec.gitBash === "prefix") === "broad-prefix"
    ? "wildcard-not-allowlisted"
    : null;
}

// Patterns of the inert rules a file already holds; a write may keep these and no others.
export function inertRulePatterns(rules: readonly PermissionRule[] | undefined): ReadonlySet<string> {
  return new Set((rules ?? []).filter((rule) => storedRuleInvalidReason(rule) !== null).map((rule) => rule.pattern));
}

export class PermissionRulesFileCorruptError extends Error {
  constructor(readonly filePath: string, detail: string) {
    super(`Permission rules file ${filePath} is corrupt: ${detail}. Fix or remove the file; its rules are not in force. ${t("be_permissionRules.wayOut")}`);
    this.name = "PermissionRulesFileCorruptError";
  }
}

/** The file is there but cannot be read now. Its rules are as unknown as a corrupt file's; the next good read ends it. */
class PermissionRulesFileUnreadableError extends PermissionRulesFileCorruptError {
  constructor(filePath: string, code: string) {
    super(filePath, code);
    this.message = `Permission rules file ${filePath} cannot be read now (${code}). It is read again with the next call. ${t("be_permissionRules.wayOut")}`;
    this.name = "PermissionRulesFileUnreadableError";
  }
}

const UNREADABLE_RETRY_MS = [50, 100, 200];

// Here Ave has no rules to lose, unless it recorded some: it reads none through a link, and a refused home can neither store nor review a file.
const NEVER_HELD_RULES: ReadonlySet<AveHomeTrustReason> = new Set(["link", "unreadable", "home-refused", "home-recovery"]);

/** Read a rules file a few times while it cannot be read, so that a short lock decides nothing. */
export async function readRulesInput(filePath: string): Promise<AveHomeInput> {
  for (let attempt = 0; ; attempt += 1) {
    try {
      const input = await readAveHomeInput(filePath);
      // A link or a folder where vouched rules were, or a closed folder above them, is no missing file.
      if ((input.status === "untrusted" && input.reason === "link" || input.status === "absent" && !isEntryMissing(filePath)) && isAveHomeInputRecorded(filePath)) {
        throw new PermissionRulesFileUnreadableError(filePath, "it is not a regular file");
      }
      return input.status === "untrusted" && NEVER_HELD_RULES.has(input.reason) && hidesRules(filePath, input.bytes) ? { status: "absent" } : input;
    } catch (error) {
      // Whatever went wrong, the rules are unknown: that refuses calls by name and never keeps the app from starting.
      if (error instanceof PermissionRulesFileCorruptError) throw error;
      const code = (error as NodeJS.ErrnoException).code ?? (error as Error).message;
      if (attempt === UNREADABLE_RETRY_MS.length) throw new PermissionRulesFileUnreadableError(filePath, code);
      await new Promise((resolve) => setTimeout(resolve, UNREADABLE_RETRY_MS[attempt]));
    }
  }
}

/** The document of a rules file Ave cannot vouch for. Only its deny rules count, so bytes that hide them are corrupt, not absent. */
export function parseUnverifiedRules(filePath: string, bytes: Buffer): Record<string, unknown> & { rules: unknown[] } {
  const raw = bytes.toString("utf8");
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch (error) {
    throw new PermissionRulesFileCorruptError(filePath, raw.trim() ? invalidJsonDetail(error, raw) : "the file is empty");
  }
  if (!parsed || typeof parsed !== "object" || !Array.isArray((parsed as { rules?: unknown }).rules)) {
    throw new PermissionRulesFileCorruptError(filePath, "it holds no list of rules");
  }
  return parsed as Record<string, unknown> & { rules: unknown[] };
}

function hidesRules(filePath: string, bytes: Buffer): boolean {
  try {
    parseUnverifiedRules(filePath, bytes);
    return false;
  } catch {
    return true;
  }
}

/** For the home content review: a rules file whose approval could not bring its rules back. */
export function isDamagedRulesFile(key: string, bytes: Buffer): boolean {
  return (key === "permissions.json" || key.startsWith("permissions/project-rules/")) && hidesRules(key, bytes);
}

type PermissionRuleAction = PermissionRule["action"];
const ACTIONS: ReadonlySet<string> = new Set(["allow", "deny", "ask"]);

// Validate one rule for storage. Specifier rules must be in canonical spelling, of an enforced kind, and — for allow — not a refused shell prefix. Legacy glob rules keep their existing shape. Throws RuleSpecifierError for a rule outside the language; callers that read files wrap it as corrupt.
export function validatePermissionRule(rule: unknown): PermissionRule {
  if (!rule || typeof rule !== "object" || Array.isArray(rule)) throw new RuleSpecifierError(String(rule), "rule must be an object");
  const candidate = rule as Record<string, unknown>;
  const { pattern, action, tier, source, gitBashExecutable } = candidate;
  if (typeof pattern !== "string" || pattern.length === 0) throw new RuleSpecifierError(String(pattern), "pattern must be a non-empty string");
  if (typeof action !== "string" || !ACTIONS.has(action)) throw new RuleSpecifierError(pattern, `unknown action ${String(action)}`);
  if (tier !== undefined && tier !== "read" && tier !== "write") throw new RuleSpecifierError(pattern, `unknown tier ${String(tier)}`);
  if (source !== undefined && typeof source !== "string") throw new RuleSpecifierError(pattern, "source must be a string");
  if (isRetiredHostTerminalRule(pattern)) throw new RetiredRuleError(pattern, "host terminal rules are no longer used; remove this stored rule");
  if (gitBashExecutable !== undefined &&
      (!/^GitBash(?:Prefix)?\(/.test(pattern) || !isShellExecutableIdentity(gitBashExecutable))) {
    throw new RuleSpecifierError(pattern, "invalid shell executable identity");
  }
  if (isRuleSpecifier(pattern)) {
    const spec = parseRuleSpecifier(pattern);
    if (source !== undefined) throw new RuleSpecifierError(pattern, "specifier rules do not take a source");
    assertStorableSpecifier(pattern, spec, action as PermissionRuleAction);
  }
  return candidate as unknown as PermissionRule;
}

function isOtherComputer(path: string): boolean {
  const spelling = classifyWindowsSpelling(path, "win32");
  return spelling.kind === "share" && !spelling.loopback;
}

function assertStorableSpecifier(pattern: string, spec: RuleSpecifier, action: PermissionRuleAction): void {
  // Only a rule that closes may name a share, and only where such a name is a place. A share of this computer is a second name of a local drive.
  if (namesShare(spec) && (action !== "deny" || process.platform !== "win32" || !isOtherComputer(pattern.slice(pattern.indexOf("(") + 1)))) {
    throw new RuleSpecifierError(pattern, "path must be normalized");
  }
  if (formatRuleSpecifier(spec) !== pattern) {
    throw new RuleSpecifierError(pattern, `not in canonical form (expected ${formatRuleSpecifier(spec)})`);
  }
  if (!ENFORCED_RULE_KINDS.has(spec.kind)) {
    throw new RuleSpecifierError(pattern, `${spec.kind} rules are not enforced yet`);
  }
  if (spec.kind === "bash" && spec.gitBash !== undefined && action !== "allow") {
    throw new RuleSpecifierError(pattern, "Git Bash rules save an allow");
  }
  // The Linux isolation looks a pattern up when a command starts; over the whole disk it could not.
  if (process.platform === "linux" && action === "deny" && (spec.kind === "read" || spec.kind === "edit") && /^\/[^/]*[*?]/u.test(spec.path) && spec.path.includes("**")) {
    throw new RuleSpecifierError(pattern, "on Linux a pattern with ** must begin inside a folder");
  }
  if (spec.kind === "read" && action !== "deny") {
    throw new ReadRuleActionError(pattern, "a Read rule closes a file or folder; save it as a deny");
  }
  if (spec.kind === "bash" && action === "allow") {
    const refused = refusedShellPrefix(spec.tokens.map((token) => literalRuleWord(token, "bash")!), spec.wildcard || spec.gitBash === "prefix");
    if (refused === "broad-prefix") {
      throw new BroadShellWildcardError(pattern, `"${spec.tokens.join(" ")}" is a refused allow prefix (broad-prefix); save a narrower prefix or exact command instead`);
    }
    if (refused) throw new RuleSpecifierError(pattern, `"${spec.tokens.join(" ")}" is a refused allow prefix (${refused}); approve it once or for the session instead`);
  }
}

// 1-based line where element `index` of the top-level `"rules"` array starts in `text`, or undefined when it cannot be located. A small JSON scanner: strings are skipped, depth is tracked, so a `"rules"` key nested elsewhere or a comma inside a string is not miscounted.
function ruleLine(text: string, index: number): number | undefined {
  let depth = 0;
  let inRules = false;
  let element = -1;
  let expectElement = false;
  let lastKey: string | undefined;
  for (let cursor = 0; cursor < text.length; cursor += 1) {
    const char = text[cursor]!;
    if (/\s/.test(char)) continue;
    if (inRules && depth === 2 && expectElement) {
      element += 1;
      if (element === index) return text.slice(0, cursor).split("\n").length;
      expectElement = false;
    }
    if (char === "\"") {
      let end = cursor + 1;
      while (end < text.length && text[end] !== "\"") end += text[end] === "\\" ? 2 : 1;
      if (depth === 1 && !inRules) lastKey = text.slice(cursor + 1, end);
      cursor = end;
      continue;
    }
    if (char === "{" || char === "[") {
      depth += 1;
      if (char === "[" && depth === 2 && lastKey === "rules" && !inRules) {
        inRules = true;
        expectElement = true;
      }
    } else if (char === "}" || char === "]") {
      depth -= 1;
      if (inRules && depth === 1) return undefined;
    } else if (char === "," && inRules && depth === 2) {
      expectElement = true;
    } else if (char === "," && depth === 1) {
      lastKey = undefined;
    }
  }
  return undefined;
}

// Validate a file's rule list. A bad rule fails the whole file (nothing is silently dropped); the error names the rule's position, its line in `sourceText` when the caller read one, and the rule's pattern, so the user can fix that one rule.

// The restriction overlay of a rule list that reads as absent (R2: a refused home's unverified permission stores): only its deny
// rules, each validated alone. Allow and ask rules, malformed entries and a non-list contribute nothing, and nothing throws, so
// planted bytes can neither grant authority nor stop the refused boot.
export function unverifiedDenyRules(rules: unknown, options: { specifiersOnly?: boolean } = {}): PermissionRule[] {
  if (!Array.isArray(rules)) return [];
  return rules.flatMap((rule: unknown) => {
    if (!rule || typeof rule !== "object" || Array.isArray(rule) || (rule as { action?: unknown }).action !== "deny") return [];
    try {
      const validated = validatePermissionRule(rule);
      return options.specifiersOnly && !isRuleSpecifier(validated.pattern) ? [] : [{ ...validated }];
    } catch {
      return [];
    }
  });
}

export function validateRuleList(
  filePath: string,
  rules: unknown,
  options: {
    specifiersOnly?: boolean;
    sourceText?: string;
    // Inert broad allow wildcards that may stay in the file: `"all"` when reading what is stored, or the patterns the file already held when writing, so a write keeps them but cannot add one.
    keepInertWildcards?: "all" | ReadonlySet<string>;
  } = {},
): PermissionRule[] {
  if (!Array.isArray(rules)) throw new PermissionRulesFileCorruptError(filePath, "rules is not an array");
  return rules.map((rule, index) => {
    try {
      const keep = options.keepInertWildcards;
      if (keep !== undefined && rule && typeof rule === "object" && !Array.isArray(rule)) {
        try {
          validatePermissionRule(rule);
        } catch (error) {
          const pattern = (rule as { pattern?: unknown }).pattern;
          if ((error instanceof BroadShellWildcardError || error instanceof RetiredRuleError || error instanceof ReadRuleActionError) && typeof pattern === "string" && (keep === "all" || keep.has(pattern))) {
            const row = rule as PermissionRule;
            if (!ACTIONS.has(row.action) || row.source !== undefined || (row.tier !== undefined && row.tier !== "read" && row.tier !== "write")) throw error;
            return { ...row };
          }
        }
      }
      const validated = validatePermissionRule(rule);
      if (options.specifiersOnly && !isRuleSpecifier(validated.pattern)) {
        throw new RuleSpecifierError(validated.pattern, "project rule files hold rules-language specifiers only");
      }
      return validated;
    } catch (error) {
      if (error instanceof RuleSpecifierError) {
        const line = options.sourceText === undefined ? undefined : ruleLine(options.sourceText, index);
        throw new PermissionRulesFileCorruptError(filePath, `rule ${index + 1}${line === undefined ? "" : ` at line ${line}`}: ${error.message}`);
      }
      throw error;
    }
  });
}

// "invalid JSON", with the line and column when the parser reports a location.
export function invalidJsonDetail(error: unknown, text: string): string {
  const message = error instanceof Error ? error.message : "";
  const lineColumn = /line (\d+) column (\d+)/.exec(message);
  if (lineColumn) return `invalid JSON at line ${lineColumn[1]} column ${lineColumn[2]}`;
  const position = /position (\d+)/.exec(message);
  if (!position) return "invalid JSON";
  const before = text.slice(0, Number(position[1])).split("\n");
  return `invalid JSON at line ${before.length} column ${before[before.length - 1]!.length + 1}`;
}
