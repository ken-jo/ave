import { createContext } from "react";
import type { AutoTipControls } from "./auto-tip.js";

/** Controls for automatic inline Help in this window. Manual Help needs no controller. */
export const ApprovalHelpContext = createContext<AutoTipControls | null>(null);
