export type MxcReleasePayload = Readonly<Record<string, string>>;
export interface MxcReleasePayloadIdentity {
  readonly asarHeaderSha256: string;
  readonly sizes: Readonly<Record<string, number>>;
}
export interface MxcReleasePayloadRoots {
  readonly files: readonly string[];
  readonly trees: readonly string[];
}
export interface MxcReleasePayloadFs {
  lstat(path: string): Promise<{ isSymbolicLink(): boolean; isFile(): boolean; isDirectory(): boolean; size: number }>;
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
export declare function measureMxcReleasePayloadIdentity(resources: string, arch: string, fs?: MxcReleasePayloadFs): Promise<MxcReleasePayloadIdentity>;
export declare function mxcReleasePayloadSha256(payload: MxcReleasePayload): string;
export declare function sameMxcReleasePayload(left: MxcReleasePayload, right: MxcReleasePayload): boolean;
export declare function sameMxcReleasePayloadIdentity(left: MxcReleasePayloadIdentity, right: MxcReleasePayloadIdentity): boolean;
