import { formatIpcError } from "../format-ipc-error.js";
import { useSettingsControls, useSettingsEditor } from "../context/SettingsEditorContext.js";
/** Boot-only API gates require restart; show environment overrides beside the stored setting. */
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { useTranslation } from "../../../i18n/react.js";
import { Switch } from "../../../components/ui/switch.js";
import { SettingsSection } from "../components/PageShell.js";
import { EnvForcedNotice, useEnvForcedSettings } from "../components/EnvForcedNotice.js";
import { getApi } from "../api-client.js";
import { CliCommandRow } from "./CliCommandRow.js";
import { isIpcErrorResult } from "../types.js";
import type { AppSettings, DeepPartial } from "../types.js";

/** One switch: the settings path it writes, and the text that explains it. */
interface GateRow {
  readonly path: "system.localApiServer"
    | "features.a2aLoopbackServer"
    | "features.a2aRemoteRouting"
    | "features.a2aRemoteReceiver";
  readonly testId: string;
  readonly labelKey: string;
  readonly hintKey: string;
}

const ROWS: readonly GateRow[] = Object.freeze([
  {
    path: "system.localApiServer",
    testId: "local-api-surfaces-local-api",
    labelKey: "localApiSurfaces.localApiLabel",
    hintKey: "localApiSurfaces.localApiHint",
  },
  {
    path: "features.a2aLoopbackServer",
    testId: "local-api-surfaces-a2a-loopback",
    labelKey: "localApiSurfaces.a2aLoopbackLabel",
    hintKey: "localApiSurfaces.a2aLoopbackHint",
  },
  {
    path: "features.a2aRemoteRouting",
    testId: "local-api-surfaces-a2a-remote-routing",
    labelKey: "localApiSurfaces.a2aRemoteRoutingLabel",
    hintKey: "localApiSurfaces.a2aRemoteRoutingHint",
  },
  {
    path: "features.a2aRemoteReceiver",
    testId: "local-api-surfaces-a2a-remote-receiver",
    labelKey: "localApiSurfaces.a2aRemoteReceiverLabel",
    hintKey: "localApiSurfaces.a2aRemoteReceiverHint",
  },
] as const);

type GateState = Record<GateRow["path"], boolean>;

const ALL_OFF: GateState = Object.freeze({
  "system.localApiServer": false,
  "features.a2aLoopbackServer": false,
  "features.a2aRemoteRouting": false,
  "features.a2aRemoteReceiver": false,
});

/**
 * The settings patch for one gate.
 *
 * Written out rather than split from the dotted path so the patch is typed
 * against the settings shape: a key renamed in the store breaks this at
 * compile time instead of silently writing a field nothing reads.
 */
function patchFor(path: GateRow["path"], value: boolean): DeepPartial<AppSettings> {
  switch (path) {
    case "system.localApiServer":
      return { system: { localApiServer: value } };
    case "features.a2aLoopbackServer":
      return { features: { a2aLoopbackServer: value } };
    case "features.a2aRemoteRouting":
      return { features: { a2aRemoteRouting: value } };
    case "features.a2aRemoteReceiver":
      return { features: { a2aRemoteReceiver: value } };
  }
}

/**
 * Why a switched-on remote A2A gate did not start, in the owner's words.
 *
 * The codes are the boot step's clamped `a2a-remote-*` set. The ones an owner
 * can act on get their own sentence; anything else is named by its code rather
 * than guessed at, so a support conversation still has something to quote.
 */
function remoteA2AStartFailureText(reason: string | undefined, t: (key: string, vars?: Record<string, string>) => string): string {
  switch (reason) {
    case "a2a-remote-os-encryption-unavailable":
      return t("localApiSurfaces.remoteA2aReasonEncryption");
    case "a2a-remote-config-incomplete":
    case "a2a-remote-outbound-config-incomplete":
      return t("localApiSurfaces.remoteA2aReasonConfigIncomplete");
    case "a2a-remote-receiver-secret-missing":
      return t("localApiSurfaces.remoteA2aReasonReceiverSecretMissing");
    default:
      return t("localApiSurfaces.remoteA2aReasonOther", { code: reason ?? "a2a-remote-start-failed" });
  }
}

