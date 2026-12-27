import type { SkillCatalogEntry } from "../main/skill-store.js";
import type { CatalogEntry } from "../shared/catalog-match.js";
import { t } from "../i18n/index.js";
import type { SourceLines } from "./source-lines.js";

/** A skill the model may read. Whoever wrote the skill wrote its text. */
export interface ListedSkill extends CatalogEntry {
  /** The extension or server it comes with; absent for a person's own. */
  source?: string;
}

const LINE_DESCRIPTION_CHARS = 100;
const FULL_DESCRIPTION_CHARS = 1_024;

export const listedSkill = ({ name, description, triggers, pluginOwner, mcpOrigin }: SkillCatalogEntry): ListedSkill => ({
  name, description,
  ...(pluginOwner ? { plainName: pluginOwner.localId, source: `plugin:${pluginOwner.pluginId}` } : mcpOrigin ? { source: `mcp:${mcpOrigin.serverId}` } : {}),
  searchWords: [...triggers, ...(mcpOrigin ? mcpOrigin.uri.split(/[^\p{L}\p{N}]+/u) : [])].join(" "),
});

/** One line of a skill's own text: no line break to start another entry with, no tag to leave the fence with. */
function plainLine(text: string, maxChars = Infinity): string {
  const line = text.replace(/\s+/g, " ").replace(/[<>]/g, "").trim();
  return line.length <= maxChars ? line : `${line.slice(0, maxChars - 1).trimEnd()}…`;
}

const fenced = (lines: readonly string[]): string => ['<ave-available-skills trust="untrusted-metadata">', ...lines, "</ave-available-skills>"].join("\n");
/** What skill_load takes, so it is never cut; it says itself which extension or server the skill comes from. */
const shownName = ({ name }: ListedSkill): string => JSON.stringify(plainLine(name));

/** Skills by name and description, inside a fence that says the text is not Ave's. */
export function renderSkillLines(skills: readonly ListedSkill[], length: "line" | "full" = "line"): string {
  const maxChars = length === "full" ? FULL_DESCRIPTION_CHARS : LINE_DESCRIPTION_CHARS;
  return fenced(skills.map((skill) => `- ${shownName(skill)}: ${plainLine(skill.description, maxChars) || t("be_systemPromptBuilder.skillNoDescription")}`));
}

const OWN_SKILLS = "own";

/** A line for each skill, by source: a person's own, then those of each extension and server. */
export function skillSourceLines(skills: readonly ListedSkill[]): SourceLines[] {
  const sources = [...new Set(skills.map(({ source }) => source ?? OWN_SKILLS))];
  return sources.map((source) => {
    const group = skills.filter((skill) => (skill.source ?? OWN_SKILLS) === source);
    return { source, lines: renderSkillLines(group), names: fenced([t("be_systemPromptBuilder.namesOnly"), group.map(shownName).join(", ")]) };
  });
}
