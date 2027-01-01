import { useState } from "react";
import { Check, Copy, SquareTerminal } from "lucide-react";
import { Button } from "../../../components/ui/button.js";
import { useTranslation } from "../../../i18n/react.js";
import { useCopyFlash } from "../hooks/use-copy-flash.js";
import { requestTerminalAt, type InstallCommandPlace } from "../utils/app-shell-requests.js";

/** One command to copy. An install command, which has a place in a shared table, can also run in a new terminal tab. */
export function InstallCommandRow({ place, command, testIdPrefix, onRun }: {
  place?: InstallCommandPlace;
  command: string;
  testIdPrefix: string;
  /** A terminal opened with the command. */
  onRun?: () => void;
}) {
  const { t } = useTranslation();
  const { copied, copy } = useCopyFlash();
  const [openFailed, setOpenFailed] = useState(false);
  return (
    <div className="flex flex-wrap items-center gap-1.5">
      <code className="min-w-0 flex-[1_1_16rem] select-all break-all rounded bg-background px-2 py-1 font-mono text-foreground">
        {command}
      </code>
      <div className="flex gap-1.5">
        <Button
          type="button"
          size="sm"
          variant="outline"
          className="h-7 gap-1.5 text-micro"
          aria-label={t(copied ? "subscriptionProvidersSection.commandCopiedLabel" : "subscriptionProvidersSection.copyCommandLabel", { command })}
          onClick={() => copy(command)}
          data-testid={`${testIdPrefix}:copy-command:${place?.commandIndex ?? 0}`}
        >
          {copied ? <Check className="size-3" aria-hidden={true} /> : <Copy className="size-3" aria-hidden={true} />}
          {t(copied ? "subscriptionProvidersSection.commandCopied" : "subscriptionProvidersSection.copyCommand")}
        </Button>
        {place ? <Button
          type="button"
          size="sm"
          variant="outline"
          className="h-7 gap-1.5 text-micro"
          aria-label={t("subscriptionProvidersSection.runInTerminalLabel", { command })}
          onClick={(event) => {
            // The press is the user's whole confirmation, so only a real one counts, and a double-click counts once (a key press has detail 0).
            if (!event.nativeEvent.isTrusted || event.detail > 1) return;
            const opened = requestTerminalAt({ installCommand: place });
            setOpenFailed(!opened);
            if (opened) onRun?.();
          }}
          data-testid={`${testIdPrefix}:run-command:${place.commandIndex}`}
        >
          <SquareTerminal className="size-3" aria-hidden={true} />
          {t("subscriptionProvidersSection.runInTerminal")}
        </Button> : null}
      </div>
      {openFailed ? <p role="alert" className="basis-full ave-mark-destructive">{t("folderView.openTerminalFailed")}</p> : null}
    </div>
  );
}
