import { useMemo } from "react";
import { Badge } from "../../../../components/ui/badge.js";
import { Button } from "../../../../components/ui/button.js";
import { useTranslation } from "../../../../i18n/react.js";
import type { HookTrustRow } from "../../types.js";
import type { HookTrustReviewRequest } from "../../../../shared/hook-trust-review.js";
import { revealHiddenCharacters } from "../../../../shared/display-safe-text.js";
import { buildFileDiffView, type FileDiffView } from "../../../../shared/line-diff.js";
import { hookEventLabel } from "../../utils/hook-event-label.js";
import { FileDiffRows } from "../FileEditDiff.js";
import { HookProgramMissing } from "./HookProgramMissing.js";

const SOURCE_KEYS = {
  user: "permissionsTab.hookSourceUser",
  system: "permissionsTab.hookSourceSystem",
  project: "permissionsTab.hookSourceProject",
  managed: "permissionsTab.hookSourceManaged",
  plugin: "permissionsTab.hookSourcePlugin",
} as const;

const STATE_KEYS = {
  new: "permissionsTab.hookStateNew",
  changed: "permissionsTab.hookStateChanged",
  trusted: "permissionsTab.hookStateTrusted",
  managed: "permissionsTab.hookStateManaged",
  disabled: "permissionsTab.hookStateDisabled",
  removed: "permissionsTab.hookStateRemoved",
  unconfirmed: "permissionsTab.hookStateUnconfirmed",
} as const;

/** What cannot be used says so itself; nothing of it can be trusted. */
const unusableKey = (row: HookTrustRow) => row.aside === "list" ? "permissionsTab.hookListUnreadable"
  : row.aside === "folder" ? "permissionsTab.hookFolderUnreadable" : "permissionsTab.hookFileUnreadable";

type HookChange = NonNullable<HookTrustRow["change"]>;

const OMITTED_KEYS = {
  "too-large": "permissionsTab.hookChangeTooLarge",
  "not-text": "permissionsTab.hookChangeNotText",
  unreadable: "permissionsTab.hookChangeUnreadable",
} as const;

/** The rows of a hook file's text are read for a decision: no character in them may be invisible or reorder the line. */
function safeView(before: string, after: string): FileDiffView {
  const view = buildFileDiffView(before, after);
  return { ...view, hunks: view.hunks.map((hunk) => ({ ...hunk, rows: hunk.rows.map((row) => ({ ...row, text: revealHiddenCharacters(row.text, { lineBreaks: false }) })) })) };
}

function HookChangeFile({ file, compared }: { file: HookChange["files"][number]; compared: boolean }) {
  const { t } = useTranslation();
  const view = useMemo(() => file.omitted || !compared ? null : safeView(file.before ?? "", file.after ?? ""), [file, compared]);
  const state = file.omitted ? `${t(OMITTED_KEYS[file.omitted])}${file.omittedChanged ? ` · ${t("permissionsTab.hookChangeFileChanged")}` : ""}`
    : !compared ? null
      : file.before === undefined ? t("permissionsTab.hookChangeFileAdded")
        : file.after === undefined ? t("permissionsTab.hookChangeFileRemoved")
          : file.hiddenChanged ? t("permissionsTab.hookChangeHiddenAddress")
            : view && view.added === 0 && view.removed === 0 ? t("permissionsTab.hookChangeFileSame") : null;
  const present = file.after ?? "";
  return (
    <div className="min-w-0 overflow-hidden rounded-md border border-border bg-background" data-testid="hook-change-file" data-added={view?.added} data-removed={view?.removed}>
      <div className="flex min-w-0 items-center gap-2 border-b border-border bg-muted/(--opacity-muted) px-3 py-1 text-tiny">
        <span className="min-w-0 flex-1 truncate font-mono" title={file.name}>{revealHiddenCharacters(file.name, { lineBreaks: true })}</span>
        {state !== null && <span className="shrink-0 text-muted-foreground">{state}</span>}
      </div>
      {/* The text has a highest height and scrolls inside: the buttons below it keep their place. */}
      {view && (view.added > 0 || view.removed > 0) && (
        <div className="max-h-64 overflow-y-auto font-mono text-micro leading-[1.55]"><FileDiffRows view={view} numbered={false} /></div>
      )}
      {/* Without a kept text the present text stands whole. */}
      {!compared && !file.omitted && present !== "" && (
        <pre className="max-h-64 overflow-y-auto whitespace-pre-wrap break-all px-3 py-1 font-mono text-micro leading-[1.55]">{revealHiddenCharacters(present, { lineBreaks: false })}</pre>
      )}
    </div>
  );
}

/** What changed in a hook since the person accepted it: each of its files, then and now. */
function HookChangeView({ change }: { change: HookChange }) {
  const { t } = useTranslation();
  return (
    <div className="space-y-2" data-testid="hook-change" data-compared={change.compared}>
      {!change.compared && <p className="text-muted-foreground">{t("permissionsTab.hookChangeNotKept")}</p>}
      {change.files.map((file) => <HookChangeFile key={file.name} file={file} compared={change.compared} />)}
    </div>
  );
}

/** The text of a hook that was never accepted, closed until the person asks for it: the row keeps its height, and the text scrolls inside. */
function HookContent({ files }: { files: NonNullable<HookTrustRow["content"]> }) {
  const { t } = useTranslation();
  return (
    <details data-testid="hook-content">
      <summary className="w-fit cursor-pointer rounded-sm text-muted-foreground">{t("permissionsTab.hookShowContent")}</summary>
      <div className="space-y-2 pt-2">
        {files.map((file) => <HookChangeFile key={file.name} compared={false}
          file={{ name: file.name, ...(file.text !== undefined ? { after: file.text } : {}), ...(file.omitted ? { omitted: file.omitted } : {}) }} />)}
      </div>
    </details>
  );
}

