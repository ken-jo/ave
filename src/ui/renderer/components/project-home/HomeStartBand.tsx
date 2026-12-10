import { useRef, useState, type FormEvent } from "react";
import { MessageSquareText } from "lucide-react";
import { Button } from "../../../../components/ui/button.js";
import { Input } from "../../../../components/ui/input.js";
import { useTranslation } from "../../../../i18n/react.js";
import { formatRelativeSessionTime } from "../../../../shared/format-time.js";
import { approvalAge } from "../work-approvals/WorkApprovalStack.js";
import { awayTotal } from "./away-summary.js";
import { startChipKey, type StartChip } from "./start-chips.js";

type Translate = ReturnType<typeof useTranslation>["t"];

/** A chip's prompt (what it puts in the input) and its reason (why it is offered), in the user's language. */
function startChipText(chip: StartChip, t: Translate, now: number): { prompt: string; reason: string } {
  switch (chip.kind) {
    case "routine-failing":
      return {
        prompt: t("projectHome.chipRoutineFailingPrompt", { title: chip.title }),
        reason: chip.streak > 1 ? t("projectHome.chipRoutineFailingReason", { count: chip.streak }) : t("projectHome.chipRoutineFailedReason"),
      };
    case "approvals": {
      const age = approvalAge(chip.oldestArrivedAt, now);
      return {
        prompt: t("projectHome.chipApprovalsPrompt", { count: chip.count }),
        reason: age === null ? t("projectHome.chipApprovalsCountReason", { count: chip.count }) : t("projectHome.chipApprovalsOldestReason", { age }),
      };
    }
    case "away":
      return { prompt: t("projectHome.chipAwayPrompt"), reason: t("projectHome.chipAwayReason", { count: awayTotal(chip.summary) }) };
    case "latest-chat":
      return {
        prompt: t("projectHome.chipLatestChatPrompt", { title: chip.title }),
        reason: t("projectHome.chipLatestChatReason", { when: formatRelativeSessionTime(chip.modifiedAt, t) }),
      };
  }
}

/**
 * The home's start band: an input that opens a new chat in the project with what was typed in its composer (the same new-chat
 * path as 새 대화; nothing is sent until the user sends it there), and the recommended starts under it. A chip fills the input
 * and never sends, except the latest-chat chip: it reopens that chat and offers a draft to its own composer (a new chat would know
 * nothing of it); a draft the user left there is kept as it is. With no chips the band is the input alone.
 */
export function HomeStartBand({ chips, inDefaultProject, now, onStart, onContinueChat }: {
  chips: readonly StartChip[];
  /** The all-projects home starts its chats in the default project, and says so. */
  inDefaultProject: boolean;
  now: number;
  /** Opens the new chat with the text; resolves whether the chat opened, so a refused start keeps the text. */
  onStart: (text: string) => Promise<boolean>;
  /** Reopens a chat with the text in its composer, unsent. */
  onContinueChat: (sessionId: string, draft: string) => void;
}) {
  const { t } = useTranslation();
  const [draft, setDraft] = useState("");
  const [starting, setStarting] = useState(false);
  const input = useRef<HTMLInputElement>(null);
  const submit = async (event: FormEvent) => {
    event.preventDefault();
    const text = draft.trim();
    if (!text || starting) return;
    setStarting(true);
    try {
      if (await onStart(text)) setDraft("");
    } finally {
      setStarting(false);
    }
  };
  return (
    <section aria-labelledby="home-start-title" className="flex min-w-0 flex-col gap-3" data-testid="home-start">
      <h3 id="home-start-title" className="text-body-sm font-semibold">{t("projectHome.startTitle")}</h3>
      <form data-new-chat-launcher="" className="flex min-w-0 flex-wrap items-center gap-2" onSubmit={(event) => { void submit(event); }}>
        <Input
          ref={input}
          value={draft}
          onChange={(event) => setDraft(event.target.value)}
          placeholder={t("projectHome.startPlaceholder")}
          aria-label={t(inDefaultProject ? "projectHome.startInputLabelDefault" : "projectHome.startInputLabel")}
          className="min-w-0 flex-[1_1_12rem]"
          data-testid="home-start-input"
        />
        <Button type="submit" size="sm" disabled={!draft.trim() || starting} data-testid="home-start-submit">
          <MessageSquareText className="h-4 w-4" aria-hidden="true" />
          {t("projectHome.startSubmit")}
        </Button>
      </form>
      {chips.length > 0 ? (
        <ul aria-label={t("projectHome.startChipsLabel")} className="flex min-w-0 flex-wrap gap-2" data-testid="home-start-chips">
          {chips.map((chip) => {
            const { prompt, reason } = startChipText(chip, t, now);
            return (
              <li key={startChipKey(chip)} className="min-w-0 max-w-full">
                {/* A chip is a ghost button (docs/DESIGN.md, Depth: flat until hovered, then the raise) with the base hairline at
                    rest, as the recent chats are; its reason is part of its name. */}
                <Button
                  type="button"
                  variant="ghost"
                  size="sm"
                  className="h-auto min-h-8 max-w-full min-w-0 flex-wrap justify-start gap-x-2 gap-y-0 border border-border py-1 text-left whitespace-normal hover:border-transparent"
                  onClick={() => {
                    if (chip.kind === "latest-chat") {
                      onContinueChat(chip.sessionId, t("projectHome.chipLatestChatDraft"));
                      return;
                    }
                    setDraft(prompt);
                    input.current?.focus();
                  }}
                  data-testid="home-start-chip"
                  data-chip={chip.kind}
                >
                  <span className="min-w-0 break-words">{prompt}</span>
                  <span className="text-micro text-muted-foreground">{reason}</span>
                </Button>
              </li>
            );
          })}
        </ul>
      ) : null}
    </section>
  );
}
