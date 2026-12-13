export type MxcPackagedPayload = Readonly<Record<string, string>>;
export interface MxcPackagedPayloadRoots {
  readonly files: readonly string[];
  readonly trees: readonly string[];
}
export interface MxcPackagedPayloadFs {
  lstat(path: string): Promise<{ isSymbolicLink(): boolean; isFile(): boolean; isDirectory(): boolean; size: number }>;
  readdir(path: string): Promise<string[]>;
  open(path: string, flags: "r"): Promise<{
    read(buffer: Buffer, offset: number, length: number, position: null): Promise<{ bytesRead: number }>;
    close(): Promise<void>;
  }>;
}

export declare function mxcPackagedPayloadRoots(arch: string): MxcPackagedPayloadRoots;
export declare function deriveMxcPackagedPayloadRoots(build: unknown, arch: string): MxcPackagedPayloadRoots;
export declare function measureMxcPackagedPayload(resources: string, arch: string, fs?: MxcPackagedPayloadFs): Promise<Record<string, string>>;
export declare function sameMxcPackagedPayload(left: MxcPackagedPayload, right: MxcPackagedPayload): boolean;
