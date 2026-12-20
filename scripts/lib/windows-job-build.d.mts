// Type declarations for scripts/lib/windows-job-build.mjs.
import type { WindowsPathKindBuild, WindowsPathKindCompiler } from "./windows-path-kind-build.mjs";

export type WindowsJobTarget =
  | "ave-job" | "ave-job-failure" | "ave-job-query-failure" | "ave-job-policy-reader-test" | "ave-job-token-capabilities-fixture";
export type WindowsJobBuild = WindowsPathKindBuild;
export interface WindowsJobBinaryReceipt {
  invocation: string;
  sourceSha256: string;
  binarySha256: string;
}
export interface WindowsJobReceipt extends WindowsJobBuild {
  arch: string;
  sha256: string;
  sources: Record<string, string>;
  sourceSha256: string;
  fixtures?: Partial<Record<"failure" | "queryFailure" | "policyReader" | "tokenCapabilities", WindowsJobBinaryReceipt>>;
}
export const WINDOWS_JOB_ALLOWED_DLLS: ReadonlySet<string>;
export const WINDOWS_JOB_TARGETS: Readonly<Record<WindowsJobTarget, { source: string; feature?: string; key?: string }>>;
export function windowsJobPath(arch?: string, name?: WindowsJobTarget): string;
export function windowsJobReceiptPath(arch?: string): string;
export function windowsJobCrateFiles(root: string): string[];
export function windowsJobSourceFiles(root: string): string[];
export function windowsJobSourceEntries(root: string, crateRoot?: string): [string, string][];
export function windowsJobSourceDigest(root: string, crateRoot?: string): string;
export function windowsJobCompilerCommand(
  identity: WindowsPathKindCompiler,
  targetDir: string,
  metadata: string,
  name?: WindowsJobTarget,
): string;
export function assertWindowsJobInvocation(build: WindowsJobBuild, name?: WindowsJobTarget): void;
export function windowsJobReceipt(
  root: string,
  arch: string,
  build: WindowsJobBuild,
  binary: Buffer,
  fixtures?: Partial<Record<WindowsJobTarget, { invocation: string; bytes: Buffer }>>,
): WindowsJobReceipt;
export function verifyWindowsJobReceipt(root: string, arch: string, options?: {
  launcher?: string;
  fixtures?: boolean;
  uploadedFixtures?: boolean;
  expectedReceiptSha256?: string;
}): { sha256: string; sourceSha256: string; failure?: string; queryFailure?: string; policyReader?: string; tokenCapabilities?: string };
export function assertWindowsJobArtifactDigests(root: string, arch: string, digests: {
  jobSha256?: string;
  receiptSha256?: string;
}): void;
