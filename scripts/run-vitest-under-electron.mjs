import { spawn } from "node:child_process";
import { mkdtempSync, realpathSync, rmSync } from "node:fs";
import { createRequire } from "node:module";
import { tmpdir, userInfo } from "node:os";
import { dirname, join, resolve } from "node:path";
import process from "node:process";
import { fileURLToPath, pathToFileURL } from "node:url";
import { EMPTY_TEST_ONLY_NOTICE, readTestOnlyFiles, testOnlyVitestArgs } from "./lib/ci-test-only-selection.mjs";
import { guardedNodeOptions } from "./lib/document-consumer-node-options.mjs";
import { ensureGeneratedAssets } from "./lib/generated-assets.mjs";

export { ensureGeneratedAssets, missingGeneratedAssets } from "./lib/generated-assets.mjs";

const require = createRequire(import.meta.url);
// Unit tests reach nothing outside: a proxy of the calling shell would carry a request out through this computer.
const PROXY_VARIABLES = new Set(["HTTP_PROXY", "HTTPS_PROXY", "ALL_PROXY", "NODE_USE_ENV_PROXY"]);
const FORWARDED_SIGNALS = Object.freeze(["SIGINT", "SIGTERM"]);
const DEFAULT_NORMALIZER_PATH = fileURLToPath(
  new URL("./normalize-electron-node-runtime.mjs", import.meta.url),
);

function errorText(error) {
  return error instanceof Error ? error.message : String(error);
}

export function electronNodeNormalizerArgument(normalizerPath = DEFAULT_NORMALIZER_PATH) {
  return `--import=${pathToFileURL(normalizerPath).href}`;
}

export function resolveElectronVitestRuntime({
  loadElectron = () => require("electron"),
  resolveVitest = () => join(dirname(require.resolve("vitest/package.json")), "vitest.mjs"),
  normalizerPath = DEFAULT_NORMALIZER_PATH,
} = {}) {
  let electronPath;
  let vitestPath;
  try {
    electronPath = loadElectron();
    vitestPath = resolveVitest();
  } catch (error) {
    throw new Error(`[electron-vitest-runtime-unavailable] ${errorText(error)}`, {
      cause: error,
    });
  }
  if (typeof electronPath !== "string" || electronPath.length === 0) {
    throw new Error("[electron-vitest-runtime-invalid] electron executable was not resolved");
  }
  if (typeof vitestPath !== "string" || vitestPath.length === 0) {
    throw new Error("[electron-vitest-runtime-invalid] Vitest entry was not resolved");
  }
  return { electronPath, vitestPath, normalizerPath };
}

export function createElectronVitestInvocation(
  args,
  {
    electronPath,
    vitestPath,
    normalizerPath = DEFAULT_NORMALIZER_PATH,
    cwd = process.cwd(),
    env = process.env,
    nodeExecPath = process.execPath,
    platform = process.platform,
  },
) {
  if (!Array.isArray(args) || args.some((arg) => typeof arg !== "string")) {
    throw new Error("[electron-vitest-args-invalid] Vitest arguments must be strings");
  }
  if (
    typeof electronPath !== "string" ||
    electronPath.length === 0 ||
    typeof vitestPath !== "string" ||
    vitestPath.length === 0 ||
    typeof normalizerPath !== "string" ||
    normalizerPath.length === 0
  ) {
    throw new Error("[electron-vitest-runtime-invalid] Electron and Vitest paths are required");
  }
  const normalizerOption = electronNodeNormalizerArgument(normalizerPath);
  return {
    command: electronPath,
    // Parent applications can disable startup environment options; fresh workers still need the initializer.
    args: [normalizerOption, vitestPath, ...args],
    options: {
      cwd,
      env: {
        ...Object.fromEntries(Object.entries(env).filter(([name]) => !PROXY_VARIABLES.has(name.toUpperCase()))),
        // Child test processes inherit the initializer so their console children remain hidden.
        ...(platform === "win32" ? {
          NODE_OPTIONS: guardedNodeOptions(guardedNodeOptions(env.NODE_OPTIONS), normalizerPath),
        } : {}),
        ELECTRON_RUN_AS_NODE: "1",
        AVE_TEST_NODE_EXEC_PATH: nodeExecPath,
      },
      shell: false,
      stdio: "inherit",
      windowsHide: true,
    },
  };
}

