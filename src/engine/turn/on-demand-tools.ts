// Tools that are offered but not in the tool list. tool_search answers with a definition, call_tool passes a call on.
// Nothing is remembered: a definition is text in the conversation, and the tool list of a request never depends on it.
import { t } from "../../i18n/index.js";
import { renderSkillLines, type ListedSkill } from "../../prompts/skill-lines.js";
import { definitionStart, renderToolDefinitions, renderToolGroups } from "../../prompts/tool-groups.js";
import { MIN_CATALOG_MATCH_TOKEN_LENGTH, matchCatalog, tokenizeQuery, type CatalogEntry } from "../../shared/catalog-match.js";
import { isRecord } from "../../shared/is-record.js";
import { MAX_TOOL_SEARCH_PER_TURN } from "../../shared/tool-exposure-policy.js";
import { toolInputErrors } from "../../tools/input-schema.js";
import { CALL_TOOL_NAME, TOOL_SEARCH_TOOL_NAME, type ToolCatalogEntry, type ToolSchemaEntry } from "../../tools/registry.js";
import type { ToolResult, ToolUseBlock } from "../../tools/executor-contract.js";
import type { GenericMessage, ToolCallBlock } from "../llm/types.js";
import { toolResultContentReachesWire } from "../wire-serialize.js";

const MAX_INPUT_ERRORS = 3;

/** What the present request offers. */
export interface OfferedTools {
  /** The tool list. */
  loaded: readonly (CatalogEntry & { loadedReminder?: string })[];
  /** Offered, but not in the list. */
  heldBack: readonly ToolCatalogEntry[];
  /** Skills this request may read with skill_load. */
  skills: readonly ListedSkill[];
  definition: (name: string) => ToolSchemaEntry | undefined;
}

/** True when an earlier result or turn context still sends this definition; a summary or a cleared result takes it away. */
function definitionInView(text: string, messages: readonly GenericMessage[]): boolean {
  return messages.findLast((row) => row.meta?.hostParts?.some((part) => part.includes(text))
    || row.role === "tool_result" && toolResultContentReachesWire(row.meta)
      && (row.toolName === TOOL_SEARCH_TOOL_NAME || row.isError === true) && row.content.includes(text)) !== undefined;
}

type Found = { tool: ToolCatalogEntry; skill?: undefined } | { skill: ListedSkill; tool?: undefined };

/** What a lookup finds: the matches that can be opened, or the name of a tool that is in the list already. */
function lookUp(query: string, offered: OfferedTools): { found: Found[]; loaded?: string } {
  // One ranking keeps a weak match in a deferred description from hiding a better match in the tool list.
  const matches = matchCatalog(query, [
    ...offered.heldBack.map((tool) => ({ ...tool, tool })),
    ...offered.skills.map((skill) => ({ ...skill, skill })),
    ...offered.loaded.filter(({ name }) => name !== TOOL_SEARCH_TOOL_NAME && name !== CALL_TOOL_NAME)
      .map((entry) => ({ ...entry, loaded: true })),
  ]);
  if (matches[0] && "loaded" in matches[0]) return { found: [], loaded: matches[0].name };
  const found: Found[] = [];
  for (const entry of matches) if (!("loaded" in entry)) found.push(entry);
  return { found };
}

/** Whether a lookup would answer with the text of an extension or MCP server. */
export function looksUpExtension(use: ToolUseBlock, offered: OfferedTools): boolean {
  const query = (use.input as { query?: unknown })?.query;
  return typeof query === "string" && lookUp(query, offered).found.some(({ tool, skill }) => tool ? tool.source !== "builtin" : skill.source !== undefined);
}

interface ToolSearchOutcome {
  results: Array<Pick<ToolResult, "tool_use_id" | "content" | "hostRefused"> & { is_error: boolean }>;
  remaining: ToolUseBlock[];
  /** Tools whose definition a result brought. */
  lookedUpToolNames: string[];
  /** Lookup results that introduce a definition or skill, excluding reminders. */
  answered: number;
  nextTurnSearches: number;
}

