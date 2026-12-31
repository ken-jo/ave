/** Whether this host process can present and settle a local approval request. */
export type ApprovalSurface = "interactive" | "unavailable";

/** One locally minted authority selects unattended policy for one CLI turn without widening tool, plugin, MCP, or egress scope. Remote turns cannot inherit it. */
export interface UnattendedTurnAuthority {
  readonly kind: "native-exec";
  /** The owner started the run with Allow on the command line (`--exec-approve=allow`), not only with a stored mode. */
  readonly commandLineAllow?: true;
}

const issuedUnattendedTurnAuthorities = new WeakSet<object>();

export function issueUnattendedTurnAuthority(options: { commandLineAllow?: boolean } = {}): UnattendedTurnAuthority {
  const authority: UnattendedTurnAuthority = Object.freeze({ kind: "native-exec", ...(options.commandLineAllow ? { commandLineAllow: true as const } : {}) });
  issuedUnattendedTurnAuthorities.add(authority);
  return authority;
}

/** True only for an authority minted in this process. */
export function isIssuedUnattendedTurnAuthority(
  value: unknown,
): value is UnattendedTurnAuthority {
  return typeof value === "object" && value !== null
    && issuedUnattendedTurnAuthorities.has(value);
}

/** Consume once; retained references, steering reruns, and lookalikes cannot authorize another turn. */
export function consumeUnattendedTurnAuthority(value: unknown): boolean {
  if (!isIssuedUnattendedTurnAuthority(value)) return false;
  issuedUnattendedTurnAuthorities.delete(value);
  return true;
}
