import type { TurnContent } from "../../shared/turn-content.js";

/** The person's turn after Ave's file tools read something, with `change` on top. */
export const readFiles = (change: Partial<TurnContent> = {}): TurnContent =>
  Object.freeze({ speaks: "person", files: true, handedIn: false, external: false, commands: false, before: "nothing", ...change });
