import type { TurnStart } from "../../shared/turn-start.js";

/** The record of a command-line run, where nobody is here to answer. */
export const COMMAND_LINE: TurnStart = Object.freeze({ startedBy: "command-line", answers: "window" });
/** The same, started with Allow on the command line. */
export const COMMAND_LINE_ALLOW: TurnStart = Object.freeze({ ...COMMAND_LINE, commandLineAllow: true });
/** The record of a message that a person here can answer for. */
export const MESSAGE: TurnStart = Object.freeze({ startedBy: "message", answers: "person" });
