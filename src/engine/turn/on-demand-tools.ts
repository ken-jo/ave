// Tools that are offered but not in the tool list. tool_search answers with a definition, call_tool passes a call on.
// Nothing is remembered: a definition is text in the conversation, and the tool list of a request never depends on it.
import { t } from "../../i18n/index.js";
import { definitionStart, renderToolDefinitions, renderToolGroups } from "../../prompts/tool-groups.js";
import { isRecord } from "../../shared/is-record.js";
import { MAX_TOOL_SEARCH_PER_TURN } from "../../shared/tool-exposure-policy.js";
import { toolInputErrors } from "../../tools/input-schema.js";
import { CALL_TOOL_NAME, TOOL_SEARCH_TOOL_NAME, type ToolCatalogEntry, type ToolSchemaEntry } from "../../tools/registry.js";
import type { ToolResult, ToolUseBlock } from "../../tools/executor-contract.js";
import type { GenericMessage, ToolCallBlock } from "../llm/types.js";
import { toolResultContentReachesWire } from "../wire-serialize.js";

/** A search in words answers with this many tools: the first in full, the others as a line. */
export const MAX_TOOL_SEARCH_MATCHES = 3;
export const MIN_CATALOG_MATCH_TOKEN_LENGTH = 2;
const MAX_INPUT_ERRORS = 3;

type SearchedEntry = Pick<ToolCatalogEntry, "name" | "description" | "searchWords">;

/** What the present request offers. */
export interface OfferedTools {
  /** The tool list. */
  loaded: readonly SearchedEntry[];
  /** Offered, but not in the list. */
  heldBack: readonly ToolCatalogEntry[];
  definition: (name: string) => ToolSchemaEntry | undefined;
}

/** True when an earlier result or turn context still sends this definition; a summary or a cleared result takes it away. */
function definitionInView(name: string, messages: readonly GenericMessage[]): boolean {
  const start = definitionStart(name);
  return messages.some((row) => row.meta?.hostParts?.some((part) => part.includes(start))
    || row.role === "tool_result" && toolResultContentReachesWire(row.meta)
      && (row.toolName === TOOL_SEARCH_TOOL_NAME || row.isError === true) && row.content.includes(start));
}

/** They stand in any sentence, and begin or sit in many tool names ("me" in "memory_delete"). */
const FUNCTION_WORDS = new Set("a an and are as at be by do for from i in is it me my of on or our that the these this to up us we what with you your".split(" "));

