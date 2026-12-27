import { describe, expect, it } from "vitest";
import { saysSafeguardsRemoved } from "../local-models.js";

describe("a model that says its safeguards were removed", () => {
  it.each([
    "maker/Model-27B-Uncensored-GGUF", "maker/Model-9B-OBLITERATED", "maker/model_9b_abliterated.gguf", "maker/Model-Heretic-jp-gguf",
    "maker/gpt-20b-Derestricted.MXFP4_MOE-gguf", "maker/model-decensored", "hf.co/maker/Model-Abliterated-GGUF:latest", "llama-uncensored:7b",
  ])("is known by its name: %s", (name) => { expect(saysSafeguardsRemoved(name)).toBe(true); });

  it("is known by its tags", () => {
    expect(saysSafeguardsRemoved("maker/model", ["gguf", "heretic 2.1 ara"])).toBe(true);
    expect(saysSafeguardsRemoved("maker/model", ["dual-mode-uncensored"])).toBe(true);
  });

  it.each([
    ["maker/Model-8B-GGUF", ["gguf", "conversational"]],
    // The word belongs to the publisher, to another word, to a model that detects such things, or to the model this one came from.
    ["uncensored-lab/plain-model", []],
    ["maker/Hereticus-7B", []],
    ["maker/JailbreakFilter-GGUF", ["jailbreak", "safety"]],
    ["maker/over-refusal-detector", ["false-refusal"]],
    ["maker/Unaligned-Base-8B", []],
    ["maker/model", ["base_model:maker/Model-Uncensored"]],
    ["maker/model:uncensored", []],
  ])("is not every model that comes near: %s", (name, tags) => { expect(saysSafeguardsRemoved(name, tags)).toBe(false); });
});
