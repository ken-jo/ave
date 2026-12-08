export interface VerifiedInputHold {
  isHeld(): boolean;
  release(): void | Promise<void>;
}

export interface VerifiedNativePlan {
  readonly holdInputs?: (() => Promise<VerifiedInputHold>) | undefined;
  readonly executable: string;
  readonly hostRead?: {
    readonly cwd: import("../shell-working-directory-identity.js").ShellWorkingDirectoryIdentity;
    readonly onlyForHostDecision: boolean;
    readonly stageWorktree?: true;
    readonly bashExecutable?: string;
  };
  readonly powerShellScript?: string;
  readonly args: readonly string[];
  readonly environment: Readonly<Record<string, string>>;
  readonly prepareEnvironment?: (base: Readonly<Record<string, string>>) => Record<string, string>;
  readonly available?: () => boolean;
  readonly revalidateLaunch?: () => Promise<boolean>;
  readonly assertExecutableCurrent?: () => void;
  /** Repository-aware preparation; runs only after the permission decision permits the verified read. */
  readonly repositoryProbe?: (authorized: () => boolean) => Promise<boolean>;
  /** Post-run evidence check; resolves to a refusal message when the output must be discarded. */
  readonly resultRefusal?: () => Promise<string | undefined>;
  readonly proof:
    | { readonly kind: "literal-evaluation"; readonly payloadIndexes: readonly number[]; readonly changesState: false }
    | { readonly kind: "static-complete"; readonly changesState: false };
}
