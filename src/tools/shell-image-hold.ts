import type { ChildProcess } from "node:child_process";
import { createLogger } from "../lib/logger.js";

const imageHoldLog = createLogger("shell-image-hold");

/** Keep verified images held until the shell or wrapper actually exits. A stop verdict can arrive earlier. */
export function spawnWithImageHold<Child extends ChildProcess>(release: (() => void) | undefined, start: () => Child): Child {
  if (release === undefined) return start();
  let child: Child | undefined;
  try {
    child = start();
    return child;
  } finally {
    void releaseAtExit(child, release).catch((err: unknown) => imageHoldLog.error({ err }, "shell image hold release failed"));
  }
}

async function releaseAtExit(child: ChildProcess | undefined, release: () => void): Promise<void> {
  try {
    if (child === undefined || child.exitCode != null || child.signalCode != null) return;
    await new Promise<void>((resolve) => {
      const finish = () => {
        child.off("exit", finish);
        child.off("close", finish);
        child.off("error", onError);
        resolve();
      };
      const onError = () => {
        // A started child can emit an error when a kill fails and still be running.
        if (child.pid === undefined) finish();
      };
      child.once("exit", finish);
      child.once("close", finish);
      child.on("error", onError);
    });
  } finally {
    release();
  }
}