/** Answers every tool_search among `toolUses`; the other calls stay in `remaining`. */
export function handleToolSearch(
  toolUses: readonly ToolUseBlock[], offered: OfferedTools, turnSearches: number,
  messages: readonly GenericMessage[] = [], shownThisRound = new Set<string>(),
): ToolSearchOutcome {
  const results: ToolSearchOutcome["results"] = [];
  const remaining: ToolUseBlock[] = [];
  const lookedUpToolNames: string[] = [];
  let answered = 0;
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
    const { found: [best, ...others], loaded } = lookUp(query, offered);
    if (query.trim().length < MIN_CATALOG_MATCH_TOKEN_LENGTH || (!best && !loaded && tokenizeQuery(query).length === 0)) {
      refuse(t("be_toolSearch.queryTokenTooShort", { minLen: String(MIN_CATALOG_MATCH_TOKEN_LENGTH) }));
      continue;
    }
    const definition = best?.tool && offered.definition(best.tool.name);
    if (!definition && !best?.skill) {
      results.push(loaded !== undefined
        ? { tool_use_id: use.id, is_error: false, content: offered.loaded.find(entry => entry.name === loaded)?.loadedReminder
          ?? t("be_toolSearch.alreadyLoaded", { name: loaded }) }
        : { tool_use_id: use.id, content: t("be_toolSearch.noMatchFound", { query }), is_error: true });
      continue;
    }
    // Re-resolve the live offer first. A different schema or source must get a fresh definition.
    const rendered = definition && renderToolDefinitions([definition]);
    if (definition && rendered && (shownThisRound.has(rendered) || definitionInView(rendered, messages))) {
      results.push({
        tool_use_id: use.id, is_error: false,
        content: [t("be_toolSearch.definitionIntro", { name: definition.name }), t("be_callTool.definitionAbove")].join(" "),
      });
      continue;
    }
    if (turnSearches >= MAX_TOOL_SEARCH_PER_TURN) {
      refuse(t("be_toolSearch.turnLimitExceeded", { max: String(MAX_TOOL_SEARCH_PER_TURN), query }));
      continue;
    }
    turnSearches += 1;
    answered += 1;
    if (rendered) shownThisRound.add(rendered);
    if (definition) lookedUpToolNames.push(definition.name);
    const tools = others.flatMap(({ tool }) => tool ? [tool] : []);
    const skills = others.flatMap(({ skill }) => skill ? [skill] : []);
    results.push({
      tool_use_id: use.id,
      is_error: false,
      content: [
        ...(definition ? [t("be_toolSearch.definitionIntro", { name: definition.name }), rendered] : []),
        ...(best?.skill ? [t("be_toolSearch.skillIntro"), renderSkillLines([best.skill], "full")] : []),
        ...(others.length > 0 ? [t("be_toolSearch.otherMatches")] : []),
        ...renderToolGroups(tools, (entry) => `- **${entry.name}**: ${entry.description}`),
        ...(skills.length > 0 ? [renderSkillLines(skills)] : []),
      ].join("\n"),
    });
  }
  return { results, remaining, lookedUpToolNames, answered, nextTurnSearches: turnSearches };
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
export function forwardCalls(
  calls: readonly ToolCallBlock[],
  context: () => { offered: OfferedTools; messages: readonly GenericMessage[] },
): ForwardedCalls {
  const refusals = new Map<string, string>();
  const misfits = new Map<string, string>();
  // A text reply or a direct tool call needs neither a fresh catalog nor a history snapshot.
  if (!calls.some(call => call.name === CALL_TOOL_NAME && !call.invalidInput)) return { calls: [...calls], refusals, misfits };
  const { offered, messages } = context();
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
      const read = errors.length > 0 && definitionInView(definitionStart(name), messages);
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
