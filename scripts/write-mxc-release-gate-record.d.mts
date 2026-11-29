export interface MxcReleaseGateRecord {
  readonly schema: 3;
  readonly platform: "win32";
  readonly arch: string;
  readonly appVersion: string;
  readonly launcherSha256: string;
  readonly payload: Readonly<Record<string, string>>;
  readonly payloadIdentity: { readonly asarHeaderSha256: string; readonly sizes: Readonly<Record<string, number>> };
  readonly observationsSha256: string;
  readonly evidence: Readonly<Record<string, true>>;
  readonly observed: { readonly inbound: { readonly listening: boolean; readonly hostConnected: boolean; readonly accepted: number } };
}

export declare const MXC_RELEASE_GATE_FIELDS: readonly string[];
export declare const MXC_RELEASE_GATE_ROWS: Readonly<Record<string, string>>;
export declare const MXC_RELEASE_GATE_PROBE: string;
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
