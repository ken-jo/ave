/** What the settings page shows about the person's own computers. No key, and no path of another computer. */
export interface OwnComputersSnapshot {
  /** Null while Tailscale on this computer gives no list. */
  readonly available: readonly { readonly nodeId: string; readonly name: string; readonly online: boolean; readonly paired: boolean }[] | null;
  /** Computers this one asked. */
  readonly outgoing: readonly { readonly id: string; readonly name: string; readonly state: "connected" | "offline" | "ended"; readonly origin: string | null }[];
  /** Computers allowed here. */
  readonly incoming: readonly { readonly id: string; readonly name: string; readonly lastUsedAt: number }[];
  /** The pairing this computer asks for. */
  readonly asking: { readonly name: string; readonly digits: string | null; readonly failure: OwnComputerPairingFailure | null } | null;
  /** The pairing another computer asks for. */
  readonly request: { readonly id: string; readonly name: string; readonly digits: string } | null;
}

export type OwnComputerPairingFailure = "offline" | "no-answer" | "not-ready" | "busy" | "declined" | "expired" | "not-saved";

type OwnComputersSnapshotResult = { readonly ok: true; readonly snapshot: OwnComputersSnapshot } | { readonly ok: false; readonly error: string };
export type OwnComputersMutationResult = { readonly ok: true } | { readonly ok: false; readonly error: string };

/** Local-owner controls; every change needs a fresh keyboard or pointer gesture. */
export interface OwnComputersApi {
  snapshot(): Promise<OwnComputersSnapshotResult>;
  ask(nodeId: string): Promise<OwnComputersMutationResult>;
  cancel(): Promise<OwnComputersMutationResult>;
  allow(id: string): Promise<OwnComputersMutationResult>;
  decline(id: string): Promise<OwnComputersMutationResult>;
  cut(id: string): Promise<OwnComputersMutationResult>;
  onChanged(handler: () => void): () => void;
}