export function LocalApiSurfacesSection() {
  const { t } = useTranslation();
  const editor = useSettingsEditor();
  const latestGates = useRef<GateState>(ALL_OFF);
  const pendingGate = useRef<GateRow["path"] | null>(null);
  const authorityRevision = useRef(0);
  useSettingsControls(ROWS.map((row) => ({ id: row.path, section: "remote-local-api", label: t(row.labelKey) })));
  const [gates, setGates] = useState<GateState>(ALL_OFF);
  const forced = useEnvForcedSettings();
  const [loading, setLoading] = useState(true);
  const [busy, setBusy] = useState<GateRow["path"] | null>(null);
  const [error, setError] = useState<string | null>(null);
  /** The reason a switched-on remote A2A gate did not start this run, if it did not. */
  const [remoteA2AStartFailure, setRemoteA2AStartFailure] = useState<string | null>(null);
  /** The saved agent-routing switches differ from the ones this run started with. */
  const [remoteA2ARestartPending, setRemoteA2ARestartPending] = useState(false);
  /** Where the inbound receiver is listening this launch, when it is. */
  const [receiverPort, setReceiverPort] = useState<number | null>(null);

  // Read on its own: the runtime's state must not hide the switches, and a failed read of it claims nothing.
  const readRemoteA2ARuntime = useCallback(() => {
    void getApi().remoteA2a.status().then((result) => {
      setRemoteA2AStartFailure(!result.ok && result.error === "a2a-remote-start-failed"
        ? remoteA2AStartFailureText(result.reason, t)
        : null);
      setRemoteA2ARestartPending(result.restartPending === true);
      setReceiverPort(typeof result.receiverPort === "number" ? result.receiverPort : null);
    }).catch(() => {
      setRemoteA2AStartFailure(null);
      setRemoteA2ARestartPending(false);
      setReceiverPort(null);
    });
  }, [t]);

  const refresh = useCallback(async () => {
    setLoading(true);
    readRemoteA2ARuntime();
    try {
      const settings = await getApi().getSettings();
      const nextGates = {
        "system.localApiServer": settings.system?.localApiServer === true,
        "features.a2aLoopbackServer": settings.features?.a2aLoopbackServer === true,
        "features.a2aRemoteRouting": settings.features?.a2aRemoteRouting === true,
        "features.a2aRemoteReceiver": settings.features?.a2aRemoteReceiver === true,
      };
      if (authorityRevision.current === 0) { latestGates.current = nextGates; setGates(nextGates); }
      setError(null);
    } catch {
      setError(t("localApiSurfaces.loadFailed"));
    }
    setLoading(false);
  }, [readRemoteA2ARuntime, t]);

  const loadRequest = useMemo(() => ({ refresh, reloadEpoch: editor?.reloadEpoch }), [refresh, editor?.reloadEpoch]);
  useEffect(() => {
    void loadRequest.refresh();
  }, [loadRequest]);

  const applyGates = useCallback((settings: AppSettings) => {
    authorityRevision.current++;
    latestGates.current = {
      "system.localApiServer": settings.system?.localApiServer === true,
      "features.a2aLoopbackServer": settings.features?.a2aLoopbackServer === true,
      "features.a2aRemoteRouting": settings.features?.a2aRemoteRouting === true,
      "features.a2aRemoteReceiver": settings.features?.a2aRemoteReceiver === true,
    };
    setGates((current) => pendingGate.current === null ? { ...latestGates.current }
      : { ...latestGates.current, [pendingGate.current]: current[pendingGate.current] });
  }, []);
  useEffect(() => getApi().onSettingsUpdated(applyGates), [applyGates]);
  useEffect(() => { if (editor?.settings) applyGates(editor.settings); }, [editor?.settings, applyGates]);

  const toggle = useCallback(async (path: GateRow["path"], next: boolean) => {
    if (busy !== null) return;
    setBusy(path);
    pendingGate.current = path;
    const revision = authorityRevision.current;
    // Optimistic, then reverted on refusal: the switch is the only feedback the user gets for a change whose effect is a
    // launch away.
    setGates((current) => ({ ...current, [path]: next }));
    try {
      const result = await window.ave.permission.updateSecuritySettings(patchFor(path, next));
      if (isIpcErrorResult(result)) {
        setGates((current) => ({ ...current, [path]: !next }));
        setError(formatIpcError(result.error, undefined));
      } else {
        if (revision === authorityRevision.current) applyGates(result);
        setError(null);
        readRemoteA2ARuntime();
      }
    } catch {
      setGates((current) => ({ ...current, [path]: !next }));
      setError(t("localApiSurfaces.saveFailed"));
    } finally {
      pendingGate.current = null;
      setGates({ ...latestGates.current });
      setBusy(null);
    }
  }, [busy, readRemoteA2ARuntime, t, applyGates]);

  if (loading) {
    return (
      <SettingsSection data-settings-section="remote-local-api" title={t("localApiSurfaces.sectionTitle")}>
        <p className="text-body-sm text-muted-foreground" data-testid="local-api-surfaces-loading">
          {t("localApiSurfaces.loading")}
        </p>
      </SettingsSection>
    );
  }

  return (
    <SettingsSection
      data-settings-section="remote-local-api"
      title={t("localApiSurfaces.sectionTitle")}
      description={t("localApiSurfaces.sectionDescription")}
    >
      <div className="space-y-4">
        {ROWS.map((row) => {
          return (
            <div key={row.path} data-setting-row={row.path} className="grid gap-1">
              <div className="flex items-center justify-between gap-4">
                <span className="min-w-0 text-body-sm font-medium">{t(row.labelKey)}</span>
                <Switch
                  checked={gates[row.path]}
                  onCheckedChange={(next: boolean) => void toggle(row.path, next)}
                  disabled={busy !== null}
                  aria-label={t(row.labelKey)}
                  data-setting-id={row.path}
                  data-testid={row.testId}
                />
              </div>
              <span className="text-micro text-muted-foreground">{t(row.hintKey)}</span>
              <EnvForcedNotice
                settingsPath={row.path}
                forcedPaths={forced}
                messageKey="localApiSurfaces.envForced"
                testId={`${row.testId}-forced`}
              />
            </div>
          );
        })}
      </div>

      <CliCommandRow />

      {receiverPort !== null ? (
        <p className="mt-4 text-micro text-muted-foreground" data-testid="local-api-surfaces-remote-a2a-receiver-port">
          {t("localApiSurfaces.remoteA2aReceiverPort", { port: String(receiverPort) })}
        </p>
      ) : null}

      {remoteA2ARestartPending ? (
        <p className="mt-4 text-micro text-foreground" data-testid="local-api-surfaces-remote-a2a-restart-pending">
          {t("localApiSurfaces.remoteA2aRestartPending")}
        </p>
      ) : null}

      {remoteA2AStartFailure !== null ? (
        <p role="alert" className="mt-4 text-micro text-destructive" data-testid="local-api-surfaces-remote-a2a-start-failed">
          {t("localApiSurfaces.remoteA2aStartFailed", { reason: remoteA2AStartFailure })}
        </p>
      ) : null}

      <p className="mt-4 text-micro text-muted-foreground" data-testid="local-api-surfaces-restart-note">
        {t("localApiSurfaces.restartRequired")}
      </p>

      {error !== null ? (
        <p role="alert" className="mt-2 text-micro text-destructive" data-testid="local-api-surfaces-error">
          {error}
        </p>
      ) : null}
    </SettingsSection>
  );
}
