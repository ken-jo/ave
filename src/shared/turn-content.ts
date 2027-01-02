import { isOwnComputerJob, isOwnersConnection, type RemoteControllerAuthority } from "./chat-origin.js";
import { isStagedTurnSource } from "./staged-origins.js";
import type { TurnStart } from "./turn-start.js";

/**
 * Whose words are in a turn and what came in, as it stands before one call. `turnContent` (engine/turn/trust-origin.ts) makes it anew for each step.
 * Memory capture does not read it: it counts more as foreign on purpose.
 */
export interface TurnContent {
  /** "person": the person, or a helper of their conversation. "schedule": a schedule's task without the person. "run": any other run of the host.
   * "remote": somebody over a connection that is not the owner's. "others": also another agent, an app or a suggestion. */
  readonly speaks: "person" | "schedule" | "run" | "remote" | "others";
  /** The other-principal floor stands for content: Ave's file tools read something, or the turn began with an attachment or pasted text. */
  readonly files: boolean;
  /** What the turn began with. "person": an attachment or pasted text in the person's message. "guidance": a text that the host added, such as a report. */
  readonly handedIn: false | "person" | "guidance";
  /** A page or an extension answered. */
  readonly external: boolean;
  /** Saved memory came in, or the output of a command that contacted a host or ran without isolation. */
  readonly commands: boolean;
  /** The same two kinds, taken in by the turn that this one resumes or helps. */
  readonly before: "nothing" | "commands" | "external";
}

/** Where a text comes from that something adds to the turn by itself. "installed": what an extension, a server or a skill says of itself, and saved memory. */
export type AddedTextOrigin = "host" | "person" | "installed" | "outside";

/** A text that does not say where it comes from counts as outside content. */
export const isOutsideText = (added: { readonly origin?: AddedTextOrigin }): boolean => added.origin === undefined || added.origin === "outside";

/** The record as it holds for one call, which carries its own origin. A call outside a turn, such as a denied one that is run again, has only that origin. */
export const contentOfCall = (content: TurnContent | undefined, call: {
  trustOrigin: string; approvalReasonPrefix: string | undefined; stagedOrigin: string | null | undefined; remoteControllerAuthority?: RemoteControllerAuthority | undefined;
}): TurnContent => Object.freeze({
  ...(content ?? { handedIn: false, external: false, commands: false, before: "external" }),
  files: call.trustOrigin === "file-content",
  speaks: call.approvalReasonPrefix !== undefined || isStagedTurnSource(call.stagedOrigin ?? null) ? "others"
    : call.remoteControllerAuthority !== undefined && !isOwnersConnection(call.remoteControllerAuthority) && !isOwnComputerJob(call.remoteControllerAuthority) ? "remote"
      : call.trustOrigin === "agent-message" ? "others" : content?.speaks ?? "run",
});

/** What a helper takes over of what its caller took in, as "before" of its own turn. */
export const takenInBefore = (caller: TurnContent): TurnContent["before"] =>
  caller.external || caller.handedIn || caller.speaks === "others" || caller.before === "external" ? "external" : caller.commands || caller.before === "commands" ? "commands" : "nothing";

/** Rule "Project work": the person's own turn read files, whatever else came in, also by their own message. */
export const readInPersonsTurn = (content: TurnContent | undefined): boolean =>
  content?.files === true && content.handedIn !== "guidance" && isPersonsOwn({ ...content, handedIn: false });

const isPersonsOwn = (content: TurnContent): boolean => content.speaks === "person" && !content.handedIn && content.before === "nothing";

/** Nothing but files can have come into the person's turn, whether or not it has read one yet. */
export const holdsOnlyFiles = (content: TurnContent): boolean => isPersonsOwn(content) && !content.external && !content.commands;

/** Rule "Work after reading": the files that the person's turn read are all that stands against a call. */
export const onlyFileReads = (content: TurnContent | undefined): boolean => content?.files === true && holdsOnlyFiles(content);

/** Rule "Reading in Allow mode": only its own file reads make the turn another principal's, whoever started it. */
export const floorFromFileReads = (content: TurnContent | undefined): boolean =>
  content?.files === true && content.speaks !== "others" && !content.handedIn && !content.external && content.before !== "external";

/** What tools returned is all that stands against a call. The task of a schedule is the person's, so there it always is. */
export const onlyReadContent = (content: TurnContent | undefined): boolean =>
  content?.speaks === "schedule" || content?.files === true && (content.speaks === "person" || content.speaks === "run");

/** What a turn read does not close an address of this computer that the person typed; the words of another agent or an app do. So does the task of
 * a schedule that no window shows. */
export const typedAddressesHoldIn = ({ content, trustOrigin }: { readonly content?: TurnContent; readonly trustOrigin: string }): boolean =>
  content?.speaks !== "others" && content?.speaks !== "schedule" && trustOrigin !== "agent-message";

/** What the turn read takes no isolated command from it: the person's own turn, the command line's Allow, or file reads alone in Allow mode. */
export const keepsIsolatedCommands = (content: TurnContent | undefined, start: TurnStart | undefined, allow: boolean): boolean =>
  readInPersonsTurn(content) || start?.commandLineAllow === true || allow && floorFromFileReads(content);
