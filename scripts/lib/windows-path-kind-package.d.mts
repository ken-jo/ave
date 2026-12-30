import type { WindowsPathKindBuild } from "../build-windows-path-kind.mjs";

export declare const WINDOWS_PATH_FACTS_BUNDLE_PIN: string;
export declare function windowsPathFactsBundlePinDeclaration(imageSha256: string): string;
export declare const WINDOWS_PATH_KIND_BUNDLE_PIN: string;
export declare function windowsPathKindBundlePinDeclaration(imageSha256: string): string;
export declare function recordWindowsPathKindPackageBuild(options: {
  appOutDir: string;
  arch: string;
  receiptPath: string | undefined;
  bundleDir: string;
  jobRoot?: string;
  build: Pick<WindowsPathKindBuild, "binarySha256" | "imageSha256">;
}): void;
export declare function assertPackagedWindowsPathKind(appOutDir: string, arch: string): void;
export declare function assertSignedWindowsPathKind(appOutDir: string, arch: string): void;
export declare function assertWindowsPathKindForSmoke(appOutDir: string, arch: string, buildRoot: string): void;
