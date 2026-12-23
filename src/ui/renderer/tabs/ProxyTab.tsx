/** Settings › Connections › Proxy: the one proxy for everything Ave connects to. */
import { useContext, useEffect, useState, type ReactElement, type ReactNode } from "react";
import { Button } from "../../../components/ui/button.js";
import { Input } from "../../../components/ui/input.js";
import { Label } from "../../../components/ui/label.js";
import { RadioGroup, RadioGroupItem } from "../../../components/ui/radio-group.js";
import { useTranslation } from "../../../i18n/react.js";
import { cn } from "../../../lib/utils.js";
import {
  DEFAULT_UPSTREAM_PROXY, UPSTREAM_PROXY_CREDENTIALS_SECRET, UPSTREAM_PROXY_MODES,
  type ProxyCheckResult, type UpstreamProxyMode, type UpstreamProxyPatch, type UpstreamProxyView,
} from "../../../shared/upstream-proxy.js";
import { SettingsPageHeader, SettingsSection } from "../components/PageShell.js";
import { PROXY_NOTICE_ID } from "../components/ProxyWidenedNotice.js";
import { NotificationHistoryContext } from "../context/NotificationHistoryContext.js";
import { useSettingsControls } from "../context/SettingsEditorContext.js";
import { routeText, sourceText, useProxySetting, type ProxySettingAccess } from "../hooks/use-proxy-setting.js";

const SECTION = "proxy-connection";
const MODE_TEXT: Record<UpstreamProxyMode, { label: string; hint: string }> = {
  system: { label: "proxyTab.modeSystem", hint: "proxyTab.modeSystemHint" },
  manual: { label: "proxyTab.modeManual", hint: "proxyTab.modeManualHint" },
};
const CHECK_TEXT: Record<ProxyCheckResult, string> = {
  ok: "proxyTab.checkOk",
  blocked: "proxyTab.checkBlocked",
  unreachable: "proxyTab.checkUnreachable",
  "password-needed": "proxyTab.checkPasswordNeeded",
  "password-rejected": "proxyTab.checkPasswordRejected",
};

interface Draft { address: string; port: string; username: string; password: string; bypass: string }

/** `http://host:port` as the two fields show it. */
function draftOf(view: UpstreamProxyView | null): Draft {
  const url = view?.settings.manualUrl ?? "";
  const port = /:(\d+)$/u.exec(url)?.[1] ?? "";
  return { address: port ? url.slice(0, -port.length - 1) : url, port, username: view?.username ?? "", password: "", bypass: view?.settings.bypass ?? "" };
}

function patchOf(draft: Draft): UpstreamProxyPatch {
  const address = draft.address.trim();
  const port = draft.port.trim();
  return {
    manualUrl: address && port ? `${address.replace(/\/$/u, "")}:${port}` : address,
    bypass: draft.bypass,
    username: draft.username.trim(),
    ...(draft.password ? { password: draft.password } : {}),
  };
}

function Field({ id, label, hint, children }: { id: string; label: string; hint?: string; children: ReactNode }) {
  return (
    <div className="min-w-0 space-y-1" data-setting-row={id}>
      <Label htmlFor={id} className="text-body-sm">{label}</Label>
      {children}
      {hint ? <p className="text-dense text-muted-foreground">{hint}</p> : null}
    </div>
  );
}

