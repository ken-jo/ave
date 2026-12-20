/** Types for `mxc-dev-holder-build.mjs`, which the build runs directly under node. */
export declare const MXC_DEV_HOLDER_MARKER: string;
export declare const MXC_DEV_HOLDER_PINS_FILE: string;
export declare function mxcDevHolderBuild(environment?: Record<string, string | undefined>): boolean;
export declare function supervisorClosure(metafile: unknown, outdir: string, absWorkingDir: string): string[];
export declare function writeMxcDevHolderPins(input: {
  repoRoot: string; outdir: string; metafile: unknown; arch: string; jobSha256: string | null; launcherPins: unknown;
}): boolean;
export declare function assertNoMxcDevHolderPayload(directory: string): void;
