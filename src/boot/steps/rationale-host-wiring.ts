import { randomBytes } from "node:crypto";
import { lstat } from "node:fs/promises";
import { join } from "node:path";
import { isMissingPathError } from "../../lib/atomic-file.js";
import { logPermissionEvent } from "../../lib/permission-log.js";
import { SafeStorageSecretStore } from "../../lib/protected-secret-store.js";
import { openFeatureNamespace } from "../../main/storage/feature-namespace.js";
import { bindAveHomeAuthority, replaceAveHomeAuthorityFileIfAsync, withAveHomeAuthorityLock } from "../../shared/ave-home-authority.js";
import { getSandboxGeneration } from "../../permissions/sandbox-capability.js";
import { FOREGROUND_RATIONALE_PRODUCTION_ENABLED } from "../../tools/pipeline/rationale-control.js";
import {
  RationaleHostService,
  type RationaleHostServiceOptions,
} from "../../tools/pipeline/rationale-host-service.js";
import {
  DurableHostInvocationStartCasStore,
  type DurableHostInvocationStartCasStoreOptions,
  type InvocationCrashRecoveryResult,
} from "../../tools/pipeline/rationale-invocation-journal.js";
import type { HostInvocationStartCas } from "../../tools/pipeline/rationale-ticket-lifecycle.js";
import type { BootContext } from "../context.js";

const namespace = openFeatureNamespace("rationale-execution", undefined, { role: "authority" });
const EXECUTION_KEY_NAME = "invocation-execution.key";

interface RecoverableInvocationStartCas extends HostInvocationStartCas {
  recoverAfterCrash(): Promise<InvocationCrashRecoveryResult>;
}

export interface RationaleHostWiringOverrides {
  readonly productionEnabled?: boolean;
  readonly createInvocationJournal?: (
    options: DurableHostInvocationStartCasStoreOptions,
  ) => RecoverableInvocationStartCas;
  readonly createHostService?: (
    options: RationaleHostServiceOptions,
  ) => RationaleHostService;
}

export interface RationaleHostWiring {
  readonly settled: Promise<void>;
  stop(): void;
}

async function checkDirectory(path: string): Promise<void> {
  try {
    const entry = await lstat(path);
    if (!entry.isDirectory() || entry.isSymbolicLink()) {
      throw new Error("Execution state requires a plain directory");
    }
  } catch (error) {
    if (!isMissingPathError(error)) throw error;
  }
}

async function openExecutionState(
  encryption: BootContext["host"]["encryption"],
  admitLifecycleWrite: () => void,
): Promise<DurableHostInvocationStartCasStoreOptions> {
  await checkDirectory(namespace.dir);
  await checkDirectory(join(namespace.dir, "keys"));
  const keyDir = await namespace.childDir("keys");
  await checkDirectory(keyDir);
  const filePath = join(namespace.dir, "invocations.json");
  const admitAuthorityWrite = process.platform === "win32" ? bindAveHomeAuthority(filePath) : undefined;
  const admitWrite = () => {
    admitLifecycleWrite();
    admitAuthorityWrite?.();
  };
  return withAveHomeAuthorityLock(filePath, async () => {
    const checkpointStore = await SafeStorageSecretStore.open(
      encryption,
      keyDir,
      "reject",
      undefined,
      undefined,
      admitWrite,
    );
    let executionKey = checkpointStore.read(EXECUTION_KEY_NAME, 128);
    if (executionKey === null) {
      const existing = await lstat(filePath).catch((error: unknown) => {
        if (!isMissingPathError(error)) throw error;
        return null;
      });
      if (existing) throw new Error("Invocation execution key is missing");
      executionKey = randomBytes(32).toString("hex");
      await checkpointStore.writeAsync(EXECUTION_KEY_NAME, executionKey);
    }
    if (!/^[0-9a-f]{64}$/.test(executionKey)) throw new Error("Invalid invocation execution key");
    return {
      filePath,
      executionKey,
      checkpointStore,
      async writeFileAtomic(path, content, mode, validate) {
        await replaceAveHomeAuthorityFileIfAsync(path, content, () => {
          admitLifecycleWrite();
          validate?.();
          return true;
        }, mode);
      },
    };
  }, { createTarget: false });
}

/** Publish execution authority after recovery and resolve the reviewer at invocation. */
export function wireRationaleHost(
  ctx: BootContext,
  overrides: RationaleHostWiringOverrides = {},
): RationaleHostWiring {
  ctx.rationaleHostService = undefined;
  const productionEnabled =
    overrides.productionEnabled ?? FOREGROUND_RATIONALE_PRODUCTION_ENABLED;
  let stopped = false;
  let publishedService: RationaleHostService | undefined;
  const admitLifecycleWrite = () => {
    if (stopped) throw new Error("Rationale host wiring is stopped");
  };

  const settled = (async () => {
    try {
      const journalOptions = await openExecutionState(ctx.host.encryption, admitLifecycleWrite);
      if (stopped) return;
      const invocationStartCas =
        overrides.createInvocationJournal?.(journalOptions) ??
        new DurableHostInvocationStartCasStore(journalOptions);

      if (productionEnabled) await invocationStartCas.recoverAfterCrash();
      if (stopped) return;

      const serviceOptions: RationaleHostServiceOptions = {
        approvalGate: ctx.approvalGate,
        onReviewerChoiceResolved: (sessionId, requestId, decision) =>
          ctx.permissionManager.resolveReviewerChoice(sessionId, requestId, decision),
        getRationaleScopeReviewer: () => ctx.rationaleScopeReviewer,
        getRegistryGeneration: () => ctx.toolRegistry.getGeneration(),
        getSandboxGeneration,
        invocationStartCas,
      };
      bindAveHomeAuthority()();
      const service =
        overrides.createHostService?.(serviceOptions) ??
        new RationaleHostService(serviceOptions);
      if (stopped) {
        service.shutdown();
        return;
      }
      publishedService = service;
      ctx.rationaleHostService = service;
    } catch {
      if (stopped) return;
      ctx.rationaleHostService = undefined;
      logPermissionEvent("rationale_unavailable", { reasonCode: "execution-state-unavailable" }, "warn");
    }
  })();

  return {
    settled,
    stop() {
      if (stopped) return;
      stopped = true;
      const service = publishedService;
      publishedService = undefined;
      if (ctx.rationaleHostService === service) ctx.rationaleHostService = undefined;
      service?.shutdown();
    },
  };
}
