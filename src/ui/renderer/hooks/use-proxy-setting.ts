/** Reads and writes the proxy setting. Main owns it; the page learns the stored user name and that a password is stored, never the password. */
import { useCallback, useEffect, useRef, useState } from "react";
import { useTranslation } from "../../../i18n/react.js";
import { errorMessage } from "../../../shared/error-message.js";
import type { ProxyCheckResult, UpstreamProxyDiagnostic, UpstreamProxyPatch, UpstreamProxyRouteView, UpstreamProxyView } from "../../../shared/upstream-proxy.js";
import { formatIpcError } from "../format-ipc-error.js";
import { isIpcErrorResult } from "../types.js";

export interface ProxySettingAccess {
  /** Override reader for tests. Defaults to window.ave.permission.upstreamProxyGet. */
  readonly reader?: () => Promise<unknown>;
  /** Override writer for tests. Defaults to window.ave.permission.upstreamProxySet. */
  readonly writer?: (patch: UpstreamProxyPatch) => Promise<unknown>;
}

/** What a write answered: the stored view, or only a check's result. */
export interface ProxyWriteResult { view?: UpstreamProxyView; check?: ProxyCheckResult; credentialsRemoved?: true }

function isView(value: unknown): value is UpstreamProxyView {
  return value !== null && typeof value === "object"
    && typeof (value as { settings?: unknown }).settings === "object"
    && typeof (value as { diagnostic?: unknown }).diagnostic === "object";
}

function failureOf(result: unknown): string | undefined {
  if (isIpcErrorResult(result)) return formatIpcError(result.error, result.message);
  if (result !== null && typeof result === "object" && (result as { ok?: unknown }).ok === false) {
    const failed = result as { error?: unknown; message?: unknown };
    return formatIpcError(
      typeof failed.error === "string" ? failed.error : undefined,
      typeof failed.message === "string" ? failed.message : undefined,
    );
  }
  return undefined;
}

function permissionApi() {
  const api = window.ave?.permission;
  if (!api) throw new Error("The permission API is missing");
  return api;
}

export function useProxySetting({ reader, writer }: ProxySettingAccess) {
  const { t: translate } = useTranslation();
  const [view, setView] = useState<UpstreamProxyView | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const busyRef = useRef(false);

  const load = useCallback(async () => {
    setError(null);
    try {
      const result = await (reader ?? (() => permissionApi().upstreamProxyGet()))();
      const failed = failureOf(result);
      if (failed !== undefined) setError(translate("upstreamProxySettings.loadFailed", { message: failed }));
      else if (isView(result)) setView(result);
      else setError(translate("upstreamProxySettings.loadFailed", { message: translate("formatIpcError.unknownError") }));
    } catch (err) {
      setError(translate("upstreamProxySettings.loadFailed", { message: errorMessage(err) }));
    }
  }, [reader, translate]);
  useEffect(() => { void load(); }, [load]);

  /** Undefined when refused; `error` then says why. */
  const write = useCallback(async (patch: UpstreamProxyPatch): Promise<ProxyWriteResult | undefined> => {
    if (busyRef.current) return undefined;
    busyRef.current = true;
    setBusy(true);
    setError(null);
    try {
      const result = await (writer ?? ((p: UpstreamProxyPatch) => permissionApi().upstreamProxySet(p)))(patch);
      const failed = failureOf(result);
      const written = result as ProxyWriteResult;
      if (failed !== undefined || (patch.checkOnly ? written.check === undefined : !isView(written.view))) {
        setError(failed ?? translate("upstreamProxySettings.saveFailed", { message: translate("formatIpcError.unknownError") }));
        return undefined;
      }
      if (written.view) setView(written.view);
      return written;
    } catch (err) {
      setError(translate("upstreamProxySettings.saveFailed", { message: errorMessage(err) }));
      return undefined;
    } finally {
      busyRef.current = false;
      setBusy(false);
    }
  }, [writer, translate]);

  /** Quiet: when main refuses, the inbox tells the person again at the next start. */
  const acknowledgeWidened = useCallback(() => {
    const patch = { acknowledgeWidened: true } as const;
    void (writer ?? (async (p: UpstreamProxyPatch) => permissionApi().upstreamProxySet(p)))(patch).catch(() => undefined);
  }, [writer]);

  const resetDisabledReason = view === null ? translate("upstreamProxySettings.effectiveLoading") : busy ? translate("permissionJudge.saving") : undefined;
  return { view, error, busy, write, acknowledgeWidened, resetDisabledReason };
}

type Translate = (key: string, params?: Record<string, string>) => string;

export function routeText(route: UpstreamProxyRouteView, translate: Translate): string {
  const base = route.kind === "direct"
    ? translate("upstreamProxySettings.routeDirect")
    : translate(route.kind === "https" ? "upstreamProxySettings.routeHttpsProxy" : "upstreamProxySettings.routeProxy", { endpoint: route.endpoint ?? "" });
  return route.credentials ? translate("upstreamProxySettings.routeCredentials", { route: base }) : base;
}

export function sourceText(diagnostic: UpstreamProxyDiagnostic, translate: Translate): string {
  switch (diagnostic.source) {
    // An address no proxy lookup exists for.
    case "off": return "";
    case "manual": return translate("upstreamProxySettings.sourceManual");
    case "manual-bypass": return translate("upstreamProxySettings.sourceManualBypass");
    case "environment":
      return diagnostic.envVar !== undefined
        ? translate("upstreamProxySettings.sourceEnvironment", { envVar: diagnostic.envVar })
        : translate("upstreamProxySettings.sourceEnvironmentNone");
    case "environment-bypass": return translate("upstreamProxySettings.sourceEnvironmentBypass");
    case "system": return translate("upstreamProxySettings.sourceSystem");
    case "system-unavailable": return translate("upstreamProxySettings.sourceSystemUnavailable");
  }
}
