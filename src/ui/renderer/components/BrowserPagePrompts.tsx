/**
 * The question a page is waiting on, drawn in the tab's own panel under its address row and titled with the origin main
 * computed. One question at a time, oldest first; nothing the page supplied is rendered as markup.
 */
import { useState } from "react";
import { Button } from "../../../components/ui/button.js";
import { Input } from "../../../components/ui/input.js";
import { useOnboardingBlocker } from "../../../components/ui/modal-presence.js";
import { useTranslation } from "../../../i18n/react.js";
import { BROWSER_CREDENTIAL_LIMIT, type BrowserPagePrompt } from "../../../shared/browser-workspace.js";
import { answerBrowserPagePrompt, useBrowserPageStatus } from "../preview/browser-page-status.js";

function PermissionPrompt({ tabId, prompt }: { tabId: string; prompt: Extract<BrowserPagePrompt, { kind: "permission" }> }) {
  const { t } = useTranslation();
  const answer = (choice: "allow-once" | "block" | "always-block") => answerBrowserPagePrompt(tabId, prompt.id, { kind: "permission", choice });
  return (
    <>
      <p className="min-w-0 flex-1 text-micro">
        <span className="break-all font-medium" data-testid="browser-page-prompt-origin">{prompt.origin}</span>{" "}
        {t("browserPagePrompt.permission.wants", { permissions: prompt.permissions.map((permission) => t(`browserWorkspace.permission.${permission}`)).join(", ") })}
      </p>
      <div className="flex shrink-0 flex-wrap gap-1">
        <Button type="button" size="sm" variant="outline" className="h-7 text-micro" onClick={() => answer("allow-once")} data-testid="browser-page-prompt-allow-once">
          {t("browserWorkspace.permissionPrompt.allowOnce")}
        </Button>
        <Button type="button" size="sm" variant="outline" className="h-7 text-micro" onClick={() => answer("block")} data-testid="browser-page-prompt-block">
          {t("browserWorkspace.permissionPrompt.block")}
        </Button>
        <Button type="button" size="sm" variant="outline" className="h-7 text-micro" onClick={() => answer("always-block")} data-testid="browser-page-prompt-always-block">
          {t("browserPagePrompt.permission.alwaysBlock")}
        </Button>
      </div>
    </>
  );
}

function LeavePrompt({ tabId, prompt }: { tabId: string; prompt: Extract<BrowserPagePrompt, { kind: "leave" }> }) {
  const { t } = useTranslation();
  const answer = (leave: boolean) => answerBrowserPagePrompt(tabId, prompt.id, { kind: "leave", leave });
  return (
    <>
      <p className="min-w-0 flex-1 text-micro">
        <span className="break-all font-medium" data-testid="browser-page-prompt-origin">{prompt.origin}</span>{" "}
        {t("browserPagePrompt.leave.message")}
      </p>
      <div className="flex shrink-0 flex-wrap gap-1">
        <Button type="button" size="sm" variant="outline" className="h-7 text-micro" onClick={() => answer(true)} data-testid="browser-page-prompt-leave">
          {t("browserPagePrompt.leave.leave")}
        </Button>
        <Button type="button" size="sm" variant="outline" className="h-7 text-micro" onClick={() => answer(false)} data-testid="browser-page-prompt-stay">
          {t("browserPagePrompt.leave.stay")}
        </Button>
      </div>
    </>
  );
}

