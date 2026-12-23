import { useCallback, useMemo } from "react";
import { useTranslation } from "../../../i18n/react.js";
import type { PermissionJudgeSettings, PermissionJudgeSnapshot } from "../../../shared/permission-judge-settings.js";
import { isSubscriptionRuntimeId } from "../../../shared/subscription-runtime.js";
import { sameSystemSubagentModel, systemSubagentModelKey } from "../../../shared/system-subagent-model.js";
import { useSettingsEditor } from "../context/SettingsEditorContext.js";
import { apiModelOption, type UnifiedModelOption } from "../utils/model-options.js";
import { UnifiedModelSelect } from "./UnifiedModelSelect.js";

export type SystemModel = NonNullable<PermissionJudgeSettings["model"]>;

/** An unset system model follows the active chat model. */
const UNSET_MODEL_VALUE = "unset::";
const UNAVAILABLE_MODEL_VALUE = "unavailable::";

function systemModelDestination(model: SystemModel | undefined): string | undefined {
  const route = model?.route;
  if (!route) return undefined;
  if (!route.baseUrl) return [route.vertexProject, route.vertexLocation].filter(Boolean).join(" / ") || undefined;
  try {
    const endpoint = new URL(route.baseUrl);
    return `${endpoint.origin}${endpoint.pathname}`;
  } catch {
    return undefined;
  }
}

function systemModelOption(model: SystemModel): UnifiedModelOption {
  const endpoint = systemModelDestination(model);
  return {
    ...apiModelOption({ vendor: model.vendor, presetId: model.route?.marketplaceProviderPresetId, model: model.model }),
    ...(endpoint ? { facts: endpoint } : {}),
  };
}

/** The model of a job the host runs beside chat. The host says which routes can be saved; a stored choice it no longer offers stays visible. */
export function SystemSubagentModelSelect({ id, snapshot, value, unsetLabel, placeholder, unavailableLabel, unavailableSelection, disabled, descriptionId, onOpenProvider, onChange }: {
  id: string;
  snapshot: PermissionJudgeSnapshot | null;
  value: SystemModel | undefined;
  unsetLabel: string;
  placeholder: string;
  unavailableLabel: string;
  unavailableSelection?: string;
  disabled?: boolean;
  descriptionId?: string;
  onOpenProvider?: ((tabId?: string) => void) | undefined;
  onChange: (model: SystemModel | undefined) => void;
}) {
  const { t } = useTranslation();
  const settings = useSettingsEditor()?.settings;
  const offered = useMemo(() => (snapshot?.modelOptions ?? []).map((model) => ({ model, option: systemModelOption(model) })), [snapshot]);
  const selected = value && offered.find(({ model }) => sameSystemSubagentModel(model, value));
  const options = useMemo(() => {
    const rows = offered.map(({ option }) => option);
    if (value && !selected) {
      const { pin: _pin, ...option } = systemModelOption(value);
      // Its own value: the same model on the route offered now is another destination.
      rows.unshift({ ...option, value: encodeURIComponent(systemSubagentModelKey(value)), unlisted: true, facts: [option.facts, unavailableLabel].filter(Boolean).join(" · ") });
    }
    if (unavailableSelection) rows.unshift({
      value: UNAVAILABLE_MODEL_VALUE,
      providerId: "unavailable",
      providerLabel: unavailableLabel,
      vendorLabel: unavailableLabel,
      modelId: unavailableSelection,
      unlisted: true,
      facts: unavailableLabel,
    });
    return rows;
  }, [offered, selected, unavailableLabel, unavailableSelection, value]);
  const tabs = useMemo(() => [...new Map(options.map((option) => [option.providerId, { id: option.providerId, label: option.providerLabel }])).values()], [options]);
  const blocked = useCallback((option: UnifiedModelOption) =>
    t(isSubscriptionRuntimeId(option.providerId) ? "modelPicker.noSubscription" : "modelPicker.notForThisJob"), [t]);
  const selectedDestination = systemModelDestination(value);
  return (
    <div className="space-y-1">
      <UnifiedModelSelect
        job="chat"
        tabs={tabs}
        disabled={disabled}
        descriptionId={descriptionId}
        triggerId={id}
        testId={id}
        options={options}
        catalog={settings ? { settings, blocked } : undefined}
        value={unavailableSelection ? UNAVAILABLE_MODEL_VALUE
          : selected ? selected.option.value
            : value ? encodeURIComponent(systemSubagentModelKey(value)) : UNSET_MODEL_VALUE}
        leadingOption={{ value: UNSET_MODEL_VALUE, label: unsetLabel }}
        placeholder={placeholder}
        onOpenProvider={onOpenProvider}
        onValueChange={(picked) => {
          if (picked === UNSET_MODEL_VALUE) return onChange(undefined);
          const model = offered.find(({ option }) => option.value === picked)?.model;
          if (model) onChange(model);
        }}
      />
      {selectedDestination && <p data-testid={`${id}-destination`} className="break-all text-micro text-muted-foreground">{selectedDestination}</p>}
    </div>
  );
}
