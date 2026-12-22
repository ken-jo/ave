import type { CodeSandboxApi } from "./code-sandbox-api.js";

/** Built next to main.js by scripts/build-main-esbuild.mjs and listed in MAIN_BUNDLE_ROOT_FILES. */
export const CODE_SANDBOX_CHILD_FILE = "browser-code-sandbox-child.js";

const FRAME_HEADER_BYTES = 4;

const DEFAULT_LIMITS = {
  maxCodeChars: 32_768,
  maxSteps: 50_000,
  maxCallDepth: 48,
  maxBrowserCalls: 60,
  maxCollectionSize: 200_000,
  maxPrints: 100,
  maxPrintChars: 8_000,
  maxFrameBytes: 4 * 1024 * 1024,
  maxOldSpaceMb: 64,
};
export const CODE_SANDBOX_LIMITS = Object.freeze(DEFAULT_LIMITS);

export interface BrowserCodeCallPayload {
  readonly ok: boolean;
  readonly isError: boolean;
  readonly header: Record<string, unknown> | null;
  readonly body: string;
  readonly raw: string;
  readonly hasImage: boolean;
}

export type CodeSandboxHostMessage =
  | (CodeSandboxApi & { readonly type: "run"; readonly code: string })
  | { readonly type: "call-result"; readonly id: number; readonly ok: true; readonly result: BrowserCodeCallPayload }
  | { readonly type: "call-result"; readonly id: number; readonly ok: false; readonly error: string; readonly hostRefused?: true };

export type CodeSandboxChildMessage =
  | { readonly type: "ready" }
  | { readonly type: "call"; readonly id: number; readonly method: string; readonly args: Record<string, unknown> }
  | { readonly type: "done"; readonly value: unknown; readonly logs: string[] }
  | { readonly type: "error"; readonly message: string; readonly code?: string };

export function encodeCodeSandboxFrame(message: CodeSandboxHostMessage | CodeSandboxChildMessage): Buffer {
  const json = Buffer.from(JSON.stringify(message), "utf8");
  if (json.length === 0 || json.length > CODE_SANDBOX_LIMITS.maxFrameBytes) {
    throw new Error("code sandbox frame exceeds its byte limit");
  }
  const header = Buffer.allocUnsafe(FRAME_HEADER_BYTES);
  header.writeUInt32BE(json.length, 0);
  return Buffer.concat([header, json]);
}

/** Reassembles length-prefixed JSON messages from stream chunks while enforcing hard frame limits. */
export function decodeCodeSandboxFrames(onMessage: (message: unknown) => void): (chunk: Buffer) => void {
  let chunks: Buffer[] = [];
  let size = 0;
  return (chunk) => {
    chunks.push(chunk);
    size += chunk.length;
    while (size >= FRAME_HEADER_BYTES) {
      const first = chunks[0];
      const header = first && first.length >= FRAME_HEADER_BYTES ? first : Buffer.concat(chunks);
      if (header !== first) chunks = [header];
      const length = header.readUInt32BE(0);
      if (length === 0 || length > CODE_SANDBOX_LIMITS.maxFrameBytes) {
        throw new Error("code sandbox frame exceeds its byte limit");
      }
      const end = FRAME_HEADER_BYTES + length;
      if (size < end) return;
      const frame = chunks.length === 1 ? header : Buffer.concat(chunks);
      chunks = size > end ? [frame.subarray(end)] : [];
      size -= end;
      onMessage(JSON.parse(frame.toString("utf8", FRAME_HEADER_BYTES, end)));
    }
  };
}
