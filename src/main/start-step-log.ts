import { join } from "node:path";
import { isPackagedElectronProcess } from "../boot/dev-flags.js";
import { appendLogRecordSync } from "../lib/log-file-sink.js";
import { createLogger } from "../lib/logger.js";
import { aveHome } from "../shared/ave-home.js";

const log = createLogger("ave");

type StartStep = "browser download policy" | "main window" | "splash page" | "native modules" | "instance lock" | "system language" | "first drive query" | "host boot";

/** Name a step before it runs. The file sink attaches later in boot and writes asynchronously, so a call that never returns would leave no record. */
export function logStartStep(step: StartStep): void {
  const msg = `start step: ${step}`;
  log.info(msg);
  if (process.env.AVE_LOG_FILE !== "1" && process.env.NODE_ENV !== "production" && !isPackagedElectronProcess()) return;
  try {
    appendLogRecordSync(join(aveHome(), "logs"), { level: 30, time: Date.now(), pid: process.pid, module: "ave", msg });
  } catch {
    // The first start has no log folder yet. Logging cannot block boot.
  }
}
