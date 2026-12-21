export type DaemonSigningPolicy = { profile: "disabled" } | { profile: "development" } | { profile: "release"; team: string };
export function daemonSigningPolicy(profile: string, team?: string): DaemonSigningPolicy;
export function daemonPolicyPin(policy: DaemonSigningPolicy): string;
export function verifyDaemonHost(file: string, policy: DaemonSigningPolicy, timeout?: number): string;
export function verifyDaemonSignature(file: string, policy: DaemonSigningPolicy, timeout?: number): string;
