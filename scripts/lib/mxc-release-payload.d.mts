export type MxcReleasePayload = Readonly<Record<string, string>>;
export interface MxcReleasePayloadRoots {
  readonly files: readonly string[];
  readonly trees: readonly string[];
}
export interface MxcReleasePayloadFs {
  lstat(path: string): Promise<{ isSymbolicLink(): boolean; isFile(): boolean; isDirectory(): boolean }>;
  readdir(path: string): Promise<string[]>;
  open(path: string, flags: "r"): Promise<{
    read(buffer: Buffer, offset: number, length: number, position: null): Promise<{ bytesRead: number }>;
    close(): Promise<void>;
  }>;
}

export declare const SUPERVISOR_RUNTIME_PINS: string;
export declare function mxcReleasePayloadRoots(arch: string): MxcReleasePayloadRoots;
export declare function deriveMxcReleasePayloadRoots(build: unknown, arch: string): MxcReleasePayloadRoots;
export declare function measureMxcReleasePayload(resources: string, arch: string, fs?: MxcReleasePayloadFs): Promise<Record<string, string>>;
export declare function sameMxcReleasePayload(left: MxcReleasePayload, right: MxcReleasePayload): boolean;
