/** Suites ask the native path helper through the app's own long-lived session, not one process per question.
 * Every question still reaches the helper; a session fault replays it as a one-shot process.
 * A suite about the one-shot path opts out with vi.unmock("…/shared/windows-boot-path-facts.js"). */
import { resolve } from "node:path";
import { getBuiltinModule } from "node:process";
import { afterAll, inject, vi } from "vitest";
import { TOOL_TIMEOUT_POLICY } from "../shared/tool-timeout-policy.js";

declare module "vitest" {
  export interface ProvidedContext {
    windowsPathFactsWorkerEntry: string | undefined;
  }
}

type PathFactsSession = typeof import("../shared/windows-boot-path-facts.js");

const { execFileSync } = getBuiltinModule("node:child_process");
const { chdir, cwd } = process;
const checkout = cwd();
const helper = resolve("resources", "windows-path-kind", process.arch, "ave-path-kind.exe");

/** A session's helper holds the folder it starts in, which a suite may have entered and will delete. */
function inCheckout<T>(ask: () => T): T {
  const folder = cwd();
  if (folder === checkout) return ask();
  chdir(checkout);
  try {
    return ask();
  } finally {
    chdir(folder);
  }
}

if (process.platform === "win32") {
  const entry = inject("windowsPathFactsWorkerEntry");
  let session: PathFactsSession | undefined;

  vi.doMock("../shared/windows-boot-path-facts.js", async importOriginal => {
    const actual = await importOriginal<PathFactsSession>();
    const childProcess = await import("node:child_process");
    session = actual;
    const pinned = () => actual.getWindowsPathFactsWorkerEntry() !== undefined;
    // Suites keep the app's own route when they replace execFileSync, fake the clock deadlines read, or pin the helper as a build does.
    // So does a suite with its own copy of the helper, which a running session would keep it from deleting, or with a stand-in
    // launcher: only that leaves out args[5], the helper's identity.
    const read: PathFactsSession["readWindowsBootPathFacts"] = (...args) => childProcess.execFileSync !== execFileSync
      || vi.isFakeTimers() || pinned() || args[0] !== helper || args[5] === undefined
      ? actual.readWindowsBootPathFacts(...args)
      : inCheckout(() => actual.withWindowsRuntimePathFacts(() => actual.readWindowsBootPathFacts(...args), entry));
    // Cases publish a home each. The helper keeps no answer, so one session serves them all.
    const retireHome = () => pinned() ? actual.retireWindowsHomePathFacts() : actual.retireWindowsDesktopPathFacts();
    return { ...actual, readWindowsBootPathFacts: read, retireWindowsHomePathFacts: retireHome };
  });

  afterAll(async () => {
    vi.useRealTimers();
    await session?._retireWindowsRuntimePathFactsForTest(AbortSignal.timeout(TOOL_TIMEOUT_POLICY.windowsAclRequestMs));
  });
}
