/** Opens the project instructions, the only section of the system prompt that differs between projects; it is the last one. */
export const PROJECT_INSTRUCTIONS_OPEN = "<ave-project-agents-context ";

/** How many leading characters of a system prompt are equal in every conversation of the same settings. */
export function fixedSystemPromptLength(systemPrompt: string): number {
  const at = systemPrompt.indexOf(`\n\n${PROJECT_INSTRUCTIONS_OPEN}`);
  return at < 0 ? systemPrompt.length : at;
}
