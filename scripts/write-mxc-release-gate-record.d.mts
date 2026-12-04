import type { MxcReleaseGateRecord } from "./lib/mxc-release-gate-record-format.mjs";

export type { MxcReleaseGateRecord };

export declare function buildMxcReleaseGateRecord(input: {
  appVersion: unknown;
  arch: string;
  probeOutput: unknown;
  payload: unknown;
  identity: unknown;
  pins?: unknown;
}): MxcReleaseGateRecord;
export declare function mxcReleaseGateRecordFile(root: string, arch: string): string;
export declare function writeMxcReleaseGateRecord(input: {
  arch: string;
  probeOutputFile: string;
  packageResources: string;
  root?: string;
  pins?: unknown;
}): Promise<{ readonly file: string; readonly payloadSha256: string }>;
export declare function parseArguments(argv: readonly string[]): { arch: string; probeOutputFile: string; packageResources: string };
