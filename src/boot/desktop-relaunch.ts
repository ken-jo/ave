import type { App } from "electron";
import policy from "../shared/app-relaunch-policy.json" with { type: "json" };
import { HIDDEN_LAUNCH_ARG } from "../shared/startup-launch-args.js";

const scheduledRelaunches = new WeakSet<object>();

export function relaunchDesktopHost(
  app: Pick<App, "relaunch" | "quit"> & { once(event: "quit", listener: () => void): unknown },
  devLauncher = process.env.AVE_DEV_LAUNCHER === "1",
  exit: (code: number) => void = (code) => process.exit(code),
): void {
  if (scheduledRelaunches.has(app)) throw new Error("relaunch-in-progress");
  scheduledRelaunches.add(app);
  try {
    if (devLauncher) {
      // Return the launcher code only after normal quit cleanup completes.
      app.once("quit", () => exit(policy.devExitCode));
    } else {
      const args = process.argv.slice(1).filter((arg) => arg !== HIDDEN_LAUNCH_ARG);
      app.relaunch({ args });
    }
  } catch (error) {
    scheduledRelaunches.delete(app);
    throw error;
  }
  try {
    app.quit();
  } catch (error) {
    throw new Error("relaunch-in-progress", { cause: error });
  }
}
