import portableSchema from "../../schemas/agent-plugins-manifest.schema.json" with { type: "json" };

/** Catalog minting, skill tools, and the turn-scope gate must share this selector grammar. */
export const PLUGIN_SKILL_SELECTOR_PATTERN =
  "plugin:([a-z][a-z0-9-]{2,127}):([a-zA-Z_][a-zA-Z0-9_]*)";

const PACKAGE_NAME_SCHEMA = portableSchema.properties.name;
const PACKAGE_NAME_PATTERN = PACKAGE_NAME_SCHEMA.pattern.slice(1, -1);
const PORTABLE_SKILL_NAME_PATTERN = "(?=[a-z0-9-]{1,64}(?![a-z0-9-]))[a-z0-9]+(?:-[a-z0-9]+)*";
const PORTABLE_SKILL_NAME = new RegExp(`^${PORTABLE_SKILL_NAME_PATTERN}(?![\\s\\S])`, "u");

export function isPortableSkillName(name: string): boolean {
  return PORTABLE_SKILL_NAME.test(name);
}

export const AGENT_PLUGIN_SKILL_SELECTOR_PATTERN =
  `(?:agent-plugin|local):((?=[a-z0-9.-]{1,${PACKAGE_NAME_SCHEMA.maxLength}}:)${PACKAGE_NAME_PATTERN}):(${PORTABLE_SKILL_NAME_PATTERN})(?![\\s\\S])`;

const PLUGIN_SKILL_SELECTOR = new RegExp(`^${PLUGIN_SKILL_SELECTOR_PATTERN}$`);
const AGENT_PLUGIN_SKILL_SELECTOR = new RegExp(`^${AGENT_PLUGIN_SKILL_SELECTOR_PATTERN}$`);

export function parsePluginSkillSelector(
  skillName: string,
): { pluginId: string; localId: string } | null {
  const match = PLUGIN_SKILL_SELECTOR.exec(skillName);
  if (!match) return null;
  return { pluginId: match[1], localId: match[2] };
}

export function parseAgentPluginSkillSelector(
  skillName: string,
): { packageName: string; localId: string } | null {
  const match = AGENT_PLUGIN_SKILL_SELECTOR.exec(skillName);
  return match ? { packageName: match[1]!, localId: match[2]! } : null;
}
