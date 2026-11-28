export interface MxcReleaseGateRecord {
  readonly schema: 1;
  readonly platform: "win32";
  readonly arch: string;
  readonly appVersion: string;
  readonly launcherSha256: string;
  readonly evidence: Readonly<Record<string, true>>;
}

export declare const MXC_RELEASE_GATE_FIELDS: readonly string[];
export declare function buildMxcReleaseGateRecord(input: {
  appVersion: unknown;
  arch: string;
  observations: unknown;
  pins?: unknown;
}): MxcReleaseGateRecord;
export declare function mxcReleaseGateRecordFile(root: string, arch: string): string;
export declare function writeMxcReleaseGateRecord(input: { arch: string; observationsFile: string; root?: string; pins?: unknown }): string;
export declare function parseArguments(argv: readonly string[]): { arch: string; observationsFile: string };
