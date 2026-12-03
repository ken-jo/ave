import { formatStagedEnvelope, stagedOriginFor } from "./staged-origins.js";

export interface AgentPluginTemplatePrompt {
  id: string;
  packageName: string;
  version: string;
  name: string;
  description: string;
  argumentHint?: string;
  body: string;
}

const NAME = /^[a-z][a-z0-9-]{0,62}$/u;

/** The selected template stays package-authored after inserting the user's arguments. */
export function formatAgentPluginTemplatePrompt(prompt: AgentPluginTemplatePrompt, args: string): string {
  const namespace = prompt.id.startsWith("extension:") ? "extension" : prompt.id.startsWith("local:") ? "local" : "agent-plugin";
  if (!NAME.test(prompt.packageName) || !NAME.test(prompt.name)
    || prompt.id !== `${namespace}:${prompt.packageName}:${prompt.name}`) {
    throw new Error("invalid package template identity");
  }
  const body = prompt.body.replaceAll("{args}", () => args);
  return formatStagedEnvelope(stagedOriginFor("plugin-prompt-emitted"), body, agentPluginPromptEnvelopeSource(prompt));
}

/** The envelope source a template's run carries; main binds a selected template id to it. */
export function agentPluginPromptEnvelopeSource(prompt: Pick<AgentPluginTemplatePrompt, "id" | "packageName" | "name">): string {
  const prefix = prompt.id.startsWith("extension:") ? "extension:" : prompt.id.startsWith("local:") ? "local:" : "";
  return `plugin-prompt:${prefix}${prompt.packageName}:${prompt.name}`;
}
