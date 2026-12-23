import { useContext } from "react";
import { choiceOfRow, ConversationModelContext } from "../hooks/use-conversation-model.js";
import { useChatModelCatalog } from "../hooks/use-chat-model-catalog.js";
import type { AppSettings } from "../types.js";
import { ModelPickerList } from "./ModelPickerList.js";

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
  const value = conversation?.value ?? settingsValue;
  return (
    <>
      <ModelPickerList
        options={options}
        tabs={tabs}
        value={value}
        pinned={pinned}
        pendingValue={pendingValue}
        onPick={(picked) => {
          const choice = conversation?.view.picksHere ? choiceOfRow(picked) : null;
          // While the orchestrator chooses, naming the model it chose keeps it.
          if (picked === value && !conversation?.view.automatic) onPicked();
          else onPick(picked, () => conversation && choice ? conversation.choose(choice) : pick(picked));
        }}
        onTogglePin={(option) => {
          onRefusal(null);
          void togglePin(option).then((refused) => { if (refused !== null) onRefusal(refused); });
        }}
        onOpenProvider={onOpenProvider}
      />
      {refusal === null ? null : (
        <p role="alert" className="shrink-0 border-t border-border/(--opacity-medium) px-3 py-2 text-body-sm text-destructive" data-testid="model-quick-picker-refusal">
          {refusal}
        </p>
      )}
    </>
  );
}
