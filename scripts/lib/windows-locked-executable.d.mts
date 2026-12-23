export class WindowsExecutableError extends Error {
  constructor(message: string, code?: string);
  readonly code?: string;
}

export function windowsNativeCallsMissing(): boolean;

interface LockedExecutable {
  path: string;
  identity(): string;
  releaseParents(): void;
  close(): void;
}
export function lockWindowsExecutable(executable: string): LockedExecutable & { bytes: Buffer };
export function lockWindowsExecutable(executable: string, previous: Pick<LockedExecutable, "path" | "identity"> | undefined): LockedExecutable & { bytes: Buffer | undefined };
export function lockWindowsExecutableAsync(executable: string, checkDeadline: () => void): Promise<LockedExecutable & { bytes: Buffer }>;
export function withVerifiedWindowsExecutable<T>(executable: string, expectedSha256: string, launch: (path: string) => T): T;
