export interface WindowsPathKindProfileSettings {
  readonly "opt-level": number;
  readonly "codegen-units": number;
  readonly strip: string;
  readonly [setting: string]: string | number | boolean;
}

export interface WindowsPathKindToolPaths {
  rustc: string;
  cargo: string;
  linker: string;
}

interface WindowsPathKindFileIdentity {
  path: string;
  sha256: string;
}

interface WindowsPathKindInputs {
  systemRoot: string;
  sysroot: string;
  sdkImports: string;
  staticCrt: string[];
  tools: WindowsPathKindFileIdentity[];
  rustLibraries: WindowsPathKindFileIdentity[];
  libraries: WindowsPathKindFileIdentity[];
}

export interface WindowsPathKindCompiler extends WindowsPathKindToolPaths {
  toolchain: string;
  compiler: string;
  host: string;
  target: string;
  rustupRoot: string;
  inputs: WindowsPathKindInputs;
  profile: string;
  profileSettings: WindowsPathKindProfileSettings;
  rustflags: string[];
}

export interface WindowsPathKindBuild {
  identity: WindowsPathKindCompiler;
  targetDir: string;
  invocation: string;
}

export const WINDOWS_PATH_KIND_PROFILE: string;
export const WINDOWS_PATH_KIND_PROFILE_SETTINGS: WindowsPathKindProfileSettings;
export function windowsPathKindRustupRoot(): string;
export function windowsPathKindToolPaths(rustupRoot: string, toolchain: string, host: string): WindowsPathKindToolPaths;
export function windowsPathKindSystemEnvironment(systemRoot: string): NodeJS.ProcessEnv;
export function windowsPathKindRustflags(linker: string, inputs: WindowsPathKindInputs): string[];
export function windowsPathKindToolchain(root: string): string;
export function windowsPathKindTarget(arch: string): string;
export function windowsPathKindCompiler(root: string, arch: string): WindowsPathKindCompiler;
type WindowsPathKindTarget =
  | "ave-path-kind"
  | "ave-path-pin-test"
  | "ave-path-kind-hold-fixture"
  | "ave_path_facts"
  | "ave-owner-claim"
  | "ave-owner-claim-fixture"
  | "ave-git-arch"
  | "ave-notification-cleanup"
  | "ave-notification-cleanup-fixture"
  | "ave-uninstall-dialog-observer-fixture"
  | "ave-owner-flow-probe-fixture"
  | "ave-uninstall-dialog-probe-fixture"
  | "ave-native-test-fixture"
  | "ave-argv-echo-fixture"
  | "ave-mxc-kernel-objects-probe"
  | "ave-job-root-probe"
  | "ave-job-root-probe-fixture";
export function windowsPathKindCompilerCommand(identity: WindowsPathKindCompiler, targetDir: string, metadata: string, name?: WindowsPathKindTarget): string;
export function assertWindowsPathKindInvocation(build: WindowsPathKindBuild, name?: WindowsPathKindTarget): void;
export function windowsPathKindPath(arch: string): string;
export function windowsPathKindHoldFixturePath(arch: string): string;
export function windowsGitArchPath(arch: string): string;
export function windowsNotificationCleanupPath(arch: string): string;
export function windowsNotificationCleanupFixturePath(arch: string): string;
export function windowsPathFactsPath(arch: string): string;
export function windowsOwnerClaimPath(arch: string): string;
export function windowsOwnerClaimFixturePath(arch: string): string;
export function windowsUninstallDialogObserverFixturePath(arch: string): string;
export function windowsOwnerFlowProbeFixturePath(arch: string): string;
export function windowsUninstallDialogProbeFixturePath(arch: string): string;
export function windowsNativeTestFixturePath(arch: string): string;
export function windowsArgvEchoFixturePath(arch: string): string;
export function windowsMxcKernelObjectsProbePath(arch: string): string;
export function windowsJobRootProbePath(arch: string): string;
export function windowsJobRootProbeFixturePath(arch: string): string;
export function windowsJobRootProbeDir(arch: string): string;
export function windowsJobRootProbeReceiptPath(arch: string): string;
export function windowsUninstallDialogToolsDir(arch: string): string;
export function windowsUninstallDialogToolsReceiptPath(arch: string): string;
export function windowsPathKindReceiptPath(arch: string): string;
export function windowsPathKindCrateFiles(root: string): string[];
export function assertWindowsPathKindLinkInputs(stdout: string, identity: WindowsPathKindCompiler, buildDir: string, exe: string): void;
export function assertWindowsPathKindInputDigests(inputs: WindowsPathKindInputs): void;
export function windowsPathKindSourceDigest(root: string, crateRoot?: string): string;
export function assertWindowsPathKindMachine(bytes: Buffer, arch: string): void;
export function assertWindowsPeSystemImports(bytes: Buffer, allowedDlls: ReadonlySet<string>): void;
export function assertSystemImports(bytes: Buffer, name?: WindowsPathKindTarget): void;
export function windowsPathKindReceipt(root: string, arch: string, build: WindowsPathKindBuild, binary: Buffer, name?: WindowsPathKindTarget): WindowsPathKindBuild & {
  sourceSha256: string;
  binarySha256: string;
};
export function assertWindowsPathKindArtifactDigests(root: string, arch: string, digests: {
  binarySha256?: string;
  receiptSha256?: string;
  holdFixtureSha256?: string;
  gitArch?: boolean;
}): void;
export function verifyWindowsPathKindIdentity(root: string, arch: string, identity: WindowsPathKindCompiler): void;
export function verifyWindowsPathKindReceipt(root: string, arch: string, options: {
  gitArch: true;
  uninstallDialogFixtures?: boolean;
  fixture?: boolean;
  expectedReceiptSha256?: string;
}): {
  gitArchSha256: string;
  notificationCleanupSha256: string;
  uninstallDialogObserverSha256?: string;
  ownerFlowProbeSha256?: string;
  uninstallDialogProbeSha256?: string;
  nativeTestFixtureSha256?: string;
  argvEchoFixtureSha256?: string;
  mxcKernelObjectsProbeSha256?: string;
  jobRootProbeSha256?: string;
  jobRootProbeFixtureSha256?: string;
};
export function verifyWindowsPathKindReceipt(root: string, arch: string, options: {
  gitArch?: false;
  uninstallDialogFixtures: true;
  fixture?: boolean;
  expectedReceiptSha256?: string;
}): {
  uninstallDialogObserverSha256: string;
  ownerFlowProbeSha256: string;
  uninstallDialogProbeSha256: string;
  nativeTestFixtureSha256?: string;
  argvEchoFixtureSha256?: string;
  mxcKernelObjectsProbeSha256?: string;
  jobRootProbeSha256?: string;
  jobRootProbeFixtureSha256?: string;
};
export function verifyWindowsPathKindReceipt(root: string, arch: string, options: {
  gitArch?: false;
  uninstallDialogFixtures?: false;
  fixture: true;
  expectedReceiptSha256?: string;
}): {
  nativeTestFixtureSha256: string;
  argvEchoFixtureSha256: string;
  mxcKernelObjectsProbeSha256: string;
  jobRootProbeSha256: string;
  jobRootProbeFixtureSha256: string;
};
export function verifyWindowsPathKindReceipt(root: string, arch: string): void;
