type MxcPackagedPayload = Readonly<Record<string, string>>;
interface MxcPackagedPayloadRoots {
  readonly files: readonly string[];
  readonly trees: readonly string[];
}
export declare function mxcPackagedPayloadRoots(arch: string): MxcPackagedPayloadRoots;
export declare function deriveMxcPackagedPayloadRoots(build: unknown, arch: string): MxcPackagedPayloadRoots;
export declare function measureMxcPackagedPayload(resources: string, arch: string): Promise<Record<string, string>>;
export declare function sameMxcPackagedPayload(left: MxcPackagedPayload, right: MxcPackagedPayload): boolean;