function ExternalPrompt({ tabId, prompt }: { tabId: string; prompt: Extract<BrowserPagePrompt, { kind: "external" }> }) {
  const { t } = useTranslation();
  const answer = (open: boolean) => answerBrowserPagePrompt(tabId, prompt.id, { kind: "external", open });
  return (
    <>
      <p className="min-w-0 flex-1 text-micro">
        <span className="break-all font-medium" data-testid="browser-page-prompt-origin">{prompt.origin}</span>{" "}
        {prompt.openable
          ? t(prompt.scheme === "mailto" ? "browserPagePrompt.external.mail" : "browserPagePrompt.external.phone")
          : t("browserPagePrompt.external.unsupported", { scheme: prompt.scheme })}
        {prompt.openable && prompt.target ? <span className="break-all font-mono" data-testid="browser-page-prompt-target"> {prompt.target}</span> : null}
      </p>
      <div className="flex shrink-0 flex-wrap gap-1">
        {prompt.openable ? (
          <Button type="button" size="sm" variant="outline" className="h-7 text-micro" onClick={() => answer(true)} data-testid="browser-page-prompt-open">
            {t("browserPagePrompt.external.open")}
          </Button>
        ) : null}
        <Button type="button" size="sm" variant="outline" className="h-7 text-micro" onClick={() => answer(false)} data-testid="browser-page-prompt-dismiss">
          {t(prompt.openable ? "browserPagePrompt.external.cancel" : "browserPagePrompt.external.dismiss")}
        </Button>
      </div>
    </>
  );
}

function DialogPrompt({ tabId, prompt }: { tabId: string; prompt: Extract<BrowserPagePrompt, { kind: "dialog" }> }) {
  const { t } = useTranslation();
  const answer = (accept: boolean, block = false) => answerBrowserPagePrompt(tabId, prompt.id, { kind: "dialog", accept, block });
  return (
    <form className="flex min-w-0 flex-1 flex-wrap items-center gap-2" data-testid="browser-page-prompt-dialog" data-dialog={prompt.dialog}
      onSubmit={(event) => { event.preventDefault(); answer(true); }}>
      <p className="min-w-0 basis-full text-micro">
        <span className="break-all font-medium" data-testid="browser-page-prompt-origin">{prompt.origin}</span>{" "}
        {t("browserPagePrompt.dialog.says")}
      </p>
      <p className="max-h-32 min-w-0 basis-full overflow-auto whitespace-pre-wrap break-words text-micro" data-testid="browser-page-prompt-message">{prompt.message}</p>
      <div className="flex shrink-0 flex-wrap gap-1">
        <Button type="submit" size="sm" variant="outline" className="h-7 text-micro" data-testid="browser-page-prompt-ok">{t("browserPagePrompt.dialog.ok")}</Button>
        {prompt.dialog === "alert" ? null : (
          <Button type="button" size="sm" variant="outline" className="h-7 text-micro" onClick={() => answer(false)} data-testid="browser-page-prompt-cancel">{t("browserPagePrompt.external.cancel")}</Button>
        )}
        {prompt.canBlock ? (
          <Button type="button" size="sm" variant="outline" className="h-7 text-micro" onClick={() => answer(false, true)} data-testid="browser-page-prompt-block-dialogs">{t("browserPagePrompt.dialog.block")}</Button>
        ) : null}
      </div>
    </form>
  );
}

function DownloadBlockedPrompt({ tabId, prompt }: { tabId: string; prompt: Extract<BrowserPagePrompt, { kind: "downloadBlocked" }> }) {
  const { t } = useTranslation();
  const answer = (allow: boolean) => answerBrowserPagePrompt(tabId, prompt.id, { kind: "downloadBlocked", allow });
  return (
    <>
      <p className="min-w-0 flex-1 text-micro">
        <span className="break-all font-medium" data-testid="browser-page-prompt-origin">{prompt.origin}</span>{" "}
        {t(`browserPagePrompt.downloadBlocked.${prompt.reason}`)}
        {prompt.name ? <span className="break-all font-mono" data-testid="browser-page-prompt-target"> {prompt.name}</span> : null}
      </p>
      <div className="flex shrink-0 flex-wrap gap-1">
        {prompt.reason === "rate" ? (
          <Button type="button" size="sm" variant="outline" className="h-7 text-micro" onClick={() => answer(true)} data-testid="browser-page-prompt-allow-downloads">
            {t("browserPagePrompt.downloadBlocked.allow")}
          </Button>
        ) : null}
        <Button type="button" size="sm" variant="outline" className="h-7 text-micro" onClick={() => answer(false)} data-testid="browser-page-prompt-dismiss">
          {t("browserPagePrompt.external.dismiss")}
        </Button>
      </div>
    </>
  );
}

