import { _electron as electron, type ElectronApplication, type Page,
} from "playwright";
import { once } from "node:events";
import { execFile } from "node:child_process";
import { createRequire } from "node:module";
import { expect } from "@playwright/test";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readdirSync, writeFileSync,
} from "node:fs";
import { tmpdir, userInfo } from "node:os";
import { dirname, isAbsolute, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import type { SurfaceGuideId } from "../../../src/shared/tour-contract.js";
import { LLM_VENDOR_DEFAULTS, type LLMVendor,
} from "../../../src/shared/llm-vendor-defaults.js";
import { DEFAULT_APPEARANCE } from "../../../src/shared/appearance-settings.js";
import { cleanupTmpDir } from "../../../src/__tests__/support/tmp-dir-teardown.js";
import { canonicalPath } from "../../../src/__tests__/support/test-tmp-root.js";
import { MAIN_CHAT_GROUP_ID } from "../../../src/contract/app-contract.js";
import { launchBaseEnv, windowsProfileEnv } from "./windows-e2e-profile.js";
import { ownSeededWindowsHome } from "./seeded-home-owner.js";
export { withNativeFocusDiagnostics } from "./native-focus.js";
import { resolveE2eExecutable } from "./background-electron.js";
import { reportElectronQuit } from "./electron-quit-report.js";
import { sendRendererEvent, withPageWindow } from "./renderer-events.js";
import { excludeExitingTestIds } from "./live-locator.js";
import { e2eSettingsFile } from "./settings-file.js";

const HERE = dirname(fileURLToPath(import.meta.url));

const electronProcesses = new WeakMap<ElectronApplication, ReturnType<ElectronApplication["process"]>>();
const closedElectronProcesses = new WeakSet<ReturnType<ElectronApplication["process"]>>();
const electronCloseReceipts = new WeakMap<ElectronApplication, { closed: Promise<void>; isClosed(): boolean }>();
export const REPO_ROOT = resolve(HERE, "../../..");
/** The chat a seeded launch resumes unless `sessionId` is given. */
export const SEEDED_SESSION_ID = "e2000000-bb11-4cc2-8dd3-eeeeeeeeeeee";
export const MAIN_ENTRY = resolve(REPO_ROOT, "dist/src/main/main.js");

type JsonObject = Record<string, unknown>;

export type LaunchEnv = Record<string, string | undefined>;

const SAFE_PROCESS_ENV_KEYS = [
  "PATH",
  "TMPDIR",
  "TEMP",
  "TMP",
  "LANG",
  "LC_ALL",
  "DISPLAY",
  "XAUTHORITY",
  "WAYLAND_DISPLAY",
  "DBUS_SESSION_BUS_ADDRESS",
  "XDG_RUNTIME_DIR",
  "CI",
  "GITHUB_ACTIONS",
  "RUNNER_TEMP",
  "RUNNER_TOOL_CACHE",
  "PLAYWRIGHT_BROWSERS_PATH",
] as const;

function safeProcessEnv(): LaunchEnv {
  const env: LaunchEnv = {};
  for (const key of SAFE_PROCESS_ENV_KEYS) {
    const value = process.env[key];
    if (value !== undefined) env[key] = value;
  }
  return env;
}

/** Chromium switches every e2e Electron launch gets. On macOS, safeStorage otherwise opens the login Keychain item "Ave Safe Storage", whose ACL
 * does not match a test Electron, and macOS prompts the machine's owner mid-run. The mock keychain keeps e2e off the owner's Keychain entirely. */
export const E2E_CHROMIUM_SWITCHES: readonly string[] = process.platform === "darwin" ? ["--use-mock-keychain"] : [];

/** The E2E runtime signal every e2e launch carries (`isE2eTestRuntime` in src/boot/dev-flags.ts). Among other things it keeps the app from claiming the OS
 * `ave://` handler (src/main/ave-protocol-registration.ts), so a spec never depends on the launch being unpackaged to leave the installed app's deep links alone. */
export const E2E_RUNTIME_ENV = Object.freeze({ AVE_E2E: "1", NODE_ENV: "test", AVE_HOME_ISOLATION_GUARD_ACTIVE: "1" });

/** Locator hygiene by default (docs/DESIGN.md, Motion): every window the application has, and every one it opens later, gets
 * {@link excludeExitingTestIds}, so a leaving node never matches `getByTestId`. Part of the launch contract: the application
 * must offer `windows()` and the `window` event, and a launch without them fails here rather than running unhygienic specs. */
export function installLiveTestIds(app: Pick<ElectronApplication, "on" | "windows">): void {
  app.on("window", excludeExitingTestIds);
  for (const window of app.windows()) excludeExitingTestIds(window);
}

const RESOLVER_RULES = "--host-resolver-rules=";

/** Launch arguments that keep Chromium on this machine: every other host fails to resolve, whatever proxy the machine uses. A
 * spec's own host mappings stay in front, because the first matching rule wins. */
export function externalNetworkBlockArgs(args: readonly string[]): string[] {
  const own = args.filter((arg) => arg.startsWith(RESOLVER_RULES)).map((arg) => arg.slice(RESOLVER_RULES.length));
  const rules = [...own, "MAP * ~NOTFOUND", "EXCLUDE localhost", "EXCLUDE *.localhost", "EXCLUDE 127.0.0.1", "EXCLUDE ::1"];
  return ["--proxy-server=direct://", `${RESOLVER_RULES}${rules.join(" , ")}`, ...args.filter((arg) => !arg.startsWith(RESOLVER_RULES))];
}

/** The only way an e2e spec launches Electron (test/scripts/e2e-electron-launch.test.ts keeps it that way): Playwright's launch with {@link
 * E2E_CHROMIUM_SWITCHES} in front and {@link E2E_RUNTIME_ENV} over the spec's env, through {@link launchBaseEnv}, with
 * {@link installLiveTestIds} on the application. The main process and the renderers reach this machine only, so no spec sends a real
 * provider a request with a seeded key; `externalNetwork` lifts that for a spec whose subject is a real service. Processes the app
 * starts (extensions, MCP servers, shells, subscription CLIs) are not covered: the app gives them an environment of its own. */
export async function launchElectron(
  options: Parameters<typeof electron.launch>[0],
  { externalNetwork = false }: { externalNetwork?: boolean } = {},
): ReturnType<typeof electron.launch> {
  const baseEnv = launchBaseEnv(options?.env ?? process.env);
  if (process.platform === "darwin") {
    const home = baseEnv.HOME;
    const realHome = userInfo().homedir;
    if (!options?.env || !home || !isAbsolute(home)) throw new Error("macOS E2E launches require an explicit, isolated HOME");
    const realCache = canonicalPath(resolve(realHome, "Library", "Caches")).toLowerCase();
    const candidate = canonicalPath(home).toLowerCase();
    const candidateCache = canonicalPath(resolve(home, "Library", "Caches")).toLowerCase();
    const inCache = (path: string) => path === realCache || path.startsWith(`${realCache}/`);
    if (candidate === canonicalPath(realHome).toLowerCase() || inCache(candidate) || inCache(candidateCache)) {
      throw new Error("macOS E2E launches cannot use the real account home or cache");
    }
  }
  const executablePath = resolveE2eExecutable(options);
  // A custom runtime path bypasses automatic loader injection; preserve startup coordination and background rendering switches.
  const runtimeArgs = executablePath && !options?.executablePath
    ? ["-r", resolve(dirname(createRequire(import.meta.url).resolve("playwright-core/package.json")), "lib/server/electron/loader.js")]
    : [];
  const specArgs = options?.args ?? [];
  const networkArgs = externalNetwork ? specArgs
    : ["-r", resolve(HERE, "external-network-block.cjs"), ...externalNetworkBlockArgs(specArgs)];
  const app = await electron.launch({
    ...options,
    executablePath,
    args: [...E2E_CHROMIUM_SWITCHES, ...runtimeArgs, ...networkArgs],
    env: { ...baseEnv, ...E2E_RUNTIME_ENV },
  });
  installLiveTestIds(app);
  // The automation object releases its native implementation on close; retain the process before a spec closes or restarts it.
  const child = app.process();
  electronProcesses.set(app, child);
  let closed = false;
  const receipt = new Promise<void>((resolve) => child.once("close", () => { closed = true; closedElectronProcesses.add(child); resolve(); }));
  electronCloseReceipts.set(app, { closed: receipt, isClosed: () => closed });
  return app;
}

/** The close listener armed when the launcher first held the process. */
export function electronCloseReceipt(app: ElectronApplication): { closed: Promise<void>; isClosed(): boolean } {
  const receipt = electronCloseReceipts.get(app);
  if (!receipt) throw new Error("The native process was not registered at launch");
  return receipt;
}

/**
 * Takes over a seeded launch: each directory as it is created, the point after which a child may exist, and the
 * launched app with its close receipt. With an owner the launcher never quits or removes anything on failure.
 */
export interface SeededLaunchOwner {
  seeded(path: string, remove: () => Promise<void>): void;
  starting(): void;
  own(app: ElectronApplication, receipt: { closed: Promise<void>; isClosed(): boolean }): void;
}

/** The allow-listed parent env plus `overrides`; an `undefined` override removes the key. A Windows USERPROFILE override also gets its own
 * APPDATA. */
export function buildIsolatedElectronEnv(overrides: LaunchEnv): Record<string, string> {
  const env: Record<string, string> = {};
  for (const [key, value] of Object.entries({ ...safeProcessEnv(), ...windowsProfileEnv(overrides.USERPROFILE), ...overrides })) {
    if (value !== undefined) env[key] = value;
  }
  return env;
}

export function buildE2eBaseSettings(onboardingCompleted = true, locale: "ko" | "en" = "ko",
): JsonObject {
  return {
    marketplace: {
      updateCheckEnabled: false,
      updateCheckIntervalMs: 0,
    },
    updates: {
      autoCheckEnabled: false,
    },
    features: {
      onboardingCompleted,
    },
    // Pin the UI locale while retaining the shared appearance defaults.
    appearance: {
      ...DEFAULT_APPEARANCE,
      language: locale,
    },
  };
}

/** The one-time notice about idle memory work would otherwise be the first inbox entry of every fixture. */
function withIdleMemoryNoticeSeen(settings: JsonObject): JsonObject {
  return { ...settings, system: { idleMemoryNoticeSeen: true, ...(settings.system as JsonObject | undefined) } };
}

/** Secrets to seed into `ave-secrets.json` so the host reports a usable LLM key at boot (`ave:settings:has-api-key` → `getSecret("llm.apiKey.<provider>")`), which enables the chat composer. Before #1201 a fixture-key path resolved this implicitly; that path is gone, so e2e seeds an explicit key for every vendor (covers
 * whichever `llm.provider` a spec ends up with; default azure-foundry). Electron is launched unpackaged for these fixtures, so boot explicitly selects the development secret policy. The canonical document therefore uses the development-only plaintext encoding without weakening packaged behavior when OS encryption is unavailable. */
export function buildE2eSecrets(liveOpenRouterKey?: string): {
  version: 1;
  entries: Record<string, { encoding: "plain-development"; value: string }>;
} {
  const entries: Record<string, { encoding: "plain-development"; value: string }> = {};
  for (const vendor of Object.keys(LLM_VENDOR_DEFAULTS)) {
    entries[`llm.apiKey.${vendor}`] = {
      encoding: "plain-development",
      value: `sk-e2e-${vendor}`,
    };
  }
  // Live-model opt-in only. Every other vendor keeps its fake key, so a spec that wanders off openrouter still fails offline instead of spending money.
  if (liveOpenRouterKey) {
    entries["llm.apiKey.openrouter"] = {
      encoding: "plain-development",
      value: liveOpenRouterKey,
    };
  }
  return { version: 1, entries };
}

export type SeededElectronContext = {
  app: ElectronApplication;
  page: Page;
  userDataDir: string;
  tempHome: string;
  aveHome: string;
};

export function builtMainExists(): boolean {
  return existsSync(MAIN_ENTRY);
}

export function buildLlmSettings(
  vendor: LLMVendor = "openai",
  model?: string,
): JsonObject {
  const vendors = Object.fromEntries(
    Object.entries(LLM_VENDOR_DEFAULTS).map(([id, defaults]) => [
      id,
      {
        model: defaults.model,
        enableThinking: defaults.enableThinking,
        thinkingBudgetTokens: defaults.thinkingBudgetTokens,
      },
    ]),
  ) as unknown as Record<LLMVendor, JsonObject>;
  vendors[vendor] = {
    ...vendors[vendor],
    model: model ?? LLM_VENDOR_DEFAULTS[vendor].model,
  };

  return {
    ...buildE2eBaseSettings(true),
    llm: {
      provider: vendor,
      vendors,
      streamSmoothing: "none",
      fallbackChain: [],
    },
  };
}

function isJsonObject(value: unknown): value is JsonObject {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function toPersistedHistoryRow(row: JsonObject): JsonObject {
  const {
    createdAt,
    displayText,
    importedTrigger,
    toolDisplay,
    turnSummary,
    checkpointMeta,
    systemNotice,
    meta,
    ...message
  } = row;
  const nextMeta: JsonObject = isJsonObject(meta) ? { ...meta } : {};
  for (const [key, value] of Object.entries({
    createdAt,
    displayText,
    importedTrigger,
    toolDisplay,
    turnSummary,
    checkpointMeta,
    systemNotice,
  })) {
    if (value !== undefined) nextMeta[key] = value;
  }
  return Object.keys(nextMeta).length > 0
    ? { ...message, meta: nextMeta }
    : message;
}

/** Record first-use surface guides as already closed, for a spec whose subject is the surface under them: a guide opens by itself the first
 * time a surface shows and covers its controls. */
export function settleSurfaceGuides(aveHome: string, ...lessons: readonly SurfaceGuideId[]): void {
  const dir = resolve(aveHome, "onboarding");
  mkdirSync(dir, { recursive: true });
  const dismissedAt = new Date().toISOString();
  const scenarios = Object.fromEntries(lessons.map((lesson) => [lesson, { dismissedAt }]));
  writeFileSync(resolve(dir, "tour-state.v2.json"), JSON.stringify({ schemaVersion: 2, scenarios }), { flag: "wx" });
}

export async function launchSeededElectron(opts: {
  historyRows: JsonObject[];
  sessionId?: string;
  sessionTitle?: string;
  toolHelp?: "compact-file-batches";
  settings?: JsonObject;
  seedApiKey?: boolean;
  userDataPrefix?: string;
  homePrefix?: string;
  launchEnv?: LaunchEnv;
  launchArgs?: readonly string[];
  /** A disposable build root's entry; the checkout's build by default. */
  mainEntry?: string;
  prepareHome?: (aveHome: string, userDataDir: string) => void | Promise<void>;
  /** Takes over directory cleanup and the launched app; see {@link SeededLaunchOwner}. */
  owner?: SeededLaunchOwner;
  onLaunched?: (app: ElectronApplication) => void;
}): Promise<SeededElectronContext> {
  const sessionId = opts.sessionId ?? SEEDED_SESSION_ID;
  const { owner } = opts;
  const userDataDir = mkdtempSync(
    resolve(tmpdir(), opts.userDataPrefix ?? "ave-seeded-e2e-user-data-"),
  );
  owner?.seeded(userDataDir, () => cleanupTmpDir(userDataDir));
  let tempHome: string;
  try {
    tempHome = mkdtempSync(resolve(tmpdir(), opts.homePrefix ?? "ave-seeded-e2e-home-"));
  } catch (error) {
    if (!owner) await cleanupTmpDir(userDataDir);
    throw error;
  }
  const home = tempHome;
  owner?.seeded(home, async () => { makeTreeWritableSync(home); await cleanupTmpDir(home); });
  const aveHome = resolve(tempHome, ".ave");

  let app: ElectronApplication | undefined;
  try {
    writeFileSync(
      e2eSettingsFile(aveHome),
      `${JSON.stringify(withIdleMemoryNoticeSeen(opts.settings ?? buildLlmSettings()), null, 2)}\n`,
      "utf-8",
    );
    if (opts.seedApiKey) {
      writeFileSync(resolve(userDataDir, "ave-secrets.json"), `${JSON.stringify(buildE2eSecrets())}\n`, { encoding: "utf-8", mode: 0o600 });
    }

    const sessionsDir = resolve(aveHome, "sessions");
    mkdirSync(sessionsDir, { recursive: true });
    writeFileSync(
      resolve(sessionsDir, `${sessionId}.jsonl`),
      `${opts.historyRows.map((row) => JSON.stringify(toPersistedHistoryRow(row))).join("\n")}\n`,
      "utf-8",
    );
    writeFileSync(
      resolve(sessionsDir, `${sessionId}.meta.json`),
      `${JSON.stringify({ title: opts.sessionTitle ?? "Seeded e2e session", ...(opts.toolHelp ? { sessionKind: "main", toolHelp: opts.toolHelp } : {}) }, null, 2)}\n`,
      "utf-8",
    );
    writeFileSync(
      resolve(sessionsDir, ".active-session.json"),
      `${JSON.stringify(
        {
          mainActiveMode: "resume",
          mainActiveSessionId: sessionId,
          updatedAt: new Date().toISOString(),
        },
        null,
        2,
      )}\n`,
      "utf-8",
    );

    await opts.prepareHome?.(aveHome, userDataDir);
    await ownSeededWindowsHome(tempHome);
    owner?.starting();
    app = await launchElectron({
      args: [opts.mainEntry ?? MAIN_ENTRY, `--user-data-dir=${userDataDir}`, "--no-sandbox", ...(opts.launchArgs ?? [])],
      env: buildIsolatedElectronEnv({
        HOME: tempHome,
        USERPROFILE: tempHome,
        AVE_HOME: aveHome,
        AVE_DEV: "1",
        AVE_E2E: "1",
        AVE_MAIN_ENTRY: opts.mainEntry ?? MAIN_ENTRY,
        NODE_ENV: "test",
        ELECTRON_DISABLE_SECURITY_WARNINGS: "1",
        ...(opts.launchEnv ?? {}),
      }),
      timeout: 30_000,
    });
    owner?.own(app, electronCloseReceipt(app));
    opts.onLaunched?.(app);

    app
      .process()
      .stdout?.on("data", (d: Buffer) =>
        process.stdout.write(`[electron:stdout] ${d}`),
      );
    app
      .process()
      .stderr?.on("data", (d: Buffer) =>
        process.stdout.write(`[electron:stderr] ${d}`),
      );

    const page = await app.firstWindow();
    await page.locator('[data-testid="main-toolbar"]').first().waitFor({
      state: "visible",
      timeout: 60_000,
    });

    return { app, page, userDataDir, tempHome, aveHome };
  } catch (error) {
    // The owner holds every seeded path and the app, and alone decides what closure proves.
    if (owner) throw error;
    if (app) await quitElectron(app);
    try {
      await removeSeededElectronDirectories(userDataDir, tempHome);
    } catch (cleanupError) {
      throw new AggregateError([error, cleanupError], "Seeded Electron startup and cleanup failed");
    }
    throw error;
  }
}

/** Request graceful shutdown once and require process and inherited-pipe closure. */
export async function quitElectron(app: ElectronApplication): Promise<void> {
  const child = electronProcesses.get(app);
  if (!child) throw new Error("The native process was not registered at launch");
  const closed = closedElectronProcesses.has(child) ? Promise.resolve() : once(child, "close").then(() => {});
  const isRunning = child.exitCode === null && child.signalCode === null;
  if (!closedElectronProcesses.has(child)) reportElectronQuit(child);
  // Explicitly terminated fixtures still drain inherited pipes without reopening disposed automation.
  if (!isRunning) {
    await closed;
    return;
  }
  const exited = once(child, "exit").then(() => {});
  const stopped = Promise.all([exited, closed]);
  // close() owns the quit request and debugger disconnection. Calling it after will-quit can strand its second
  // quit request behind native shutdown's wait for that same debugger to disconnect.
  const closing = app.close().catch((error: unknown) => {
    if (child.exitCode === null && child.signalCode === null) console.warn("Native close response failed before process exit", error);
    return exited;
  });
  // Native closure can overtake an in-flight close response, but never substitutes for pipe closure.
  await Promise.race([closing, stopped]);
  await stopped;
  if (child.exitCode !== 0 || child.signalCode !== null) {
    throw new Error(`Native application quit failed: exit=${child.exitCode}, signal=${child.signalCode}`);
  }
}

export async function teardownSeededElectron(
  ctx: SeededElectronContext,
  options: { terminate?: boolean } = {},
): Promise<void> {
  // Terminate only the owned fixture when the spec does not exercise runtime shutdown.
  const child = electronProcesses.get(ctx.app);
  if (!child) throw new Error("The native process was not registered at launch");
  if (options.terminate && !closedElectronProcesses.has(child)) {
    const isRunning = child.exitCode === null && child.signalCode === null;
    const exited = isRunning ? once(child, "exit") : Promise.resolve();
    if (!child.pid) throw new Error("The native process has no identity");
    // Native launches own a process group. End its descendants too so inherited pipes can close.
    if (process.platform === "win32") {
      if (isRunning) {
        try {
          await new Promise<void>((resolve, reject) => {
            execFile("taskkill", ["/pid", String(child.pid), "/T", "/F"], { windowsHide: true }, (error) => error ? reject(error) : resolve());
          });
        } catch (error) {
          await new Promise<void>((resolve) => setImmediate(resolve));
          if (child.exitCode === null && child.signalCode === null) throw error;
        }
      }
    } else {
      try { process.kill(-child.pid, "SIGKILL"); }
      catch (error) { if ((error as NodeJS.ErrnoException).code !== "ESRCH") throw error; }
    }
    await exited;
  }
  await quitElectron(ctx.app);
  await removeSeededElectronDirectories(ctx.userDataDir, ctx.tempHome);
}

async function removeSeededElectronDirectories(userDataDir: string, tempHome: string): Promise<void> {
  const results = await Promise.allSettled([
    cleanupTmpDir(userDataDir),
    Promise.resolve().then(() => {
      makeTreeWritableSync(tempHome);
      return cleanupTmpDir(tempHome);
    }),
  ]);
  const errors = results.flatMap(result => result.status === "rejected" ? [result.reason] : []);
  if (errors.length === 1) throw errors[0];
  if (errors.length > 1) throw new AggregateError(errors, "Seeded Electron directory cleanup failed");
}

export function makeTreeWritableSync(root: string): void {
  try {
    chmodSync(root, 0o700);
  } catch {
    return;
  }
  for (const entry of readdirSync(root, { withFileTypes: true })) {
    if (entry.isDirectory()) makeTreeWritableSync(resolve(root, entry.name));
  }
}

export async function sendRendererStreamEvent(
  app: ElectronApplication,
  page: Page,
  event: JsonObject,
): Promise<void> {
  // Every chat stream frame names its group; the preload drops unlabelled frames (public-surface.ts subscribeForChatGroup).
  const labelled = { chatGroupId: MAIN_CHAT_GROUP_ID, ...event };
  await sendRendererEvent(app, page, "ave:chat:stream", labelled);
}

/** Resize the app's first page-owned native window to `w` x `h` content pixels, including inactive background windows.
 * Reject below-minimum sizes before resizing, then wait up to five seconds for native content and renderer dimensions to agree within one pixel. */
export async function setWindowSize(
  app: ElectronApplication,
  w: number,
  h: number,
  page?: Page,
): Promise<void> {
  if (!Number.isInteger(w) || !Number.isInteger(h) || w <= 0 || h <= 0) {
    throw new Error(`Invalid window content size: ${w}x${h}`);
  }
  const mainPage = page ?? await app.firstWindow();
  const bounds = await withPageWindow(app, mainPage, (target) => target.getBounds());
  const workArea = await app.evaluate(({ screen }, bounds) => screen.getDisplayMatching(bounds).workArea, bounds);
  const { workAreaContentLimit } = await withPageWindow(app, mainPage, (target, size) => {
    const bounds = target.getBounds();
    const content = target.getContentBounds();
    const outerWidth = size.w + bounds.width - content.width;
    const outerHeight = size.h + bounds.height - content.height;
    const [minWidth, minHeight] = target.getMinimumSize();
    if (outerWidth < minWidth || outerHeight < minHeight) {
      throw new Error(`Requested content ${size.w}x${size.h} is below window minimum ${minWidth}x${minHeight} (outer size ${outerWidth}x${outerHeight}); no test minimum-size override is available`);
    }
    target.setPosition(size.workArea.x, size.workArea.y);
    target.setContentSize(size.w, size.h);
    const workAreaContentLimit = [size.workArea.width - (bounds.width - content.width), size.workArea.height - (bounds.height - content.height)];
    return { workAreaContentLimit };
  }, { w, h, workArea });
  let actual: { content: number[]; ui: { x: number; y: number; width: number; height: number }; renderer: { width: number; height: number } } | undefined;
  // The UI view fills the content area; renderer CSS pixels and native content pixels agree only at zoom factor 1.
  try {
    await expect.poll(async () => {
      actual = undefined;
      const measured = await withPageWindow(app, mainPage, async (target) => {
        const chrome = target.webContents;
        if (chrome.isDestroyed()) throw new Error("Main window UI changed during resize");
        const content = target.getContentSize();
        const ui = target.contentView.children.find(child => "webContents" in child && child.webContents === chrome)?.getBounds()
          ?? { x: 0, y: 0, width: content[0], height: content[1] };
        let timer: ReturnType<typeof setTimeout> | undefined;
        const renderer = await Promise.race([
          chrome.executeJavaScript("({ width: innerWidth, height: innerHeight })") as Promise<{ width: number; height: number }>,
          new Promise<never>((_resolve, reject) => {
            timer = setTimeout(() => reject(new Error("Renderer size probe timed out")), 1_000);
          }),
        ]).finally(() => clearTimeout(timer));
        return { content, ui, renderer };
      });
      actual = measured;
      return Math.abs(measured.renderer.width - w) <= 1
        && Math.abs(measured.renderer.height - h) <= 1
        && Math.abs(measured.content[0] - w) <= 1
        && Math.abs(measured.content[1] - h) <= 1;
    }, { timeout: 5_000, message: `Wait for window content ${w}x${h}` }).toBe(true);
  } catch (cause) {
    const nativeMismatch = actual && (Math.abs(actual.content[0] - w) > 1 || Math.abs(actual.content[1] - h) > 1);
    const rendererMismatch = actual && (Math.abs(actual.renderer.width - w) > 1 || Math.abs(actual.renderer.height - h) > 1);
    const limitedRequest = [Math.min(w, workAreaContentLimit[0]), Math.min(h, workAreaContentLimit[1])];
    const clampedByWorkArea = actual && nativeMismatch && (w > workAreaContentLimit[0] || h > workAreaContentLimit[1])
      && Math.abs(actual.content[0] - limitedRequest[0]) <= 1
      && Math.abs(actual.content[1] - limitedRequest[1]) <= 1;
    const facts = [nativeMismatch && "native mismatch", rendererMismatch && "renderer mismatch", clampedByWorkArea && "clamped by work area"]
      .filter(Boolean).join("; ") || "resize probe failed (no current sample)";
    throw new Error(`Window resize failed: ${facts}; requested ${w}x${h}; actual content ${actual?.content.join("x") ?? "unavailable"}; native UI ${JSON.stringify(actual?.ui) ?? "unavailable"}; renderer ${JSON.stringify(actual?.renderer) ?? "unavailable"}; display work area ${workArea.width}x${workArea.height} at ${workArea.x},${workArea.y}`, { cause });
  }
}

/** Switch the app's appearance to one scheme in one mode, and wait until the root carries it. */
export async function applyScheme(page: Page, mode: "light" | "dark", scheme: string): Promise<void> {
  await page.evaluate(({ mode, scheme }) => (window as unknown as { aveApi: { updateSettings(patch: unknown): Promise<unknown> } })
    .aveApi.updateSettings({ appearance: { mode, [mode === "dark" ? "darkScheme" : "lightScheme"]: scheme } }), { mode, scheme });
  await expect.poll(() => page.evaluate(() => document.documentElement.getAttribute("data-scheme"))).toBe(scheme);
}
