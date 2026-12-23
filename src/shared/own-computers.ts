/** What the settings page shows about the person's own computers. No key, and no path of another computer. */
export interface OwnComputersSnapshot {
  /** Null while Tailscale on this computer gives no list. */
  readonly available: readonly { readonly nodeId: string; readonly name: string; readonly online: boolean; readonly paired: boolean }[] | null;
  /** Computers this one asked. */
  readonly outgoing: readonly { readonly id: string; readonly name: string; readonly state: "connected" | "offline" | "ended"; readonly origin: string | null }[];
  /** Computers allowed here. */
  readonly incoming: readonly { readonly id: string; readonly name: string; readonly lastUsedAt: number }[];
  /** Computers permitted to hand work to this one, by pairing id. */
  readonly work: readonly { readonly computerId: string; readonly folders: readonly string[] }[];
  /** What the person can choose from when permitting work. */
  readonly projects: readonly { readonly id: string; readonly name: string; readonly path: string }[];
  /** `open` shows a paired computer as a work environment. */
  readonly canOpen: boolean;
  /** The pairing this computer asks for. */
  readonly asking: { readonly name: string; readonly digits: string | null; readonly failure: OwnComputerPairingFailure | null } | null;
  /** The pairing another computer asks for. */
  readonly request: { readonly id: string; readonly name: string; readonly digits: string; readonly environment: boolean } | null;
  /** An already paired computer wants to open this one; `environment` above and this need a card that says what it allows. */
  readonly environmentRequest: { readonly id: string; readonly name: string } | null;
}

/** A job at another of the person's computers. Everything in it is text from there. */
export interface SentJob {
  readonly id: string;
  readonly phase: "waiting" | "running" | "done" | "failed" | "stopped";
  /** The last step, or why it ended. */
  readonly note: string | null;
  /** Tools the other computer refused. */
  readonly refused: readonly string[];
  readonly result: string | null;
}
export type SentJobAnswer = { readonly ok: true; readonly job: SentJob }
  | { readonly ok: false; readonly error: "no-answer" | "not-paired" | "not-permitted" | "folder-gone" | "job-gone" | "refused" | "too-long" };

export type OwnComputerPairingFailure = "offline" | "no-answer" | "not-ready" | "busy" | "declined" | "expired" | "not-saved";

/** Why a paired computer could not be opened as a work environment. */
export type OwnComputerOpenFailure = "offline" | "no-answer" | "not-paired" | "not-available"
  /** The person has to allow it on the other computer first, where it asks now. */
  | "needs-consent";
export type OwnComputerOpened = { readonly ok: true } | { readonly ok: false; readonly error: OwnComputerOpenFailure };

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
  /** For a computer this one asked. */
  open(id: string): Promise<OwnComputerOpened>;
  allowEnvironment(id: string): Promise<OwnComputersMutationResult>;
  declineEnvironment(id: string): Promise<OwnComputersMutationResult>;
  allowWork(computerId: string, folderIds: readonly string[]): Promise<OwnComputersMutationResult>;
  endWork(computerId: string): Promise<OwnComputersMutationResult>;
  sendJob(computerId: string, folderId: string, messageId: string, text: string): Promise<SentJobAnswer>;
  readSentJob(computerId: string, folderId: string, jobId: string): Promise<SentJobAnswer>;
  stopSentJob(computerId: string, folderId: string, jobId: string): Promise<SentJobAnswer>;
  onChanged(handler: () => void): () => void;
}
