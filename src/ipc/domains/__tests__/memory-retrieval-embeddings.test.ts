import { describe, expect, it, vi } from "vitest";
import { localMemoryEmbeddings } from "../memory-retrieval-embeddings.js";

describe("memory retrieval embeddings over the local model", () => {
  it("follows the setting on every read, default off, and loads nothing to answer it", () => {
    let features: { memoryRetrievalEmbeddings?: boolean } | undefined;
    const embed = vi.fn();
    const option = localMemoryEmbeddings({ get: ((key: string) => (key === "features" ? features : undefined)) as never }, embed);
    expect(option.isEnabled()).toBe(false);
    features = { memoryRetrievalEmbeddings: true };
    expect(option.isEnabled()).toBe(true);
    features = { memoryRetrievalEmbeddings: false };
    expect(option.isEnabled()).toBe(false);
    expect(embed).not.toHaveBeenCalled();
  });

  it("embeds through the memory-map runtime and passes its refusal through", async () => {
    const embed = vi.fn(async (texts: string[]) => texts.map(() => Array.from({ length: 384 }, (_, index) => (index === 0 ? 1 : 0))));
    const provider = await localMemoryEmbeddings({ get: (() => undefined) as never }, embed).load();
    expect(provider).toMatchObject({ id: expect.stringMatching(/^intfloat\/multilingual-e5-small@/), dimensions: 384, minSimilarity: 0.82 });
    const signal = new AbortController().signal;
    const [vector] = await provider.embed(["note"], signal);
    expect(vector).toBeInstanceOf(Float32Array);
    expect(vector?.[0]).toBe(1);
    expect(embed).toHaveBeenCalledWith(["note"], signal);

    embed.mockRejectedValueOnce(Object.assign(new Error("model-unconfigured"), { code: "model-unconfigured" }));
    await expect(provider.embed(["note"])).rejects.toThrow("model-unconfigured");
  });
});
