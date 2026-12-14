import { join } from "node:path";
import { aveHome } from "./ave-home.js";

export const SIDE_CHAT_SESSION_NAMESPACE = "side-chat";
export const SUBAGENT_SESSION_NAMESPACE = "subagent";

/** Primary session storage follows the configured application data root. */
export function sessionStorePath(applicationRoot: string = aveHome()): string {
  return join(applicationRoot, "sessions");
}
