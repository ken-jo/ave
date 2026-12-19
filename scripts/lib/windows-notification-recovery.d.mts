export function prepareNotificationRecoveryPair(options?: {
  env?: Record<string, string | undefined>;
  arch?: string;
  root?: string;
}): { directory: string; script: string; sha256: string };
