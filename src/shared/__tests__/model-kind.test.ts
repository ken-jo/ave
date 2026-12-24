import { describe, expect, it } from "vitest";
import { modelFit, modelKinds } from "../model-kind.js";

const OUTPUTS: Array<[string, string[], ReturnType<typeof modelKinds>]> = [
  ["text", ["text"], ["chat"]],
  ["singular embedding", ["embedding"], ["embedding"]],
  ["plural embeddings", ["embeddings"], ["embedding"]],
  ["singular decision", ["decision"], ["decision"]],
  ["plural decisions", ["decisions"], ["decision"]],
  ["several", ["text", "image", "embedding"], ["chat", "embedding"]],
  ["none a job uses", ["rerank"], []],
];

describe("model kinds", () => {
  it.each(OUTPUTS)("reads %s output from the listing", (_name, outputModalities, kinds) => {
    expect(modelKinds({ vendor: "openrouter", model: "vendor/plain", entry: { outputModalities } })).toEqual(kinds);
  });

  it("trusts the listing over the name, and the name over the catalog", () => {
    expect(modelKinds({ vendor: "openrouter", model: "vendor/embed-chat", entry: { outputModalities: ["text"] } })).toEqual(["chat"]);
    expect(modelKinds({ vendor: "openai", model: "gpt-5.4" })).toEqual(["chat"]);
    expect(modelKinds({ vendor: "openai", model: "text-embedding-3-small" })).toEqual(["embedding"]);
    expect(modelKinds({ vendor: "openai", model: "text-embedding-unheard-of" })).toBeUndefined();
  });

  it("tells guard models apart only once the listing states text output", () => {
    expect(modelKinds({ vendor: "openrouter", model: "vendor/llama-guard-4", entry: { outputModalities: ["text"] } })).toEqual(["chat", "guard"]);
    expect(modelKinds({ vendor: "ollama", model: "llama-guard3" })).toBeUndefined();
  });
});

describe("how a model fits a job", () => {
  it("decides by stated kinds", () => {
    expect(modelFit("embedding", "m", ["embedding"])).toBe("yes");
    expect(modelFit("decision", "m", ["chat"])).toBe("no");
    expect(modelFit("chat", "m", [])).toBe("no");
  });

  it("counts an untagged model as chat unless its name speaks against it, and never as another kind", () => {
    expect(modelFit("chat", "my-merge", undefined)).toBe("yes");
    expect(modelFit("chat", "nomic-embed-text", undefined)).toBe("unknown");
    expect(modelFit("embedding", "nomic-embed-text", undefined)).toBe("unknown");
    expect(modelFit("decision", "my-merge", undefined)).toBe("unknown");
  });
});
