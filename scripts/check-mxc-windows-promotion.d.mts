export interface MxcWindowsAcceptance {
  readonly arch: "x64";
  readonly sourceSha: string;
  readonly runId: string;
  readonly artifactId: string;
  readonly artifactDigest: string;
  readonly assets: Readonly<Record<string, string>>;
  readonly payloadSha256: string;
  readonly installerSha256: string;
  readonly installedExeSha256: string;
}
export declare function readWindowsTagAcceptance(tag: unknown, expected: { name: string; sourceSha: string }): MxcWindowsAcceptance;
export declare function checkWindowsCandidateRun(run: unknown, acceptance: MxcWindowsAcceptance, repository: string): {
  runId: number;
  headSha: string;
};
export declare function checkWindowsCandidateArtifact(artifact: unknown, acceptance: MxcWindowsAcceptance): void;
export declare function hashReleaseFile(file: string): Promise<string>;
export declare function checkAcceptedWindowsAssets(directory: string, acceptance: MxcWindowsAcceptance): Promise<void>;
