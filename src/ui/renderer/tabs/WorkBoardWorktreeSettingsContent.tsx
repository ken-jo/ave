import { useEffect, useState, type ReactNode } from "react";
import { useTranslation } from "../../../i18n/react.js";
import { getApi } from "../api-client.js";
import { SettingsSection } from "../components/PageShell.js";
import { SettingsTextField } from "../components/SettingsTextField.js";
import { useNotifySaved } from "../context/SavedToastContext.js";

export type WorktreeSeedKey = "worktreeIncludeFiles" | "worktreeSymlinkFolders";
export type WorktreeSeedLists = Readonly<Record<WorktreeSeedKey, readonly string[]>>;

/** Git ignore patterns keep their leading and trailing whitespace and their `!` / `\` escapes: a line holding only a tab or a
 * non-breaking space names a file. So only empty lines are dropped, after the `\r` a CRLF line break leaves. */
function patternsOf(text: string): string[] {
  return text.split("\n").map((line) => (line.endsWith("\r") ? line.slice(0, -1) : line)).filter((line) => line !== "");
}

function normalizePatterns(text: string): string {
  return patternsOf(text).join("\n");
}

function isPatternList(value: unknown): value is string[] {
  return Array.isArray(value) && value.every((pattern) => typeof pattern === "string");
}

/** Read both lists from a settings read. Main normalizes an absent list to an empty array and reports a malformed saved list as null;
 * either a null or anything else that is not a string array is what the section reports as unreadable. */
export function worktreeSeedListsOf(features: { readonly worktreeIncludeFiles?: unknown; readonly worktreeSymlinkFolders?: unknown } | undefined): WorktreeSeedLists | "invalid" {
  const include = features?.worktreeIncludeFiles;
  const symlink = features?.worktreeSymlinkFolders;
  return isPatternList(include) && isPatternList(symlink)
    ? { worktreeIncludeFiles: include, worktreeSymlinkFolders: symlink }
    : "invalid";
}

const FIELDS: readonly { key: WorktreeSeedKey; id: string; label: string; help: string; placeholder: string }[] = [
  {
    key: "worktreeIncludeFiles",
    id: "work-board-worktree-include-files",
    label: "workBoard.worktreeIncludeFilesLabel",
    help: "workBoard.worktreeIncludeFilesHelp",
    placeholder: ".env.local\nconfig/*.local.json",
  },
  {
    key: "worktreeSymlinkFolders",
    id: "work-board-worktree-symlink-folders",
    label: "workBoard.worktreeSymlinkFoldersLabel",
    help: "workBoard.worktreeSymlinkFoldersHelp",
    placeholder: "node_modules/",
  },
];

/** Which ignored files a workflow stage's git worktree starts with: patterns copied in, and folders linked in. The permissions tab
 * reads both lists with its other settings and passes them here, with its own pending/failed notice for that read. */
export function WorkBoardWorktreeSettingsContent({
  stored,
  loadNotice,
}: {
  /** The stored lists once the tab's settings read arrived; null before; "invalid" when the read held no valid lists. */
  stored: WorktreeSeedLists | "invalid" | null;
  /** The tab's pending or failed notice for its settings read; null once it is ready. */
  loadNotice: ReactNode;
}) {
  const { t } = useTranslation();
  const notifySaved = useNotifySaved();
  const [lists, setLists] = useState<WorktreeSeedLists | null>(stored === "invalid" ? null : stored);
  const [saving, setSaving] = useState<WorktreeSeedKey | null>(null);
  const [failed, setFailed] = useState<WorktreeSeedKey | null>(null);

  useEffect(() => {
    setLists(stored === "invalid" ? null : stored);
  }, [stored]);
  // The render on which a read lands still holds the previous lists; the read is what is on disk.
  const shown = lists ?? (stored === "invalid" ? null : stored);

  const save = async (key: WorktreeSeedKey, text: string) => {
    const next = patternsOf(text);
    setSaving(key);
    setFailed(null);
    try {
      const result = await getApi().updateSettings({
        features: key === "worktreeIncludeFiles" ? { worktreeIncludeFiles: next } : { worktreeSymlinkFolders: next },
      });
      if ("ok" in result && result.ok === false) throw new Error("Worktree seed patterns were not saved");
      const saved: unknown = "features" in result ? result.features?.[key] : undefined;
      if (!isPatternList(saved) || saved.length !== next.length || saved.some((pattern, index) => pattern !== next[index])) {
        throw new Error("Worktree seed patterns response is invalid");
      }
      setLists((current) => (current === null ? current : { ...current, [key]: saved }));
      notifySaved();
    } catch {
      setFailed(key);
    } finally {
      setSaving(null);
    }
  };

  return (
    <SettingsSection
      data-settings-section="permissions-work-board-worktrees"
      title={t("workBoard.worktreeSeedTitle")}
      description={t("workBoard.worktreeSeedDescription")}
    >
      {loadNotice ?? (stored === "invalid" ? (
        <p role="alert" data-testid="work-board-worktree-seed-invalid" className="text-body-sm ave-mark-destructive">
          {t("workBoard.worktreeSeedReadInvalid")}
        </p>
      ) : shown === null ? null : (
        <div className="space-y-4">
          {FIELDS.map((field) => (
            <div key={field.key} data-setting-id={`features.${field.key}`}>
              <SettingsTextField
                id={field.id}
                label={t(field.label)}
                help={t(field.help)}
                value={shown[field.key].join("\n")}
                normalize={normalizePatterns}
                onCommit={(text) => { void save(field.key, text); }}
                disabled={saving !== null}
                placeholder={field.placeholder}
                multiline
              >
                {field.key === "worktreeIncludeFiles" ? (
                  <p
                    role="note"
                    data-testid="work-board-worktree-include-caution"
                    className="rounded-md border border-warning-fill bg-warning-wash px-3 py-2 text-dense text-foreground [&>svg]:text-warning-fill"
                  >
                    {t("workBoard.worktreeIncludeFilesCaution")}
                  </p>
                ) : null}
                {failed === field.key ? (
                  <p role="alert" className="text-body-sm ave-mark-destructive">{t("workBoard.worktreeSeedSaveFailed")}</p>
                ) : null}
              </SettingsTextField>
            </div>
          ))}
        </div>
      ))}
    </SettingsSection>
  );
}
