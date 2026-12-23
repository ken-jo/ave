import { useContext, useState } from "react";
import { useTranslation } from "../../../i18n/react.js";
import { choiceOfRow, ConversationModelContext } from "../hooks/use-conversation-model.js";
import { useChatModelCatalog } from "../hooks/use-model-catalog.js";
import type { AppSettings } from "../types.js";
import { ModelPickerList } from "./ModelPickerList.js";
import { OrchestratorSetup } from "./OrchestratorSetup.js";

const AUTO_VALUE = "auto::";

/** The composer's model list: a pick takes effect at once. Its opener keeps the pending pick and the refusal, which outlive the card. */
export function ModelPickerCard({ settings, pendingValue, refusal, onPick, onRefusal, onPicked, onOpenProvider }: {
  settings: AppSettings;
  pendingValue: string | null;
  refusal: string | null;
  /** `save` answers null once the pick took, else the reason to show. */
  onPick: (picked: string, save: () => Promise<string | null>) => void;
  onRefusal: (reason: string | null) => void;
  /** The user confirmed the model already in use. */
  onPicked: () => void;
  onOpenProvider: () => void;
}) {
  const { options, tabs, value: settingsValue, pinned, pick, togglePin } = useChatModelCatalog(settings);
  const conversation = useContext(ConversationModelContext);
  const view = conversation?.view;
  const value = view?.automatic ? AUTO_VALUE : conversation?.value ?? settingsValue;
  const { t } = useTranslation();
  const [settingUp, setSettingUp] = useState(false);
  if (settingUp) return <OrchestratorSetup settings={settings} onOpenProvider={onOpenProvider} onBack={() => setSettingUp(false)} onDone={onPicked} />;
  return (
    <>
      <ModelPickerList
        options={options}
        tabs={tabs}
        value={value}
        pinned={pinned}
        pendingValue={pendingValue}
        {...(view ? { leadingOption: {
          value: AUTO_VALUE,
          label: t("modelPick.auto"),
          detail: view.auto === "setup" ? t("modelPick.autoSetUp") : t("modelPick.autoDetail", { easy: view.easy ?? "", hard: view.hard }),
          ...(view.auto === "new-conversations" ? { blocked: t("modelPick.autoNewConversations") } : {}),
        } } : {})}
        onPick={(picked) => {
          const choice = view?.picksHere ? choiceOfRow(picked) : null;
          if (picked === value) onPicked();
          else if (picked === AUTO_VALUE && view?.auto === "setup") setSettingUp(true);
          else if (picked === AUTO_VALUE && conversation) onPick(picked, () => conversation.choose({ kind: "auto" }));
          else onPick(picked, () => conversation && choice ? conversation.choose(choice) : pick(picked));
        }}
        onTogglePin={(option) => {
          onRefusal(null);
          void togglePin(option).then((refused) => { if (refused !== null) onRefusal(refused); });
        }}
        onOpenProvider={onOpenProvider}
      />
      {view?.picksHere && view.auto === "setup" ? (
        <p className="shrink-0 border-t border-border/(--opacity-medium) px-3 py-2 text-caption text-muted-foreground" data-testid="model-picker-scope">
          {t("modelPick.newChats")}
        </p>
      ) : null}
      {refusal === null ? null : (
        <p role="alert" className="shrink-0 border-t border-border/(--opacity-medium) px-3 py-2 text-body-sm text-destructive" data-testid="model-quick-picker-refusal">
          {refusal}
        </p>
      )}
    </>
  );
}
