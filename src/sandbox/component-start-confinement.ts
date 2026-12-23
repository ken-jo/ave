import { getConfiguredHostResources } from "../main/host-resources.js";
import { probeExtensionStart } from "../permissions/os-sandbox.js";
import type { ComponentStartConfinement } from "../shared/git-marketplace.js";
import { isMxcExtensionBackendSelected } from "./wrap-bundled-command.js";

/** What the start gate answers now for a program of an approved extension hook or stdio server. Read it when the review
 * is shown: a container check that was running can have finished since the package was loaded. */
export function componentStartConfinement(): ComponentStartConfinement {
  if (isMxcExtensionBackendSelected()) {
    if (process.platform !== "win32") return "contained";
    // The "Run once" card for a program outside the installation needs an installed app and no forced confinement.
    return getConfiguredHostResources()?.isPackaged === true && process.env.AVE_PLUGIN_WORKER_CONFINEMENT !== "1"
      ? "contained-or-ask" : "contained-or-refused";
  }
  const answer = probeExtensionStart();
  // With no container selected, a start that needs no consent is an ordinary host start.
  if (answer === "confined") return "off";
  return answer === "refused" ? "refused" : "ask";
}
