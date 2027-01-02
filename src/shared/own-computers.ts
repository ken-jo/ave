/** How two computers reach each other. The same computer over both ways is two entries with two ids, and neither stands in for the other. */
export type OwnComputerWay = "tailscale" | "ngrok";

/** `usedBy` with `in-use`: what else of Ave holds the one tunnel. */
export interface NgrokOpenFailure {
  readonly code: "not-installed" | "not-signed-in" | "limit-reached" | "in-use" | "start-failed";
  readonly usedBy?: string;
}

/** The way over ngrok, as the person opened it on this computer. */
interface OwnComputersNgrok {
  /** `opening`: can take a minute. `closing`: nothing is answered any more. `close-failed`: nothing is answered, but ngrok still runs; closing again tries once more. */
  readonly state: "closed" | "opening" | "open" | "closing" | "close-failed";
  /** ngrok is on this computer. Whether it is signed in shows only when it starts. */
  readonly installed: boolean;
  /** Why the last opening failed; null after one that worked or that the person gave up. */
  readonly failure: NgrokOpenFailure | null;
  /** Null while it is not open, and when it stays open until it is stopped. */
  readonly until: number | null;
  /** To be entered on the other computer, once. */
  readonly key: { readonly line: string; readonly until: number; readonly isRenewal: boolean } | null;
  /** Connected computers, by name, that know only an earlier address of this one and need a new key. */
  readonly moved: readonly string[];
  /** What a key can release. */
  readonly folders: readonly WorkFolder[];
}

/** What the settings page shows about the person's own computers. No key, and no path of another computer. */
export interface OwnComputersSnapshot {
  /** Whether sharing over Tailscale is on. While it is off nothing agreed over Tailscale is listed, and all of it still stands. */
  readonly tailscale: boolean;
  /** Null where no tunnel can be started. */
  readonly ngrok: OwnComputersNgrok | null;
  /** Null while Tailscale on this computer gives no list. */
  readonly available: readonly { readonly nodeId: string; readonly name: string; readonly online: boolean; readonly paired: boolean }[] | null;
  /** Computers this one asked. Over ngrok `ended` means that it refuses, which is no proof: the entry stays and can connect again. Only over Tailscale can one be opened. `isOld`: it answered a while ago and is being asked now. `isGone`: nothing is open at the address it had. */
  readonly outgoing: readonly { readonly id: string; readonly way: OwnComputerWay; readonly name: string; readonly state: "connected" | "offline" | "ended"; readonly isOld: boolean; readonly isGone?: boolean; readonly origin: string | null }[];
  /** Computers allowed here, with the folders they may work in and what they have open, which only one over Tailscale can. `isNew`: it paired over ngrok and the person has not confirmed seeing it. */
  readonly incoming: readonly { readonly id: string; readonly way: OwnComputerWay; readonly name: string; readonly lastUsedAt: number; readonly folders: readonly string[]; readonly isNew: boolean; readonly use: RemoteUse | null }[];
  /** Computers permitted to hand work to this one, by pairing id. Over ngrok the pairing is the permission, so `cut` and `endWork` each end both. */
  readonly work: readonly { readonly computerId: string; readonly way: OwnComputerWay; readonly folders: readonly string[] }[];
  /** Jobs from other computers that wait or run here, and those that are over and changed files that can still be put back. */
  readonly jobs: readonly {
    readonly id: string; readonly title: string; readonly computerId: string; readonly computer: string; readonly folder: string;
    readonly state: "waiting" | "running" | "over";
    /** Files that can be put back. */
    readonly undoable: number;
  }[];
  /** Computers that take work from this one, with their folders as last heard. */
  readonly workers: readonly { readonly computerId: string; readonly way: OwnComputerWay; readonly name: string; readonly folders: readonly WorkFolder[]; readonly state: "connected" | "offline" | "ended"; readonly isGone?: boolean }[];
  /** What the person can choose from when permitting work. */
  readonly projects: readonly { readonly id: string; readonly name: string; readonly path: string }[];
  /** The pairing this computer asks for. */
  readonly asking: { readonly name: string; readonly digits: string | null; readonly failure: OwnComputerPairingFailure | null } | null;
  /** The pairing another computer asks for. */
  readonly request: { readonly id: string; readonly name: string; readonly digits: string } | null;
  /** An already paired computer wants to open this one: the person was not asked about that when they paired. */
  readonly environmentRequest: { readonly id: string; readonly name: string } | null;
}