/**
 * One hook as the person reviews it: its name, when it runs, what it runs, where it comes from and its state; for a changed
 * hook what changed; and the buttons that say what happens. Stands in the settings list, and anywhere else one hook is confirmed.
 */
export function HookReviewRow({ row, busy, listUnreadable, onReview }: {
  row: HookTrustRow;
  busy: boolean;
  /** The list of accepted hooks cannot be read, so nothing can be accepted into it. */
  listUnreadable: boolean;
  onReview: (row: HookTrustRow, action: HookTrustReviewRequest["action"]) => void;
}) {
  const { t } = useTranslation();
  const managed = row.hookSource === "managed" || row.state === "managed";
  const source = row.hookSource ?? "user";
  const unusable = row.aside !== undefined || row.unusable === true;
  // An untrusted project's hook runs nothing, a changed one says below what it refuses, and a managed one has no switch.
  const inUse = row.projectTrusted !== false && row.state === "trusted";
  const changed = row.state === "changed" || row.hashState === "changed";
  return (
    <li data-testid="hook-trust-row" data-state={row.state} className="space-y-2 rounded border p-3 [overflow-wrap:anywhere]">
      <div className="flex items-start justify-between gap-2">
        <p className="min-w-0 font-mono text-micro">{row.fileName}</p>
        {!unusable && (
          <Badge variant="outline" className="shrink-0 whitespace-nowrap" data-testid="hook-trust-state">
            {t(STATE_KEYS[row.state])}{row.hashState && row.hashState !== row.state ? ` · ${t(STATE_KEYS[row.hashState])}` : ""}
          </Badge>
        )}
      </div>
      {unusable && <p data-testid="hook-trust-state">{t(unusableKey(row))}</p>}
      {row.state === "unconfirmed" && !unusable && <p className="text-muted-foreground">{t("permissionsTab.hookUnconfirmedNote")}</p>}
      {!row.aside && (
        <dl className="grid grid-cols-[auto_minmax(0,1fr)] gap-x-3 gap-y-1">
          {row.entries ? row.entries.map((entry) => (
            <div key={entry.id ?? `${entry.event}:${entry.matcher ?? ""}:${entry.command}`} className="contents" data-testid="hook-trust-entry">
              <dt className="whitespace-nowrap text-muted-foreground">{t("permissionsTab.hookRowWhen")}</dt>
              <dd>{hookEventLabel(t, entry.event)}{entry.matcher ? ` (${entry.matcher})` : ""}</dd>
              <dt className="whitespace-nowrap text-muted-foreground">{t("permissionsTab.hookRowRuns")}</dt>
              <dd className="font-mono text-micro">{entry.command}</dd>
              <HookProgramMissing missing={entry.missing} inUse={inUse} />
            </div>
          )) : (
            <>
              <dt className="whitespace-nowrap text-muted-foreground">{t("permissionsTab.hookRowWhen")}</dt>
              <dd>{hookEventLabel(t, row.hookType)}</dd>
              <HookProgramMissing missing={row.missing} inUse={inUse} />
            </>
          )}
          <dt className="whitespace-nowrap text-muted-foreground">{t("permissionsTab.hookRowSource")}</dt>
          <dd>
            {t(SOURCE_KEYS[source])}
            {source === "project" && row.sourceId && <> · <span data-testid="hook-trust-project-identity" className="font-mono text-micro">{row.sourceId}</span></>}
          </dd>
        </dl>
      )}
      {changed && !unusable && (
        <div className="space-y-2" data-testid="hook-trust-changed">
          {/* The host says whether the accepted hook judged calls: those are refused until it is confirmed. */}
          <p>{t(row.refusesCalls ? "permissionsTab.hookChangedBlocks" : "permissionsTab.hookChangedWaits")}</p>
          {row.change && <HookChangeView change={row.change} />}
        </div>
      )}
      {row.content && !changed && !unusable && <HookContent files={row.content} />}
      {!row.aside && row.hookSource === "project" && row.projectTrusted === false && (
        <div className="space-y-2">
          <p className="text-muted-foreground">{t("permissionsTab.hookProjectUntrusted")}</p>
          <Button variant="outline" disabled={busy} data-testid="hook-trust-project"
            onClick={() => onReview(row, "trust-project")}>{t("permissionsTab.hookTrustProject")}</Button>
        </div>
      )}
      {managed ? <p className="text-muted-foreground">{t("permissionsTab.hookReviewManaged")}</p> : row.aside ? (
        <Button variant="outline" disabled={busy} data-testid="hook-trust-set-aside" onClick={() => onReview(row, "set-aside")}>
          {t("permissionsTab.hookReviewSetAside")}
        </Button>
      ) : (
        <div className="flex flex-wrap gap-2">
          {row.state !== "trusted" && row.state !== "removed" && !row.unusable && (
            <Button disabled={busy || listUnreadable || row.projectTrusted === false} data-testid="hook-trust-accept" onClick={() => onReview(row, "accept")}>
              {t("permissionsTab.hookReviewTrust")}
            </Button>
          )}
          {row.state !== "disabled" && row.state !== "removed" && (
            <Button variant="outline" disabled={busy} data-testid="hook-trust-disable" onClick={() => onReview(row, "disable")}>
              {t("permissionsTab.hookReviewDisable")}
            </Button>
          )}
        </div>
      )}
    </li>
  );
}
