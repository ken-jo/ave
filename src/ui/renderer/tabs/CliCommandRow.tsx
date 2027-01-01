/** The `ave` command row: probed each time the section opens, installed or removed only by a click here. */
import { useCallback, useEffect, useState } from "react";
import { Button } from "../../../components/ui/button.js";
import { useTranslation } from "../../../i18n/react.js";
import type { CliCommandError, CliCommandResult, CliCommandStatus } from "../../../shared/cli-command.js";
import { getApi } from "../api-client.js";

function stateText(status: CliCommandStatus, t: (key: string, vars?: Record<string, string>) => string): string {
  const vars = { location: status.location };
  switch (status.state) {
    case "installed":
      return t("localApiSurfaces.cliStateInstalled", vars);
    case "not-on-path":
      return t("localApiSurfaces.cliStatePathMissing", vars);
    case "stale":
      return t("localApiSurfaces.cliStateStale", vars);
    case "occupied":
      return t("localApiSurfaces.cliStateOccupied", vars);
    case "unusable-path":
      return t("localApiSurfaces.cliStateUnusablePath");
    default:
      return t("localApiSurfaces.cliStateNotInstalled");
  }
}

const ERROR_KEYS: Record<CliCommandError, string> = {
  "user-keyboard-required": "localApiSurfaces.cliErrorGesture",
  "cli-command-unsupported": "localApiSurfaces.cliErrorUnsupported",
  occupied: "localApiSurfaces.cliErrorOccupied",
  "read-failed": "localApiSurfaces.cliErrorReadFailed",
  "write-failed": "localApiSurfaces.cliErrorWriteFailed",
  "too-long": "localApiSurfaces.cliErrorTooLong",
  "shim-failed": "localApiSurfaces.cliErrorShimFailed",
  "unusable-path": "localApiSurfaces.cliStateUnusablePath",
  "path-record-failed": "localApiSurfaces.cliErrorPathRecord",
};

function errorText(error: CliCommandError, t: (key: string) => string): string {
  return t(ERROR_KEYS[error] ?? ERROR_KEYS["cli-command-unsupported"]);
}

export function CliCommandRow() {
  const { t } = useTranslation();
  const [status, setStatus] = useState<CliCommandStatus | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [changed, setChanged] = useState(false);

  const read = useCallback(async () => {
    try {
      setStatus(await getApi().cliCommand.status());
    } catch {
      setStatus(null);
    }
  }, []);

  useEffect(() => {
    void read();
  }, [read]);

  const run = useCallback(async (action: "install" | "remove") => {
    if (busy) return;
    setBusy(true);
    setChanged(false);
    try {
      const result: CliCommandResult = await getApi().cliCommand[action]();
      if (result.ok) {
        setStatus(result.status);
        setError(null);
        setChanged(action === "install");
      } else {
        setError(errorText(result.error, t));
        await read();
      }
    } catch {
      setError(errorText("cli-command-unsupported", t));
    } finally {
      setBusy(false);
    }
  }, [busy, read, t]);

  if (status === null || status.state === "unsupported") return null;
  const owned = status.state === "installed" || status.state === "not-on-path" || status.state === "stale";
  // Remove needs no new shim, so it stays available when the app path can no longer carry one.
  const canRemove = owned || (status.state === "unusable-path" && status.leftover === true);
  // A missing Windows PATH entry is Ave's to add: installing again retries it.
  const canInstall = status.state === "not-installed" || status.state === "stale" || status.state === "not-on-path";

  return (
    <div className="mt-4 grid gap-1" data-setting-row="cli-command" data-testid="cli-command-row">
      <div className="flex items-center justify-between gap-4">
        <span className="min-w-0 text-body-sm font-medium">{t("localApiSurfaces.cliLabel")}</span>
        <div className="flex shrink-0 gap-2">
          {canInstall ? (
            <Button size="sm" variant="outline" disabled={busy} onClick={() => void run("install")} data-testid="cli-command-install">
              {t("localApiSurfaces.cliInstall")}
            </Button>
          ) : null}
          {canRemove ? (
            <Button size="sm" variant="outline" disabled={busy} onClick={() => void run("remove")} data-testid="cli-command-remove">
              {t("localApiSurfaces.cliRemove")}
            </Button>
          ) : null}
        </div>
      </div>
      <span className="text-micro text-muted-foreground">{t("localApiSurfaces.cliHint")}</span>
      <span className="text-micro text-foreground" data-testid="cli-command-state">{stateText(status, t)}</span>
      {status.pathLine !== undefined && status.state === "installed" ? (
        <>
          <span className="text-micro text-muted-foreground" data-testid="cli-command-path-hint">{t("localApiSurfaces.cliPathLineHint")}</span>
          <code className="select-all break-all rounded bg-muted px-2 py-1 text-micro" data-testid="cli-command-path-line">
            {status.pathLine}
          </code>
        </>
      ) : null}
      {changed ? (
        <span className="text-micro text-muted-foreground" data-testid="cli-command-new-terminal">
          {t("localApiSurfaces.cliNewTerminal")}
        </span>
      ) : null}
      {owned ? (
        <span className="text-micro text-muted-foreground" data-testid="cli-command-uninstall-note">
          {t("localApiSurfaces.cliUninstallNote")}
        </span>
      ) : null}
      {error !== null ? (
        <p role="alert" className="text-micro ave-mark-destructive" data-testid="cli-command-error">{error}</p>
      ) : null}
    </div>
  );
}