function tokenizeQuery(query: string): string[] {
  const normalized = query.toLowerCase().trim();
  if (normalized.length === 0) return [];
  return [...new Set([
    normalized,
    ...normalized.split(/[\s,.;:()[\]{}"'`/\\|]+/),
    ...normalized.split(/[\s,.;:()[\]{}"'`/\\|_-]+/),
  ].map((token) => token.trim()).filter((token) => token.length >= MIN_CATALOG_MATCH_TOKEN_LENGTH && !FUNCTION_WORDS.has(token)))];
}

const searchWordsOf = (entry: SearchedEntry): string[] => (entry.searchWords ?? "").toLowerCase().split(" ").filter(Boolean);

/** Korean puts particles and endings behind a word, English its plural or tense: either may be the longer form. */
function isWordForm(token: string, word: string): boolean {
  if (token === word) return true;
  const [short, long] = token.length < word.length ? [token, word] : [word, token];
  // A short English word begins many others: "for" is not "forget".
  return long.startsWith(short) && (/[가-힣]/.test(short) || (short.length >= 4 && long.length - short.length <= 3));
}

// Damp common tokens with catalog-normalized IDF in [0.2, 1] while retaining a positive match floor.
function computeIdfWeights(catalog: readonly SearchedEntry[], queryTokens: readonly string[]): Map<string, number> {
  const weights = new Map<string, number>();
  const total = catalog.length;
  if (total === 0) return weights;
  const texts = catalog.map((entry) => ({ text: `${entry.name} ${entry.description}`.toLowerCase(), words: searchWordsOf(entry) }));
  const denom = Math.log(1 + total) || 1;
  for (const token of queryTokens) {
    const frequency = texts.filter(({ text, words }) => text.includes(token) || words.some((word) => isWordForm(token, word))).length;
    const idf = frequency > 0 ? Math.log(1 + total / frequency) : Math.log(1 + total);
    weights.set(token, Math.min(1, Math.max(0.2, idf / denom)));
  }
  return weights;
}

function scoreCatalogEntry(query: string, tokens: readonly string[], entry: SearchedEntry, idfWeights?: ReadonlyMap<string, number>): number {
  const name = entry.name.toLowerCase();
  const description = entry.description.toLowerCase();
  const words = searchWordsOf(entry);
  const nameTokens = name.split(/[_\-\s.]+/).filter((token) => token.length > 0);
  // Exact name matches stay unweighted but must meet the minimum query length.
  let score = name === query && query.length >= MIN_CATALOG_MATCH_TOKEN_LENGTH ? 1_000 : 0;
  for (const token of tokens) {
    // Reject short tokens here even if a caller bypasses tokenizer filtering.
    if (token.length < MIN_CATALOG_MATCH_TOKEN_LENGTH) continue;
    let tokenScore = 0;
    if (name === token) tokenScore = 700;
    else if (name.startsWith(token)) tokenScore = 350;
    else if (nameTokens.includes(token)) tokenScore = 300;
    else if (name.includes(token)) tokenScore = 120;
    if (description.includes(token)) tokenScore += 30;
    if (words.some((word) => isWordForm(token, word))) tokenScore += 100;
    // Missing weights default to one; common catalog tokens contribute less.
    score += tokenScore * (idfWeights?.get(token) ?? 1);
  }
  return score;
}

/** @internal Tests may exercise scorer guards independently of tokenizer filtering. */
export { scoreCatalogEntry as _scoreCatalogEntryForTest, computeIdfWeights as _computeIdfWeightsForTest };

/** The best matches, best first. An exact name is the only match. */
export function matchCatalog<T extends SearchedEntry>(query: string, catalog: readonly T[]): T[] {
  const normalized = query.toLowerCase().trim();
  // Models also quote the name or write "select:" before it.
  const asName = normalized.replace(/^select:|["'`]/g, "").trim();
  const exact = catalog.find((entry) => entry.name.toLowerCase() === asName);
  if (exact) return [exact];
  const tokens = tokenizeQuery(query);
  const weights = computeIdfWeights(catalog, tokens);
  return catalog
    .map((entry) => ({ entry, score: scoreCatalogEntry(normalized, tokens, entry, weights) }))
    .filter((candidate) => candidate.score > 0)
    .sort((a, b) => b.score - a.score || a.entry.name.localeCompare(b.entry.name))
    .slice(0, MAX_TOOL_SEARCH_MATCHES)
    .map((candidate) => candidate.entry);
}

/** Whether a lookup would answer with the text of an extension or MCP server. */
export function looksUpExtension(use: ToolUseBlock, offered: OfferedTools): boolean {
  const query = (use.input as { query?: unknown })?.query;
  return typeof query === "string" && matchCatalog(query, offered.heldBack).some((entry) => entry.source !== "builtin");
}

interface ToolSearchOutcome {
  results: Array<Pick<ToolResult, "tool_use_id" | "content" | "hostRefused"> & { is_error: boolean }>;
  remaining: ToolUseBlock[];
  /** Tools whose definition a result brought. */
  lookedUpToolNames: string[];
  nextTurnSearches: number;
}

/** Answers every tool_search among `toolUses`; the other calls stay in `remaining`. */
export function handleToolSearch(toolUses: readonly ToolUseBlock[], offered: OfferedTools, turnSearches: number): ToolSearchOutcome {
  const results: ToolSearchOutcome["results"] = [];
  const remaining: ToolUseBlock[] = [];
  const lookedUpToolNames: string[] = [];
  for (const use of toolUses) {
    if (use.name !== TOOL_SEARCH_TOOL_NAME) {
      remaining.push(use);
      continue;
    }
    const refuse = (content: string): void => { results.push({ tool_use_id: use.id, content, is_error: true, hostRefused: true }); };
    const query = (use.input as { query?: unknown })?.query;
    if (typeof query !== "string" || query.trim().length === 0) {
      refuse(t("be_toolSearch.queryRequired"));
      continue;
    }
    if (tokenizeQuery(query).length === 0) {
      refuse(t("be_toolSearch.queryTokenTooShort", { minLen: String(MIN_CATALOG_MATCH_TOKEN_LENGTH) }));
      continue;
    }
    const [best, ...others] = matchCatalog(query, offered.heldBack);
    const definition = best && offered.definition(best.name);
    if (!definition) {
      const [loaded] = matchCatalog(query, offered.loaded.filter((tool) => tool.name !== TOOL_SEARCH_TOOL_NAME && tool.name !== CALL_TOOL_NAME));
      results.push(loaded
        ? { tool_use_id: use.id, content: t("be_toolSearch.alreadyLoaded", { name: loaded.name }), is_error: false }
        : { tool_use_id: use.id, content: t("be_toolSearch.noMatchFound", { query }), is_error: true });
      continue;
    }
    if (turnSearches >= MAX_TOOL_SEARCH_PER_TURN) {
      refuse(t("be_toolSearch.turnLimitExceeded", { max: String(MAX_TOOL_SEARCH_PER_TURN), query }));
      continue;
    }
    turnSearches += 1;
    lookedUpToolNames.push(definition.name);
    results.push({
      tool_use_id: use.id,
      is_error: false,
      content: [
        t("be_toolSearch.definitionIntro", { name: definition.name }),
        renderToolDefinitions([definition]),
        ...(others.length > 0
          ? [t("be_toolSearch.otherMatches"), ...renderToolGroups(others, (entry) => `- **${entry.name}**: ${entry.description}`)]
          : []),
      ].join("\n"),
    });
  }
  return { results, remaining, lookedUpToolNames, nextTurnSearches: turnSearches };
}

export interface ForwardedCalls {
  /** The model's calls, with every usable call_tool replaced by the call it stands for. */
  calls: ToolCallBlock[];
  /** Why a call_tool cannot run, by call id. */
  refusals: ReadonlyMap<string, string>;
  /** What does not fit the definition, by the id of a call that runs all the same; the model reads it if the call fails. */
  misfits: ReadonlyMap<string, string>;
}

/**
 * Turns call_tool into the real call, before anything else reads the round's calls. Only a tool this request offers is
 * reachable; the executor then decides about the real tool as it does for a direct call.
 */
export function forwardCalls(calls: readonly ToolCallBlock[], offered: OfferedTools, messages: readonly GenericMessage[]): ForwardedCalls {
  const refusals = new Map<string, string>();
  const misfits = new Map<string, string>();
  // A run that was not shown call_tool refuses it like any other tool it was not shown.
  const loaded = new Set(offered.loaded.map((tool) => tool.name));
  if (!loaded.has(CALL_TOOL_NAME)) return { calls: [...calls], refusals, misfits };
  const given = new Set<string>();
  return {
    refusals,
    misfits,
    calls: calls.map((call) => {
      if (call.name !== CALL_TOOL_NAME || call.invalidInput) return call;
      const name = typeof call.input.name === "string" ? call.input.name.trim() : "";
      if (name === CALL_TOOL_NAME || name === TOOL_SEARCH_TOOL_NAME) {
        refusals.set(call.id, t("be_callTool.notPassedOn", { name }));
        return call;
      }
      const definition = offered.definition(name);
      if (!definition && !loaded.has(name)) {
        const near = matchCatalog(name, [...offered.heldBack, ...offered.loaded].map((entry) => ({ name: entry.name, description: "" })));
        refusals.set(call.id, [
          t("be_callTool.notOffered", { name: name.slice(0, 80) }),
          ...(near.length > 0 ? [t("be_callTool.nearNames", { names: near.map((entry) => `\`${entry.name}\``).join(", ") })] : []),
        ].join(" "));
        return call;
      }
      const input = passedArguments(call.input.arguments);
      const beside = call.input.arguments === undefined ? Object.keys(call.input).filter((key) => key !== "name") : [];
      const misplaced = beside.length > 0 ? t("be_callTool.argumentsBesideName", { fields: beside.slice(0, MAX_INPUT_ERRORS).join("`, `") })
        : input === undefined ? t("be_callTool.argumentsNotAnObject") : undefined;
      const errors = misplaced !== undefined ? [misplaced] : definition && input ? inputErrors(definition, input) : [];
      const read = errors.length > 0 && definitionInView(name, messages);
      if (read && misplaced === undefined) {
        // The model has read the definition: the tool judges the call, as on a direct one. Without it, the arguments are a guess.
        misfits.set(call.id, t("be_callTool.argumentsAgainstDefinition", { errors: errors.slice(0, MAX_INPUT_ERRORS).join("; ") }));
      } else if (errors.length > 0) {
        const inView = read || given.has(name);
        given.add(name);
        refusals.set(call.id, [
          t("be_callTool.argumentsDoNotFit", { name, errors: errors.slice(0, MAX_INPUT_ERRORS).join("; ") }),
          ...(definition
            ? [inView ? t("be_callTool.definitionAbove") : renderToolDefinitions([definition])]
            : []),
        ].join("\n"));
      }
      const asUsual = call.input.name === name && isRecord(call.input.arguments) && Object.keys(call.input).length === 2;
      return { ...call, name, input: input ?? {}, via: CALL_TOOL_NAME, ...(asUsual ? {} : { viaInput: call.input }) };
    }),
  };
}

/** Small models write the arguments as JSON text; the text of an object is that object. */
function passedArguments(value: unknown): Record<string, unknown> | undefined {
  if (value === undefined) return {};
  if (isRecord(value)) return value;
  if (typeof value !== "string") return undefined;
  try {
    const parsed: unknown = JSON.parse(value);
    return isRecord(parsed) ? parsed : undefined;
  } catch {
    return undefined;
  }
}

function inputErrors(definition: ToolSchemaEntry, input: Record<string, unknown>): string[] {
  try {
    return toolInputErrors(definition.input_schema, input, { fillDefaults: true });
  } catch {
    // A schema that cannot be checked decides nothing; the tool judges its input, as on a direct call.
    return [];
  }
}
