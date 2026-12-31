import type { ChildProcess, SpawnOptions } from "node:child_process";

interface MacosAveCorePackage {
  appBundle: string;
  arch?: string;
}
export declare function packagedMacosAveCore(appBundle: string, arch?: string): string;
export declare function packageMacosAveCore(options: MacosAveCorePackage): {
  executable: string;
  imageSha256: string;
  binarySha256: string;
};
export declare function createMacosAveCoreLauncher(options: MacosAveCorePackage & {
  imageSha256: string;
  allowAdHoc?: boolean;
}): {
  executable: string;
  launch(file: string, args: string[], options: SpawnOptions): ChildProcess;
  verify(): { signing: "ad-hoc" } | { signing: "developer-id"; team: string };
};
