// Image token estimates follow the provider that receives the image.
import { describe, expect, it } from "vitest";
import {
  anthropicImageTokens,
  estimateMultimodalTokenOverhead,
  estimateUserMessageTokens,
  imageTokenRouteForVendor,
} from "../multimodal-token-estimate.js";

const image = (width: number, height: number) => ({ type: "image", width, height });

describe("Claude image tokens (docs table, build-with-claude/vision)", () => {
  it.each([
    [200, 200, 64, 64],
    [1000, 1000, 1_296, 1_296],
    [1092, 1092, 1_521, 1_521],
    [1920, 1080, 1_560, 2_691],
    [2000, 1500, 1_564, 3_888],
    [3840, 2160, 1_560, 4_784],
  ])("%ix%i costs %i on the standard tier and %i on the high-resolution tier", (width, height, standard, high) => {
    expect(anthropicImageTokens(width, height, "standard")).toBe(standard);
    expect(anthropicImageTokens(width, height, "high-resolution")).toBe(high);
  });

  it("resizes on the token budget even when both edges fit (A4 scan example)", () => {
    // 1075x1520 resizes to 924x1307 on the standard tier: 33 x 47 patches.
    expect(anthropicImageTokens(1075, 1520, "standard")).toBe(33 * 47);
    expect(anthropicImageTokens(1075, 1520, "high-resolution")).toBe(39 * 55);
  });
});

describe("route-correct image estimate", () => {
  it("uses Claude patches on the Claude route, not the OpenAI tile formula", () => {
    expect(estimateMultimodalTokenOverhead([image(1024, 1024)], "anthropic")).toBe(37 * 37);
    expect(estimateMultimodalTokenOverhead([image(1920, 1080)], "anthropic")).toBe(2_691);
  });

  it("keeps the OpenAI tile formula on OpenAI routes", () => {
    expect(estimateMultimodalTokenOverhead([image(1024, 1024)], "openai")).toBe(85 + 4 * 170);
    expect(estimateMultimodalTokenOverhead([image(512, 512)], "openai")).toBe(85 + 170);
  });

  it("takes the larger estimate for a custom endpoint whose wire is not known here", () => {
    expect(estimateMultimodalTokenOverhead([image(1024, 1024)], "conservative")).toBe(37 * 37);
    expect(estimateMultimodalTokenOverhead([image(100, 100)], "conservative")).toBe(85 + 170);
  });

  it("maps each vendor to its image tokenizer", () => {
    expect(imageTokenRouteForVendor("claude")).toBe("anthropic");
    expect(imageTokenRouteForVendor("openai")).toBe("openai");
    expect(imageTokenRouteForVendor("azure-foundry")).toBe("openai");
    // A custom endpoint can speak either protocol; never undercount it.
    expect(imageTokenRouteForVendor("openai-compatible")).toBe("conservative");
    // Other routes and callers that name no route keep the tile formula they had.
    expect(imageTokenRouteForVendor("gemini")).toBe("openai");
    expect(imageTokenRouteForVendor("vertex-ai")).toBe("openai");
    expect(imageTokenRouteForVendor(undefined)).toBe("openai");
  });

  it("applies the route to user messages", () => {
    const content = [{ type: "text", text: "see" }, image(1024, 1024)];
    expect(estimateUserMessageTokens(content, "anthropic") - estimateUserMessageTokens(content, "openai")).toBe(37 * 37 - 765);
  });
});
