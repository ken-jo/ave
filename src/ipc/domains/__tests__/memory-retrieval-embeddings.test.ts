import { describe, expect, it, vi } from "vitest";
import { localMemoryEmbeddings } from "../memory-retrieval-embeddings.js";

function embedder() {
  return {
    embed: vi.fn(async (texts: string[], _signal: AbortSignal, _purpose: "query" | "backfill") =>
      texts.map(() => Array.from({ length: 384 }, (_, index) => (index === 0 ? 1 : 0)))),
    release: vi.fn(),
  };
}

describe("memory retrieval embeddings over the local model", () => {
  it("follows the setting on every read, default off, and loads nothing to answer it", () => {
    let features: { memoryRetrievalEmbeddings?: boolean } | undefined;
    const local = embedder();
    const option = localMemoryEmbeddings({ get: ((key: string) => (key === "features" ? features : undefined)) as never }, local);
    expect(option.isEnabled()).toBe(false);
    features = { memoryRetrievalEmbeddings: true };
    expect(option.isEnabled()).toBe(true);
    features = { memoryRetrievalEmbeddings: false };
    expect(option.isEnabled()).toBe(false);
    expect(local.embed).not.toHaveBeenCalled();
    option.release?.();
    expect(local.release).toHaveBeenCalledOnce();
  });

  it("embeds through the memory-map runtime with the request's purpose and passes its refusal through", async () => {
    const local = embedder();
    const provider = await localMemoryEmbeddings({ get: (() => undefined) as never }, local).load();
    expect(provider).toMatchObject({ id: expect.stringMatching(/^intfloat\/multilingual-e5-small@/), dimensions: 384, minSimilarity: 0.82 });
    const signal = new AbortController().signal;
    const [vector] = await provider.embed(["note"], signal, "query");
    expect(vector).toBeInstanceOf(Float32Array);
    expect(vector?.[0]).toBe(1);
    expect(local.embed).toHaveBeenCalledWith(["note"], signal, "query");

    local.embed.mockRejectedValueOnce(Object.assign(new Error("model-unconfigured"), { code: "model-unconfigured" }));
    await expect(provider.embed(["note"])).rejects.toThrow("model-unconfigured");
    expect(local.embed).toHaveBeenLastCalledWith(["note"], expect.any(AbortSignal), "backfill");
  });
});
