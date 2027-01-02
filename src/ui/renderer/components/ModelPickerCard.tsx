import { useContext, useState } from "react";
import { useTranslation } from "../../../i18n/react.js";
import { choiceOfRow, ConversationModelContext } from "../hooks/use-conversation-model.js";
import { useChatModelCatalog } from "../hooks/use-model-catalog.js";
import type { AppSettings } from "../types.js";
import { ModelPickerList } from "./ModelPickerList.js";
import { OrchestratorSetup } from "./OrchestratorSetup.js";

const AUTO_VALUE = "auto::";

/** The composer's model list: a pick takes effect at once. Its opener keeps the pending pick and the refusal, which outlive the card. */
export function ModelPickerCard({ settings, pendingValue, refusal, onPick, onRefusal, onPicked, onOpenProvider, onOpenSettings }: {
  settings: AppSettings;
  pendingValue: string | null;
  refusal: string | null;
  /** `save` answers null once the pick took, else the reason to show. */
  onPick: (picked: string, save: () => Promise<string | null>) => void;
  onRefusal: (reason: string | null) => void;
  /** The user confirmed the model already in use. */
  onPicked: () => void;
  onOpenProvider: () => void;
  /** Shows where the model of new chats is chosen. */
  onOpenSettings: () => void;
}) {
  const { options, tabs, value: settingsValue, pinned, pick, togglePin } = useChatModelCatalog(settings);
  const conversation = useContext(ConversationModelContext);
  const view = conversation?.view;
  const value = view?.automatic ? AUTO_VALUE : conversation?.value ?? settingsValue;
  const { t } = useTranslation();
  const noDefault = settings.activeChatModel?.kind === "none";
  // A plan that is signed out stays the person's choice.
  const planSignedOut = noDefault && settings.llm.activeChatRuntime?.kind === "subscription";
  // Settings name no model that can run, so the first one picked becomes that too.
  const needsDefault = noDefault && !planSignedOut;
  const pickHere = async (picked: string): Promise<string | null> => {
    const choice = choiceOfRow(picked);
    if (!conversation || !choice) return t("modelPicker.saveFailed");
    return (needsDefault ? await pick(picked) : null) ?? conversation.choose(choice);
  };
  const pickAuto = () => { if (conversation) onPick(AUTO_VALUE, () => conversation.choose({ kind: "auto" })); };
  const [settingUp, setSettingUp] = useState(false);
  if (settingUp) {
    // A model picked here before gives way: "Auto" was asked for in this chat.
    return <OrchestratorSetup settings={settings} onOpenProvider={onOpenProvider} onBack={() => setSettingUp(false)}
      onDone={view?.pick?.pinned && view.auto === "ready" ? pickAuto : onPicked} />;
  }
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
          if (picked === value) onPicked();
          else if (picked === AUTO_VALUE && view?.auto === "setup") setSettingUp(true);
          else if (picked === AUTO_VALUE) pickAuto();
          else onPick(picked, () => pickHere(picked));
        }}
        onTogglePin={(option) => {
          onRefusal(null);
          void togglePin(option).then((refused) => { if (refused !== null) onRefusal(refused); });
        }}
        onOpenProvider={onOpenProvider}
      />
      {view && (view.auto === "setup" || noDefault) ? (
        <p className="flex shrink-0 flex-wrap items-center gap-x-2 border-t border-border/(--opacity-medium) px-3 py-2 text-caption text-muted-foreground" data-testid="model-picker-scope">
          {needsDefault ? t("modelPick.newChatsToo") : (
            <>
              {t(planSignedOut ? "modelPick.planSignedOut" : "modelPick.newChats")}
              <button type="button" onClick={onOpenSettings} data-testid="model-picker-scope-settings"
                className="rounded text-primary hover:underline focus:outline-none focus-visible:ring-1 focus-visible:ring-ring">
                {t("modelPick.changeInSettings")}
              </button>
            </>
          )}
        </p>
      ) : null}
      {refusal === null ? null : (
        <p role="alert" className="shrink-0 border-t border-border/(--opacity-medium) px-3 py-2 text-body-sm ave-mark-destructive" data-testid="model-quick-picker-refusal">
          {refusal}
        </p>
      )}
    </>
  );
}