function SignInPrompt({ tabId, prompt }: { tabId: string; prompt: Extract<BrowserPagePrompt, { kind: "signIn" }> }) {
  const { t } = useTranslation();
  const [username, setUsername] = useState("");
  const [password, setPassword] = useState("");
  const answer = (credentials: { username: string; password: string } | null) => answerBrowserPagePrompt(tabId, prompt.id, { kind: "signIn", credentials });
  return (
    <form className="flex min-w-0 flex-1 flex-wrap items-center gap-2" data-testid="browser-page-prompt-sign-in"
      onSubmit={(event) => { event.preventDefault(); answer({ username, password }); }}>
      <p className="min-w-0 basis-full text-micro">
        <span className="break-all font-medium" data-testid="browser-page-prompt-origin">{prompt.origin}</span>{" "}
        {t("browserPagePrompt.signIn.message")}
        {prompt.realm ? <span className="break-all text-muted-foreground" data-testid="browser-page-prompt-realm"> {t("browserPagePrompt.signIn.realm", { realm: prompt.realm })}</span> : null}
      </p>
      <Input className="h-7 min-w-0 flex-1 text-micro" value={username} onChange={(event) => setUsername(event.target.value)} maxLength={BROWSER_CREDENTIAL_LIMIT}
        autoComplete="off" spellCheck={false} aria-label={t("browserPagePrompt.signIn.username")} placeholder={t("browserPagePrompt.signIn.username")} data-testid="browser-page-prompt-username" />
      <Input className="h-7 min-w-0 flex-1 text-micro" type="password" value={password} onChange={(event) => setPassword(event.target.value)} maxLength={BROWSER_CREDENTIAL_LIMIT}
        autoComplete="off" aria-label={t("browserPagePrompt.signIn.password")} placeholder={t("browserPagePrompt.signIn.password")} data-testid="browser-page-prompt-password" />
      <div className="flex shrink-0 gap-1">
        <Button type="submit" size="sm" variant="outline" className="h-7 text-micro" data-testid="browser-page-prompt-sign-in-submit">{t("browserPagePrompt.signIn.submit")}</Button>
        <Button type="button" size="sm" variant="outline" className="h-7 text-micro" onClick={() => answer(null)} data-testid="browser-page-prompt-sign-in-cancel">{t("browserPagePrompt.external.cancel")}</Button>
      </div>
    </form>
  );
}

const PROMPT_TITLES = {
  permission: "browserWorkspace.permissionPrompt.title", leave: "browserPagePrompt.leave.title", external: "browserPagePrompt.external.title",
  signIn: "browserPagePrompt.signIn.title", dialog: "browserPagePrompt.dialog.title",
  downloadBlocked: "browserPagePrompt.downloadBlocked.title",
} as const;

export function BrowserPagePrompts({ tabId, visible }: { tabId: string; visible: boolean }) {
  const { t } = useTranslation();
  const prompt = useBrowserPageStatus(tabId)?.prompts[0];
  useOnboardingBlocker(visible && prompt !== undefined);
  if (!prompt) return null;
  return (
    <section role="alertdialog" aria-label={t(PROMPT_TITLES[prompt.kind])} data-native-page-chrome="background"
      className="flex shrink-0 flex-wrap items-center gap-2 border-b bg-muted/(--opacity-muted) px-3 py-2"
      data-testid="browser-page-prompt" data-kind={prompt.kind} data-tab-id={tabId}>
      {prompt.kind === "permission" ? <PermissionPrompt tabId={tabId} prompt={prompt} /> : null}
      {prompt.kind === "leave" ? <LeavePrompt tabId={tabId} prompt={prompt} /> : null}
      {prompt.kind === "dialog" ? <DialogPrompt key={prompt.id} tabId={tabId} prompt={prompt} /> : null}
      {prompt.kind === "downloadBlocked" ? <DownloadBlockedPrompt tabId={tabId} prompt={prompt} /> : null}
      {prompt.kind === "signIn" ? <SignInPrompt key={prompt.id} tabId={tabId} prompt={prompt} /> : null}
      {prompt.kind === "external" ? <ExternalPrompt tabId={tabId} prompt={prompt} /> : null}
    </section>
  );
}
