/** What a model answers with, from the facts the listings carry, and whether that fits a job a settings row picks a model for. */
import { catalogModelFor } from "./context-budget.js";
import type { LlmModelListEntry } from "./llm-model-list.js";

export type ModelKind = "chat" | "decision" | "embedding" | "guard";

const KIND_BY_OUTPUT: Readonly<Record<string, ModelKind>> = {
  text: "chat",
  decision: "decision",
  decisions: "decision",
  embedding: "embedding",
  embeddings: "embedding",
};

/** Embedding models the installed adapters take on a route whose own list names ids only. */
export const SDK_EMBEDDING_MODELS: Readonly<Record<string, readonly string[]>> = {
  openai: ["text-embedding-3-small", "text-embedding-3-large", "text-embedding-ada-002"],
  gemini: ["gemini-embedding-001", "gemini-embedding-2", "gemini-embedding-2-preview"],
};

const GUARD_NAME = /guard/iu;
const OTHER_KIND_NAME = /embed|rerank|guard|decision/iu;

/** The kinds the route's own list states, else the adapter's list, else the catalog. `undefined` when none of them says, or when
 * the name contradicts a catalog that states text output for models that have none. An empty list is a stated kind no job uses. */
export function modelKinds(params: {
  vendor: string;
  model: string;
  baseUrl?: string | undefined;
  entry?: Pick<LlmModelListEntry, "outputModalities"> | undefined;
}): readonly ModelKind[] | undefined {
  const { vendor, model, baseUrl, entry } = params;
  const stated = entry?.outputModalities;
  if (stated && stated.length > 0) return kindsOf(stated, model);
  if (SDK_EMBEDDING_MODELS[vendor]?.includes(model)) return ["embedding"];
  if (OTHER_KIND_NAME.test(model)) return undefined;
  const output = catalogModelFor(vendor, model, undefined, baseUrl)?.model.modalities?.output;
  return output && output.length > 0 ? kindsOf(output, model) : undefined;
}

/** No listing tags guard models: they are text models, told apart by name only once text output is stated. */
function kindsOf(outputs: readonly string[], model: string): readonly ModelKind[] {
  const kinds = [...new Set(outputs.flatMap((output) => KIND_BY_OUTPUT[output] ?? []))];
  return kinds.includes("chat") && GUARD_NAME.test(model) ? [...kinds, "guard"] : kinds;
}

/** Every connected route lists chat models, so an untagged one counts as chat unless its name says otherwise. */
export function modelFit(role: ModelKind, model: string, kinds: readonly ModelKind[] | undefined): "yes" | "unknown" | "no" {
  if (kinds) return kinds.includes(role) ? "yes" : "no";
  return role === "chat" && !OTHER_KIND_NAME.test(model) ? "yes" : "unknown";
}
