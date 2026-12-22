export type WindowsNativeTestFixtureTarget = "nativeTestFixture" | "argvEchoFixture" | "jobRootProbeFixture";

export interface WindowsNativeTestFixtureOptions {
  root?: string;
  arch?: string;
  expectedReceiptSha256?: string;
}

export function withVerifiedWindowsFixture<T>(
  target: WindowsNativeTestFixtureTarget,
  launch: (executablePath: string) => T,
  options?: WindowsNativeTestFixtureOptions,
): T;

export function stageVerifiedWindowsFixture(
  target: WindowsNativeTestFixtureTarget,
  destination: string,
  options?: WindowsNativeTestFixtureOptions,
): { path: string; sha256: string };
