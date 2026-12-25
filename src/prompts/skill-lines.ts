import type { SkillCatalogEntry } from "../main/skill-store.js";
import type { CatalogEntry } from "../shared/catalog-match.js";
import { t } from "../i18n/index.js";

/** A skill the model may read. Whoever wrote the skill wrote its text. */
export interface ListedSkill extends CatalogEntry {
  /** A person's own, not one of an extension or server. */
  own: boolean;
}

const LINE_DESCRIPTION_CHARS = 100;
const FULL_DESCRIPTION_CHARS = 1_024;

export const listedSkill = ({ name, description, triggers, pluginOwner, mcpOrigin }: SkillCatalogEntry): ListedSkill => ({
  name, description, own: !pluginOwner && !mcpOrigin,
  ...(pluginOwner ? { plainName: pluginOwner.localId } : {}),
  searchWords: [...triggers, ...(mcpOrigin ? mcpOrigin.uri.split(/[^\p{L}\p{N}]+/u) : [])].join(" "),
});

/** One line of a skill's own text: no line break to start another entry with, no tag to leave the fence with. */
function plainLine(text: string, maxChars = Infinity): string {
  const line = text.replace(/\s+/g, " ").replace(/[<>]/g, "").trim();
  return line.length <= maxChars ? line : `${line.slice(0, maxChars - 1).trimEnd()}…`;
}

/** Skills by name and description, inside a fence that says the text is not Ave's. */
export function renderSkillLines(skills: readonly ListedSkill[], length: "line" | "full" = "line"): string {
  return [
    '<ave-available-skills trust="untrusted-metadata">',
    ...skills.map(({ name, description }) => {
      const text = plainLine(description, length === "full" ? FULL_DESCRIPTION_CHARS : LINE_DESCRIPTION_CHARS) || t("be_systemPromptBuilder.skillNoDescription");
      // The name is what skill_load takes, so it is never cut; it says itself which extension or server it comes from.
      return `- ${JSON.stringify(plainLine(name))}: ${text}`;
    }),
    "</ave-available-skills>",
  ].join("\n");
}