export function ProxyTab(access: ProxySettingAccess): ReactElement {
  const { t } = useTranslation();
  const { view, error, busy, write, acknowledgeWidened, resetDisabledReason } = useProxySetting(access);
  const history = useContext(NotificationHistoryContext);
  // Null until the person changes something: the stored values are shown.
  const [edited, setEdited] = useState<Partial<Draft>>({});
  const [chosenMode, setChosenMode] = useState<UpstreamProxyMode | null>(null);
  const [message, setMessage] = useState<{ tone: "success" | "warning" | "destructive"; text: string } | null>(null);
  const [widenedFrom, setWidenedFrom] = useState<UpstreamProxyView["settings"]["widenedFrom"]>(null);
  const draft = { ...draftOf(view), ...edited };
  const mode = chosenMode ?? view?.settings.mode ?? DEFAULT_UPSTREAM_PROXY.mode;

  const pending = view?.settings.widenedFrom ?? null;
  useEffect(() => {
    if (pending === null) return;
    // Shown for this visit; the inbox entry is done.
    setWidenedFrom(pending);
    // Clearing the inbox entry marks it as seen.
    if (history?.getSnapshot().some(({ id }) => id === PROXY_NOTICE_ID)) history.clear(PROXY_NOTICE_ID);
    else acknowledgeWidened();
  }, [pending, history, acknowledgeWidened]);

  const change = (part: Partial<Draft>) => { setMessage(null); setEdited((current) => ({ ...current, ...part })); };
  const save = async (patch: UpstreamProxyPatch, done = t("proxyTab.saved")): Promise<boolean> => {
    setMessage(null);
    const result = await write(patch);
    if (!result) return false;
    setChosenMode(null);
    if (patch.manualUrl !== undefined) setEdited({});
    if (result.credentialsRemoved) setMessage({ tone: "warning", text: t("proxyTab.credentialsRemoved") });
    else if (result.check === "unreachable") setMessage({ tone: "warning", text: t("proxyTab.savedUnreachable") });
    else setMessage({ tone: "success", text: done });
    return true;
  };
  const check = async () => {
    setMessage(null);
    const result = await write({ ...patchOf(draft), checkOnly: true });
    if (result?.check) setMessage({ tone: result.check === "ok" ? "success" : result.check === "blocked" ? "warning" : "destructive", text: t(CHECK_TEXT[result.check]) });
  };
  const reset = (patch: UpstreamProxyPatch) => async () => { if (!await save(patch)) throw new Error("Proxy setting reset failed"); };
  const inUse = view?.settings.mode === "manual" ? t("upstreamProxySettings.switchModeBeforeReset") : undefined;
  useSettingsControls([
    { id: "upstreamProxy.mode", section: SECTION, label: t("proxyTab.modeLabel"), modified: view !== null && view.settings.mode !== DEFAULT_UPSTREAM_PROXY.mode,
      disabledReason: resetDisabledReason, reset: reset({ mode: DEFAULT_UPSTREAM_PROXY.mode }) },
    { id: "upstreamProxy.manualUrl", section: SECTION, label: t("proxyTab.address"), modified: view !== null && view.settings.manualUrl !== DEFAULT_UPSTREAM_PROXY.manualUrl,
      disabledReason: resetDisabledReason ?? inUse, reset: reset({ manualUrl: DEFAULT_UPSTREAM_PROXY.manualUrl }) },
    { id: "upstreamProxy.bypass", section: SECTION, label: t("proxyTab.exceptions"), modified: view !== null && view.settings.bypass !== DEFAULT_UPSTREAM_PROXY.bypass,
      disabledReason: resetDisabledReason, reset: reset({ bypass: DEFAULT_UPSTREAM_PROXY.bypass }) },
    { id: UPSTREAM_PROXY_CREDENTIALS_SECRET, section: SECTION, label: t("proxyTab.password"), modified: view?.hasCredentials === true,
      disabledReason: resetDisabledReason, reset: reset({ clearCredentials: true }) },
  ]);

  const fieldClass = "h-8 font-mono text-body-sm";
  return (
    <div className="space-y-4" data-testid="proxy-tab">
      <SettingsPageHeader title={t("settingsContent.tabProxy")} description={t("proxyTab.description")} />
      <SettingsSection id={SECTION} data-settings-section="proxy-connection">
        {widenedFrom !== null ? (
          <p className="rounded-md border border-warning/(--opacity-medium) bg-warning/(--opacity-soft) px-3 py-2 text-dense" data-testid="proxy-widened">
            {t("proxyTab.widened")}{widenedFrom === "off" ? ` ${t("proxyTab.widenedOff")}` : ""}
          </p>
        ) : null}
        <RadioGroup
          value={mode}
          data-setting-id="upstreamProxy.mode"
          aria-label={t("proxyTab.modeLabel")}
          className="gap-2"
          disabled={busy || view === null}
          onValueChange={(value) => {
            const next = value as UpstreamProxyMode;
            setMessage(null);
            setChosenMode(next);
            // Manual waits for Save unless an address is stored.
            if (next === "manual" && !view?.settings.manualUrl) return;
            // A refused "manual" keeps its form open: the new password goes there.
            void save({ mode: next }).then((saved) => { if (!saved && next !== "manual") setChosenMode(null); });
          }}
        >
          {UPSTREAM_PROXY_MODES.map((value) => (
            <div key={value} className="flex items-start gap-3">
              <RadioGroupItem value={value} id={`proxy-mode-${value}`} data-testid={`proxy-mode-${value}`} className="mt-0.5" />
              <Label htmlFor={`proxy-mode-${value}`} className="cursor-pointer flex-col items-start gap-0.5">
                <div className="text-body-sm">{t(MODE_TEXT[value].label)}</div>
                <div className="text-dense font-normal text-muted-foreground">{t(MODE_TEXT[value].hint)}</div>
              </Label>
            </div>
          ))}
        </RadioGroup>
        {mode === "manual" ? (
          <form className="space-y-3 sm:pl-7" data-testid="proxy-manual" onSubmit={(event) => { event.preventDefault(); void save({ mode: "manual", ...patchOf(draft) }); }}>
            <div className="grid grid-cols-[minmax(0,1fr)_6.5rem] gap-3">
              <Field id="proxy-address" label={t("proxyTab.address")}>
                <Input id="proxy-address" data-testid="proxy-address" data-setting-id="upstreamProxy.manualUrl" className={fieldClass} value={draft.address} autoComplete="off" spellCheck={false}
                  placeholder="http://proxy.example.com" onChange={(event) => change({ address: event.target.value })} />
              </Field>
              <Field id="proxy-port" label={t("proxyTab.port")}>
                <Input id="proxy-port" data-testid="proxy-port" className={fieldClass} value={draft.port} inputMode="numeric" autoComplete="off"
                  placeholder="8080" onChange={(event) => change({ port: event.target.value })} />
              </Field>
            </div>
            <div className="grid grid-cols-[repeat(auto-fit,minmax(12rem,1fr))] gap-3">
              <Field id="proxy-username" label={t("proxyTab.username")}>
                <Input id="proxy-username" data-testid="proxy-username" className={fieldClass} value={draft.username} autoComplete="off" spellCheck={false}
                  onChange={(event) => change({ username: event.target.value })} />
              </Field>
              <Field id="proxy-password" label={t("proxyTab.password")}>
                <Input id="proxy-password" data-testid="proxy-password" data-setting-id={UPSTREAM_PROXY_CREDENTIALS_SECRET} type="password" className={fieldClass} value={draft.password} autoComplete="new-password"
                  placeholder={view?.hasCredentials ? t("proxyTab.passwordStored") : undefined} onChange={(event) => change({ password: event.target.value })} />
              </Field>
            </div>
            <Field id="proxy-exceptions" label={t("proxyTab.exceptions")} hint={t("proxyTab.exceptionsHint")}>
              <Input id="proxy-exceptions" data-testid="proxy-exceptions" data-setting-id="upstreamProxy.bypass" className={fieldClass} value={draft.bypass} autoComplete="off" spellCheck={false}
                placeholder=".example.internal, 10.0.0.0/8" onChange={(event) => change({ bypass: event.target.value })} />
            </Field>
            <div className="flex flex-wrap items-center gap-2">
              <Button type="submit" size="sm" className="h-7 px-3 text-body-sm" disabled={busy} data-testid="proxy-save">{t("proxyTab.save")}</Button>
              <Button type="button" size="sm" variant="outline" className="h-7 px-3 text-body-sm" disabled={busy || !draft.address.trim()} data-testid="proxy-check" onClick={() => void check()}>{t("proxyTab.check")}</Button>
              {view?.hasCredentials ? (
                <Button type="button" size="sm" variant="outline" className="h-7 px-3 text-body-sm" disabled={busy} data-testid="proxy-clear-password"
                  onClick={() => void save({ clearCredentials: true }, t("proxyTab.passwordRemoved")).then((saved) => { if (saved) setEdited(({ username: _username, password: _password, ...rest }) => rest); })}>
                  {t("proxyTab.clearPassword")}
                </Button>
              ) : null}
            </div>
          </form>
        ) : null}
        {mode === "manual" && view?.passwordHeldBack && error === null && message === null ? (
          <p role="alert" className="rounded-md bg-muted/(--opacity-light) px-3 py-2 text-dense text-destructive" data-testid="proxy-held-back">{t("proxyTab.heldBack")}</p>
        ) : null}
        {error !== null ? <p role="alert" className="rounded-md bg-muted/(--opacity-light) px-3 py-2 text-dense text-destructive" data-testid="proxy-error">{error}</p> : null}
        {message !== null ? (
          <p role="status" data-testid="proxy-message" className={cn("rounded-md bg-muted/(--opacity-light) px-3 py-2 text-dense",
            message.tone === "success" ? "text-success" : message.tone === "warning" ? "text-warning" : "text-destructive")}>{message.text}</p>
        ) : null}
        {mode === "system" && view !== null && view.settings.mode === "system" ? (
          <div className="space-y-0.5 rounded-md bg-muted/(--opacity-light) px-3 py-2 text-dense" data-testid="proxy-route">
            <p className="break-all">{t("proxyTab.currentRoute", { route: view.diagnostic.routes.map((route) => route.kind === "direct" ? t("proxyTab.direct") : routeText(route, t)).join("; ") || t("proxyTab.noRoute") })}</p>
            <p className="text-muted-foreground">{view.diagnostic.refusal === undefined ? sourceText(view.diagnostic, t) : t("upstreamProxySettings.refusal", { reason: view.diagnostic.refusal })}</p>
          </div>
        ) : null}
        <div className="space-y-1 text-dense text-muted-foreground">
          {mode === "manual" ? <p>{t("proxyTab.supported")}</p> : null}
          <p>{t("proxyTab.changeCuts")}</p>
          <p>{t("proxyTab.nameLookup")}</p>
          <p>{t("proxyTab.remoteAgents")}</p>
          <p>{t("proxyTab.browserFetch")}</p>
        </div>
      </SettingsSection>
    </div>
  );
}
