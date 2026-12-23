import { useState } from "react";
import { useChatModelCatalog } from "../hooks/use-chat-model-catalog.js";
import type { AppSettings } from "../types.js";
import { ModelPickerList } from "./ModelPickerList.js";

/** The composer's model list: a pick takes effect at once, and a refused one says why and leaves the list open. */
export function ModelPickerCard({ settings, onPicked, onOpenProvider }: {
  settings: AppSettings;
  onPicked: () => void;
  onOpenProvider: () => void;
}) {
  const { options, tabs, value, pinned, pick, togglePin } = useChatModelCatalog(settings);
  const [pendingValue, setPendingValue] = useState<string | null>(null);
  const [refusal, setRefusal] = useState<string | null>(null);
  const handlePick = async (picked: string) => {
    if (picked === value) {
      onPicked();
      return;
    }
    setRefusal(null);
    setPendingValue(picked);
    const refused = await pick(picked);
    setPendingValue(null);
    if (refused === null) onPicked();
    else setRefusal(refused);
  };
  return (
    <>
      <ModelPickerList
        options={options}
        tabs={tabs}
        value={value}
        pinned={pinned}
        pendingValue={pendingValue}
        onPick={(picked) => { void handlePick(picked); }}
        onTogglePin={(option) => {
          setRefusal(null);
          void togglePin(option).then(setRefusal);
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
