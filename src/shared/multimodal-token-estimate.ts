import { estimateTokens } from "./token-estimate.js";

export type MultimodalTokenEstimatePart = {
  type: string;
  text?: string;
  image?: string;
  data?: string;
  mimeType?: string;
  width?: number;
  height?: number;
  bytes?: number;
};

/** Keep shared user content structural so engine-only message types do not enter renderer bundles. */
export type UserContentForTokenEstimate = string | readonly MultimodalTokenEstimatePart[];

/** Represent payload bytes with stable markers and account for multimodal overhead separately. */
export function serializeUserContentForEstimation(content: UserContentForTokenEstimate): string {
  const contentForEstimation = typeof content === "string"
    ? content
    : content
        .map((part) =>
          part.type === "text"
            ? (part.text ?? "")
            : `[${part.type}:${part.type === "image" ? (part.mimeType ?? "image") : part.mimeType}]`,
        )
        .join("\n");
  return JSON.stringify({ role: "user", content: contentForEstimation });
}

export function estimateUserMessageTokens(content: UserContentForTokenEstimate, route: ImageTokenRoute): number {
  return estimateTokens(serializeUserContentForEstimation(content)) +
    (typeof content === "string" ? 0 : estimateMultimodalTokenOverhead(content, route));
}

/** Undefined means unsendable; do not charge synthetic empty-message wrapper cost. */
export function toUserContentForEstimation(
  text: string,
  attachments: readonly MultimodalTokenEstimatePart[] = [],
): UserContentForTokenEstimate | undefined {
  if (text.length === 0 && attachments.length === 0) return undefined;
  return attachments.length === 0 ? text : [{ type: "text", text }, ...attachments];
}

export function estimateOutgoingUserMessageTokens(
  text: string,
  attachments: readonly MultimodalTokenEstimatePart[],
  route: ImageTokenRoute,
): number {
  const content = toUserContentForEstimation(text, attachments);
  return content === undefined ? 0 : estimateUserMessageTokens(content, route);
}

/** A Claude model's image resolution tier; `resolveImageTokenRoute` in `context-budget.ts` picks it from the catalog. */
export type ClaudeImageTier = keyof typeof ANTHROPIC_IMAGE_TIERS;

/**
 * Which provider's image tokenizer applies, and on Claude which resolution tier. `conservative` is for a
 * custom endpoint, whose wire may be either protocol: it takes the larger of the high-resolution patch
 * count and the tile count, so its context pressure is never undercounted. Resolve it per route with
 * `resolveImageTokenRoute` (`context-budget.ts`); this module stays free of the model catalog.
 */
export type ImageTokenRoute =
  | { readonly kind: "anthropic"; readonly tier: ClaudeImageTier }
  | { readonly kind: "openai" }
  | { readonly kind: "conservative" };

export function estimateMultimodalTokenOverhead(parts: readonly MultimodalTokenEstimatePart[], route: ImageTokenRoute): number {
  return parts.reduce((sum, part) => {
    if (part.type === "image") return sum + estimateImageTokens(part, route);
    if (part.type === "file") return sum + estimateDataTokens(part.data);
    return sum;
  }, 0);
}

function estimateImageTokens(part: MultimodalTokenEstimatePart, route: ImageTokenRoute): number {
  const width = normalizeMultimodalTokenEstimateDimension(part.width) ?? 1024;
  const height = normalizeMultimodalTokenEstimateDimension(part.height) ?? 1024;
  if (route.kind === "anthropic") return anthropicImageTokens(width, height, route.tier);
  if (route.kind === "openai") return openAiTileImageTokens(width, height);
  return Math.max(anthropicImageTokens(width, height, "high-resolution"), openAiTileImageTokens(width, height));
}

// OpenAI tile formula (gpt-4o / gpt-4.1 high detail): 85 base tokens plus 170 per 512 px tile.
// https://platform.openai.com/docs/guides/images-vision#calculating-costs
function openAiTileImageTokens(width: number, height: number): number {
  const tiles = Math.max(1, Math.ceil(width / 512) * Math.ceil(height / 512));
  return 85 + tiles * 170;
}

// Claude costs one visual token per 28x28 px patch, after downscaling the image to the largest
// aspect-preserving size within the model tier's long-edge and visual-token limits.
// https://platform.claude.com/docs/en/build-with-claude/vision#resolution-and-token-cost
// https://platform.claude.com/docs/en/build-with-claude/vision-coordinates#how-claude-resizes-and-pads-images
const ANTHROPIC_IMAGE_TIERS = {
  standard: { maxEdge: 1_568, maxTokens: 1_568 },
  "high-resolution": { maxEdge: 2_576, maxTokens: 4_784 },
} as const;
const ANTHROPIC_PATCH = 28;

function anthropicPatches(width: number, height: number): number {
  return Math.ceil(width / ANTHROPIC_PATCH) * Math.ceil(height / ANTHROPIC_PATCH);
}

// Python round(): exact .5 ties go to the even neighbour, as the API resolves them.
function roundTiesToEven(value: number): number {
  const floor = Math.floor(value);
  if (value - floor !== 0.5) return Math.round(value);
  return floor % 2 === 0 ? floor : floor + 1;
}

/** Visual tokens for one image on a Claude tier, following the documented reference resize. */
export function anthropicImageTokens(width: number, height: number, tier: ClaudeImageTier): number {
  const { maxEdge, maxTokens } = ANTHROPIC_IMAGE_TIERS[tier];
  const fits = (w: number, h: number) =>
    Math.ceil(w / ANTHROPIC_PATCH) * ANTHROPIC_PATCH <= maxEdge
    && Math.ceil(h / ANTHROPIC_PATCH) * ANTHROPIC_PATCH <= maxEdge
    && anthropicPatches(w, h) <= maxTokens;
  if (fits(width, height)) return anthropicPatches(width, height);
  const long = Math.max(width, height);
  const aspect = long / Math.min(width, height);
  // Binary search along the long edge for the largest aspect-preserving size that fits.
  let lo = 1;
  let hi = long;
  const short = (edge: number) => Math.max(roundTiesToEven(edge / aspect), 1);
  while (lo + 1 < hi) {
    const mid = Math.floor((lo + hi) / 2);
    if (fits(mid, short(mid))) lo = mid;
    else hi = mid;
  }
  return anthropicPatches(lo, short(lo));
}

function estimateDataTokens(data: string | undefined): number {
  if (!data) return 0;
  return Math.ceil(data.length / 4) + 1;
}

/** Bound untrusted image metadata before tile estimation. */
export function normalizeMultimodalTokenEstimateDimension(value: unknown): number | undefined {
  if (typeof value !== "number" || !Number.isFinite(value) || value <= 0) return undefined;
  return Math.min(8192, Math.ceil(value));
}
