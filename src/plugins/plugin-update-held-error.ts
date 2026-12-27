import { errorMessage } from "../shared/error-message.js";

/** What kept an update from moving the installed folder; the installed version stays in place. */
export class PluginUpdateHeldError extends Error {
  constructor(
    readonly reason: "call" | "worker" | "folder",
    options?: { cause: unknown },
    /** The update had already stopped a worker, so the extension was interrupted. */
    readonly stoppedWorker = false,
  ) {
    super(`extension update refused before anything moved: ${reason} still in use${options ? `: ${errorMessage(options.cause)}` : ""}`, options);
    this.name = "PluginUpdateHeldError";
  }
}
