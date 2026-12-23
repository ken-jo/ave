import { useEffect, useId, useState } from "react";
import { ChevronDown } from "lucide-react";
import { Popover, PopoverContent, PopoverTrigger } from "../../../components/ui/popover.js";
import { SELECT_TRIGGER_CLASS } from "../../../components/ui/select.js";
import { cn } from "../../../lib/utils.js";
import { useTranslation } from "../../../i18n/react.js";
import { TEST_IDS } from "../../../shared/test-ids.js";
import { modelBillingDisclosure } from "../utils/model-billing.js";
import { ModelPickerList, type ModelPickerListProps } from "./ModelPickerList.js";
import { ModelSelectItemContent } from "./ModelSelectItemContent.js";

/** A form field that opens the model list below itself. */
export function UnifiedModelSelect({
  placeholder,
  disabled = false,
  triggerId = "model-select",
  testId = TEST_IDS.llmModelSelect,
  descriptionId,
  openRequested = false,
  onValueChange,
  onOpenProvider,
  ...list
}: Omit<ModelPickerListProps, "onPick" | "detailed" | "pendingValue"> & {
  onValueChange: (value: string) => void;
  placeholder: string;
  /** A chat-runtime switch is already in flight; a second pick would race it. */
  disabled?: boolean;
  triggerId?: string;
  testId?: string;
  descriptionId?: string;
  /** Opens the list when it turns true; the user closes it as usual. */
  openRequested?: boolean;
}) {
  const { t } = useTranslation();
  const [open, setOpen] = useState(false);
  const popupId = useId();
  useEffect(() => {
    if (openRequested && !disabled) setOpen(true);
  }, [openRequested, disabled]);
  const selected = list.options.find((option) => option.value === list.value);
  const leading = list.leadingOption?.value === list.value ? list.leadingOption : undefined;
  const billing = selected ? modelBillingDisclosure(selected.billingRoute, t) : undefined;
  return (
    <div className="min-w-0 space-y-1">
      <Popover open={open && !disabled} onOpenChange={setOpen}>
        <PopoverTrigger asChild>
          <button
            type="button"
            role="combobox"
            id={triggerId}
            data-testid={testId}
            data-slot="select-trigger"
            data-size="default"
            data-depth="sink"
            data-depth-role="input"
            {...(selected || leading ? {} : { "data-placeholder": "" })}
            aria-expanded={open && !disabled}
            aria-controls={popupId}
            aria-describedby={descriptionId}
            disabled={disabled}
            onKeyDown={(event) => {
              if (event.key !== "ArrowDown" && event.key !== "ArrowUp") return;
              event.preventDefault();
              setOpen(true);
            }}
            className={cn(SELECT_TRIGGER_CLASS, "w-full")}
          >
            <span className="min-w-0 flex-1 truncate text-left" data-slot="select-value">
              {selected ? <ModelSelectItemContent compact option={selected.modelId} provider={selected.vendorLabel} /> : leading?.label ?? placeholder}
            </span>
            <ChevronDown className="size-4 text-muted-foreground" aria-hidden="true" />
          </button>
        </PopoverTrigger>
        <PopoverContent
          id={popupId}
          align="start"
          collisionPadding={8}
          data-testid="llm-tab:model-popup"
          aria-label={t("modelPicker.models")}
          className="flex max-h-(--radix-popover-content-available-height) w-(--radix-popover-trigger-width) min-w-[min(28rem,var(--radix-popover-content-available-width))] flex-col overflow-y-auto p-0"
        >
          <ModelPickerList
            {...list}
            detailed
            onPick={(picked) => {
              setOpen(false);
              if (picked !== list.value) onValueChange(picked);
            }}
            {...(onOpenProvider ? { onOpenProvider: (id: string) => { setOpen(false); onOpenProvider(id); } } : {})}
          />
        </PopoverContent>
      </Popover>
      {billing ? <p className="text-micro text-muted-foreground" data-testid="llm-tab:model-billing">{billing}</p> : null}
    </div>
  );
}
