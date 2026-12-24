import type { WebContents } from "electron";
import { createLogger } from "../lib/logger.js";
import { TEST_IDS } from "../shared/test-ids.js";

const log = createLogger("ave");

/** Resolves once the app shell is in the page. The boot splash and the boot-failure panel also fill #root, so any content is not enough. */
export const APP_SHELL_DRAWN_SCRIPT = `new Promise((resolve) => {
  const drawn = () => document.querySelector('#root [data-testid="${TEST_IDS.appShell}"]') !== null;
  if (drawn()) return resolve();
  const observer = new MutationObserver(() => {
    if (!drawn()) return;
    observer.disconnect();
    resolve();
  });
  observer.observe(document.getElementById("root"), { childList: true, subtree: true });
})`;

/** The packaged smokes fail without this record: a loaded document says nothing about what React drew in it. */
export async function logInterfaceDrawn(contents: WebContents, reason: string): Promise<void> {
  try {
    await contents.executeJavaScript(APP_SHELL_DRAWN_SCRIPT);
  } catch {
    // The window closed or navigated away first.
    return;
  }
  log.info({ reason }, "main interface drawn");
}
