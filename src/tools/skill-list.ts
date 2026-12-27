import { onDemandBuiltins } from "./on-demand-builtins.js";
import { createDynamicTool, type Tool } from "./base.js";
import type { SkillStore } from "../main/skill-store.js";
import { matchCatalog } from "../shared/catalog-match.js";
import { listedSkill } from "../prompts/skill-lines.js";
import { t } from "../i18n/index.js";

const MAX_MATCHES = 10;

export function createSkillListTool(store: SkillStore): Tool {
  return createDynamicTool({
    name: "skill_list",
    onDemand: onDemandBuiltins.skill_list(),
    description: t("be_skillList.toolDescription"),
    source: "builtin",
    category: "read",
    isReadOnly: () => true,
    jsonSchema: { type: "object", properties: { query: { type: "string", description: t("be_skillList.queryDescription") } } },
    execute: async (input, ctx) => {
      const skills = store.listCatalogSync(ctx.cwd);
      const query = (input as { query?: unknown } | null)?.query;
      const answer = typeof query === "string" && query.trim()
        ? { skills: matchCatalog(query, skills.map((skill) => ({ ...listedSkill(skill), skill })), MAX_MATCHES).map(({ skill }) => skill) }
        : { names: skills.map(({ name }) => name) };
      return { output: JSON.stringify(answer), isError: false };
    },
  });
}