export function runVitestUnderElectron(
  args,
  {
    spawnProcess = spawn,
    signalSource = process,
    electronPath,
    vitestPath,
    normalizerPath,
    cwd,
    env,
    nodeExecPath,
    platform,
  } = {},
) {
  const hasElectronPath = electronPath !== undefined;
  const hasVitestPath = vitestPath !== undefined;
  if (hasElectronPath !== hasVitestPath) {
    return Promise.reject(
      new Error(
        "[electron-vitest-runtime-invalid] electronPath and vitestPath must be provided together",
      ),
    );
  }
  const runtime = hasElectronPath
    ? {
        electronPath,
        vitestPath,
        normalizerPath: normalizerPath ?? DEFAULT_NORMALIZER_PATH,
      }
    : resolveElectronVitestRuntime();
  const invocation = createElectronVitestInvocation(args, {
    ...runtime,
    cwd,
    env,
    nodeExecPath,
    platform,
  });

  let child;
  try {
    child = spawnProcess(
      invocation.command,
      invocation.args,
      invocation.options,
    );
  } catch (error) {
    return Promise.reject(
      new Error(`[electron-vitest-launch-failed] ${errorText(error)}`, {
        cause: error,
      }),
    );
  }

  return new Promise((resolve, reject) => {
    let settled = false;
    const signalHandlers = new Map();
    const cleanup = () => {
      for (const [signal, handler] of signalHandlers) {
        signalSource.off(signal, handler);
      }
    };

    for (const signal of FORWARDED_SIGNALS) {
      const handler = () => {
        if (child.exitCode == null && child.signalCode == null) {
          child.kill(signal);
        }
      };
      signalHandlers.set(signal, handler);
      signalSource.on(signal, handler);
    }

    child.once("error", (error) => {
      if (settled) return;
      settled = true;
      cleanup();
      reject(
        new Error(`[electron-vitest-launch-failed] ${errorText(error)}`, {
          cause: error,
        }),
      );
    });
    child.once("exit", (code, signal) => {
      if (settled) return;
      settled = true;
      cleanup();
      resolve({ code, signal });
    });
  });
}

export function applyElectronVitestResult(result, targetProcess = process) {
  if (result.signal) {
    try {
      targetProcess.kill(targetProcess.pid, result.signal);
      return;
    } catch {
      targetProcess.exitCode = 1;
      return;
    }
  }
  targetProcess.exitCode = Number.isInteger(result.code) ? result.code : 1;
}

function isMainModule() {
  return Boolean(process.argv[1]) && pathToFileURL(process.argv[1]).href === import.meta.url;
}

if (isMainModule()) {
  try {
    const args = testOnlyVitestArgs(process.argv.slice(2), readTestOnlyFiles(), process.env.AVE_VITEST_TIERS);
    if (args === null) {
      console.log(EMPTY_TEST_ONLY_NOTICE);
      process.exit(0);
    }
    ensureGeneratedAssets();
    const temp = tmpdir();
    if (process.platform === "darwin") {
      const cache = resolve(userInfo().homedir, "Library", "Caches");
      let canonicalCache = cache;
      try {
        canonicalCache = realpathSync.native(cache);
      } catch {
        // A cache that cannot be resolved can still be checked by its account path.
      }
      const caches = [cache, canonicalCache].map((path) => path.toLowerCase());
      const tempPaths = [resolve(temp), realpathSync.native(temp)].map((path) => path.toLowerCase());
      if (tempPaths.some((path) => caches.some((parent) => path === parent || path.startsWith(`${parent}/`)))) {
        throw new Error("[electron-vitest-home] TMPDIR must be outside the real macOS account cache");
      }
    }
    const scratch = mkdtempSync(join(temp, "ave-vitest-"));
    const directory = join(scratch, "dist", "skill-scripts");
    let result;
    try {
      await (await import("./build-skill-scripts.mjs")).buildSkillScripts({ directory });
      result = await runVitestUnderElectron(args, {
        env: {
          ...process.env,
          // Raw filesystem fixtures and their subprocesses also resolve the macOS cache from HOME.
          // The default TMPDIR runs through the /var link; git and native reads name the real path, and tests compare the two.
          ...(process.platform === "darwin" ? { HOME: realpathSync.native(scratch) } : {}),
          AVE_TEST_SKILL_SCRIPTS_DIR: directory,
        },
      });
    } finally {
      rmSync(scratch, { recursive: true, force: true });
    }
    applyElectronVitestResult(result);
  } catch (error) {
    console.error(errorText(error));
    process.exitCode = 1;
  }
}