/** What another of the person's computers has open in this one. */
export interface RemoteUse {
  /** Its window shows this computer now. */
  readonly connected: boolean;
  /** One is open in its window, or, once that window is closed, a turn still runs in one. */
  readonly conversations: boolean;
  readonly terminals: number;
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
  | { readonly ok: false; readonly error: "no-answer" | SentJobFailure };

export interface WorkFolder { readonly id: string; readonly name: string }

/** A job handed to another computer from a conversation here. */
export interface GivenJob {
  readonly id: string;
  readonly conversationId: string;
  readonly computerId: string;
  readonly computerName: string;
  readonly folder: WorkFolder;
  readonly text: string;
  readonly createdAt: number;
  /** Null until the other computer has confirmed it. */
  readonly job: SentJob | null;
  /** Whether the last question was answered. */
  readonly reached: boolean;
  /** Why nothing more will come. */
  readonly failure?: SentJobFailure;
}
type SentJobFailure = "not-paired" | "not-permitted" | "folder-gone" | "job-gone" | "refused" | "too-long";
export type GiveWorkResult = { readonly ok: true } | { readonly ok: false; readonly error: SentJobFailure | "own-computers-rejected" };

export type OwnComputerPairingFailure = "offline" | "no-answer" | "not-ready" | "busy" | "declined" | "expired" | "not-saved";

/** Why a paired computer could not be opened as a work environment. */
export type OwnComputerOpenFailure = "offline" | "no-answer" | "not-paired" | "not-available"
  /** The saved keys cannot be read now; the pairing stands. */
  | "keys-unreadable"
  /** The person has to allow it on the other computer first, where it asks now. */
  | "needs-consent";
export type OwnComputerOpened = { readonly ok: true } | { readonly ok: false; readonly error: OwnComputerOpenFailure };

type OwnComputersSnapshotResult = { readonly ok: true; readonly snapshot: OwnComputersSnapshot } | { readonly ok: false; readonly error: string };
/** `refused`: the key is used up, too old or wrong. */
export type NgrokConnectResult = { readonly ok: true } | { readonly ok: false; readonly error: "bad-key" | "refused" | "offline" | "not-saved" | "own-computers-rejected" };
export type OwnComputersMutationResult = { readonly ok: true } | { readonly ok: false; readonly error: string };

/** Local-owner controls; every change needs a fresh keyboard or pointer gesture. */
export interface OwnComputersApi {
  snapshot(): Promise<OwnComputersSnapshotResult>;
  ask(nodeId: string): Promise<OwnComputersMutationResult>;
  cancel(): Promise<OwnComputersMutationResult>;
  allow(id: string): Promise<OwnComputersMutationResult>;
  decline(id: string): Promise<OwnComputersMutationResult>;
  /** Either way, and either direction. */
  cut(id: string): Promise<OwnComputersMutationResult>;
  /** For hours, or until it is stopped; it ends with Ave in any case. Settles once it is open or failed; the snapshot then says why. */
  openNgrok(time: 1 | 8 | 24 | "until-stopped"): Promise<OwnComputersMutationResult>;
  /** Settles once it is over. Also gives up an opening. */
  closeNgrok(): Promise<OwnComputersMutationResult>;
  /** Replaces the key before it. */
  /** Null: for a computer that is connected already. It keeps its folders and gets the new address. */
  newNgrokKey(folderIds: readonly string[] | null): Promise<OwnComputersMutationResult>;
  dropNgrokKey(): Promise<OwnComputersMutationResult>;
  /** Pair with the computer whose line this is. */
  connectNgrok(line: string): Promise<NgrokConnectResult>;
  /** The person saw that this computer paired. */
  noticedNgrok(id: string): Promise<OwnComputersMutationResult>;
  /** For a computer this one asked. */
  open(id: string): Promise<OwnComputerOpened>;
  allowEnvironment(id: string): Promise<OwnComputersMutationResult>;
  declineEnvironment(id: string): Promise<OwnComputersMutationResult>;
  allowWork(computerId: string, folderIds: readonly string[]): Promise<OwnComputersMutationResult>;
  endWork(computerId: string): Promise<OwnComputersMutationResult>;
  /** Stop a job another computer handed over. */
  stopJob(id: string): Promise<OwnComputersMutationResult>;
  /** Put back the files such a job changed. "changed": they were changed again since. */
  undoJob(id: string): Promise<{ readonly ok: true } | { readonly ok: false; readonly error: "changed" | "own-computers-rejected" }>;
  giveWork(conversationId: string, computerId: string, folderId: string, text: string): Promise<GiveWorkResult>;
  givenJobs(conversationId: string): Promise<readonly GivenJob[]>;
  stopGivenJob(id: string): Promise<OwnComputersMutationResult>;
  closeGivenJob(id: string): Promise<OwnComputersMutationResult>;
  /** Give up handing work to that computer. */
  leaveWork(computerId: string): Promise<OwnComputersMutationResult>;
  /** Ask a computer that takes work now, and send what waits for it. Resolves once it answered or did not. */
  askNow(computerId: string): Promise<OwnComputersMutationResult>;
  onChanged(handler: () => void): () => void;
}
