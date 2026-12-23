import { useAppSettingsControls } from "../context/SettingsEditorContext.js";
import { useCallback, useEffect, useState } from "react";
import { PrivacyTab } from "./PrivacyTab.js";
import { Badge } from "../../../components/ui/badge.js";
import { Switch } from "../../../components/ui/switch.js";
import { Input } from "../../../components/ui/input.js";
import { Label } from "../../../components/ui/label.js";
import { RadioGroup, RadioGroupItem } from "../../../components/ui/radio-group.js";
import {
  SUBAGENT_MAX_ROUNDS_DEFAULT,
  SUBAGENT_MAX_ROUNDS_MIN,
  SUBAGENT_MAX_ROUNDS_MAX,
  isSubAgentMaxRounds,
} from "../../../shared/subagent-policy.js";
import { SettingsPageHeader, SettingsSection } from "../components/PageShell.js";
import { useTranslation } from "../../../i18n/react.js";
import type { BusyEnterMode } from "../hooks/use-settings-orchestration.js";
import { Kbd } from "../../../components/ui/kbd.js";
import { useShortcutHint } from "../hooks/use-shortcuts.js";

import {
  PROCESSING_DISPLAY_LEVELS,
  type ProcessingDisplayLevel,
} from "../../../shared/processing-display-level.js";

const PROCESSING_DISPLAY_LABEL_KEYS: Record<ProcessingDisplayLevel, string> = {
  tools: "chatTab.processingDisplayBrief",
  reasoning: "chatTab.processingDisplayStandard",
  full: "chatTab.processingDisplayDetailed",
};

const PROCESSING_DISPLAY_HINT_KEYS: Record<ProcessingDisplayLevel, string> = {
  tools: "chatTab.processingDisplayBriefHint",
  reasoning: "chatTab.processingDisplayStandardHint",
  full: "chatTab.processingDisplayDetailedHint",
};

const BUSY_ENTER_MODES: readonly BusyEnterMode[] = ["steer", "queue"];
const BUSY_ENTER_LABEL_KEYS: Record<BusyEnterMode, string> = {
  steer: "composerBusyEnter.steerAction",
  queue: "composerBusyEnter.queueAction",
};
const BUSY_ENTER_HINT_KEYS: Record<BusyEnterMode, string> = {
  steer: "chatTab.busyEnterSteerHint",
  queue: "chatTab.busyEnterQueueHint",
};


export interface ChatTabProps {
  autoCompact: boolean;
  setAutoCompact: (updater: boolean | ((prev: boolean) => boolean)) => void;
  processingDisplayLevel: ProcessingDisplayLevel;
  setProcessingDisplayLevel: (value: ProcessingDisplayLevel) => void;
  busyEnterMode: BusyEnterMode;
  setBusyEnterMode: (value: BusyEnterMode) => void;
  streamSmoothing: "none" | "word" | "char";
  setStreamSmoothing: (v: "none" | "word" | "char") => void;
  idlePreferenceRefresh?: boolean;
  setIdlePreferenceRefresh?: (v: boolean) => void;
  idleMemoryConsolidation?: boolean;
  setIdleMemoryConsolidation?: (v: boolean) => void;
  memoryRetrievalEmbeddings?: boolean;
  setMemoryRetrievalEmbeddings?: (v: boolean) => void;
  suggestedRepliesEnabled?: boolean;
  setSuggestedRepliesEnabled?: (enabled: boolean) => void;
  automaticSkillMemory?: boolean;
  setAutomaticSkillMemory?: (v: boolean) => void;
  subAgentAutonomousWake?: boolean;
  subAgentMaxRounds?: number;
  setSubAgentMaxRounds?: (next: number) => void;
  setSubAgentAutonomousWake?: (v: boolean) => void;
  piiRedactEnabled: boolean;
  onPiiRedactToggle: () => void;
  settingsLoaded: boolean;
  /** Debounced immediate-apply hook for chat settings saved through the chat payload. */
  onImmediateChange?: () => void;
}

export function ChatTab({
  autoCompact,
  setAutoCompact,
  processingDisplayLevel,
  setProcessingDisplayLevel,
  busyEnterMode,
  setBusyEnterMode,
  streamSmoothing,
  setStreamSmoothing,
  idlePreferenceRefresh,
  setIdlePreferenceRefresh,
  idleMemoryConsolidation,
  setIdleMemoryConsolidation,
  memoryRetrievalEmbeddings,
  setMemoryRetrievalEmbeddings,
  suggestedRepliesEnabled,
  setSuggestedRepliesEnabled,
  automaticSkillMemory,
  setAutomaticSkillMemory,
  subAgentAutonomousWake,
  subAgentMaxRounds,
  setSubAgentMaxRounds,
  setSubAgentAutonomousWake,
  piiRedactEnabled,
  onPiiRedactToggle,
  settingsLoaded,
  onImmediateChange,
}: ChatTabProps) {
  useAppSettingsControls(["chat-optimization", "chat-busy-enter", "chat-stream-smoothing", "chat-processing-display", "chat-experimental"]);
  const { t } = useTranslation();
  const otherModeHint = useShortcutHint("composer.sendOtherMode");
  const [roundDraft, setRoundDraft] = useState(String(subAgentMaxRounds ?? SUBAGENT_MAX_ROUNDS_DEFAULT));
  const [roundError, setRoundError] = useState(false);
  useEffect(() => { setRoundDraft(String(subAgentMaxRounds ?? SUBAGENT_MAX_ROUNDS_DEFAULT)); setRoundError(false); }, [subAgentMaxRounds]);
  // Memoize the wrapped onToggle so PrivacyTab receives a stable identity across re-renders — if PrivacyTab ever memoizes
  // via React.memo / props comparison, an inline arrow would defeat it.
  const handlePiiRedactToggle = useCallback(() => {
    onPiiRedactToggle();
    onImmediateChange?.();
  }, [onPiiRedactToggle, onImmediateChange]);

  return (
    <div className="space-y-6">
      <SettingsPageHeader
        title={t("chatTab.title")}
        description={t("chatTab.description")}
      />

      <SettingsSection
        data-settings-section="chat-optimization"
        title={t("chatTab.conversationOptimizationTitle")}
        description={t("chatTab.conversationOptimizationDescription")}
      >
        <div className="flex items-center gap-3 rounded-md border px-3 py-3" data-setting-row="chat.autoCompact">
          <Switch
            data-setting-id="chat.autoCompact"
            aria-label={t("chatTab.autoCompactLabel")}
            checked={autoCompact}
            disabled={!settingsLoaded}
            className="shrink-0"
            onCheckedChange={(checked) => {
              setAutoCompact(checked === true);
              onImmediateChange?.();
            }}
          />
          <div className="space-y-0.5">
            <p className="text-body-sm font-medium">{t("chatTab.autoCompactLabel")}</p>
            <p className="text-dense text-muted-foreground">{t("chatTab.autoCompactHint")}</p>
          </div>
        </div>
        <div className="mt-3 flex items-center gap-3 rounded-md border px-3 py-3" data-setting-row="features.suggestedRepliesEnabled">
          <Switch
            data-setting-id="features.suggestedRepliesEnabled"
            aria-label={t("chatTab.suggestedRepliesLabel")}
            checked={suggestedRepliesEnabled ?? true}
            disabled={!settingsLoaded || !setSuggestedRepliesEnabled}
            className="shrink-0"
            onCheckedChange={setSuggestedRepliesEnabled}
          />
          <div className="space-y-0.5">
            <p className="text-body-sm font-medium">{t("chatTab.suggestedRepliesLabel")}</p>
            <p className="text-dense text-muted-foreground">{t("chatTab.suggestedRepliesHint")}</p>
          </div>
        </div>
      </SettingsSection>

      <SettingsSection
        data-settings-section="chat-busy-enter"
        title={t("chatTab.busyEnterTitle")}
        description={t("chatTab.busyEnterDescription")}
      >
        <div className="space-y-3 rounded-md border px-3 py-3">
          <RadioGroup data-setting-id="chat.busyEnterMode" value={busyEnterMode} disabled={!settingsLoaded}
            aria-label={t("chatTab.busyEnterAriaLabel")}
            className="flex flex-wrap gap-4"
            onValueChange={(value) => {
              if (!BUSY_ENTER_MODES.includes(value as BusyEnterMode)) return;
              setBusyEnterMode(value as BusyEnterMode);
              onImmediateChange?.();
            }}>
            {BUSY_ENTER_MODES.map((mode) => <Label key={mode} className="flex items-center gap-2">
              <RadioGroupItem value={mode} aria-label={t(BUSY_ENTER_LABEL_KEYS[mode])} />
              {t(BUSY_ENTER_LABEL_KEYS[mode])}
            </Label>)}
          </RadioGroup>
          <p className="text-dense text-muted-foreground" data-testid="busy-enter-mode-hint">
            {t(BUSY_ENTER_HINT_KEYS[busyEnterMode])}
          </p>
          <p className="text-dense text-muted-foreground" data-testid="busy-enter-other-hint">
            {t(BUSY_ENTER_LABEL_KEYS[busyEnterMode === "steer" ? "queue" : "steer"])} {otherModeHint && <Kbd>{otherModeHint}</Kbd>}
          </p>
        </div>
      </SettingsSection>

      <SettingsSection
        data-settings-section="chat-stream-smoothing"
        title={t("chatTab.streamSmoothingTitle")}
        description={t("chatTab.streamSmoothingDescription")}
      >
        <RadioGroup
          data-setting-id="llm.streamSmoothing"
          className="flex gap-4 text-body-sm"
          value={streamSmoothing}
          disabled={!settingsLoaded}
          onValueChange={(value) => {
            setStreamSmoothing(value as "none" | "word" | "char");
            onImmediateChange?.();
          }}
          aria-label={t("chatTab.streamSmoothingTitle")}
        >
          {(["none", "word", "char"] as const).map((opt) => (
            <Label key={opt} className="flex items-center gap-1">
              <RadioGroupItem value={opt} />
              {opt === "none" ? t("chatTab.streamOptNone") : opt === "word" ? t("chatTab.streamOptWord") : t("chatTab.streamOptChar")}
            </Label>
          ))}
        </RadioGroup>
      </SettingsSection>

      <SettingsSection
        data-settings-section="chat-processing-display"
        title={t("chatTab.processingDisplayTitle")}
        description={t("chatTab.processingDisplayDescription")}
      >
        <div className="space-y-3 rounded-md border px-3 py-3">
          <RadioGroup data-setting-id="chat.processingDisplayLevel" value={processingDisplayLevel} disabled={!settingsLoaded}
            aria-label={t("chatTab.processingDisplayAriaLabel")}
            className="flex flex-wrap gap-4"
            onValueChange={(value) => {
              if (!PROCESSING_DISPLAY_LEVELS.includes(value as ProcessingDisplayLevel)) return;
              setProcessingDisplayLevel(value as ProcessingDisplayLevel);
              onImmediateChange?.();
            }}>
            {PROCESSING_DISPLAY_LEVELS.map((level) => <Label key={level} className="flex items-center gap-2">
              <RadioGroupItem value={level} aria-label={t(PROCESSING_DISPLAY_LABEL_KEYS[level])} />
              {t(PROCESSING_DISPLAY_LABEL_KEYS[level])}
            </Label>)}
          </RadioGroup>
          <p className="text-dense text-muted-foreground" data-testid="processing-display-hint">
            {t(PROCESSING_DISPLAY_HINT_KEYS[processingDisplayLevel])}
          </p>
        </div>
      </SettingsSection>

      <SettingsSection
        data-settings-section="chat-experimental"
        title={t("chatTab.experimentalTitle")}
        description={t("chatTab.experimentalDescription")}
      >
        <div className="flex items-center gap-3 rounded-md border px-3 py-3" data-setting-row="features.idlePreferenceRefresh">
          <Switch
            checked={idlePreferenceRefresh ?? false}
            disabled={!settingsLoaded}
            aria-label={t("chatTab.idleRefreshLabel")}
            data-testid="idle-preference-refresh-toggle"
            data-setting-id="features.idlePreferenceRefresh"
            className="shrink-0"
            onCheckedChange={(checked) => {
              setIdlePreferenceRefresh?.(checked === true);
            }}
          />
          <div className="space-y-0.5">
            <p className="text-body-sm font-medium">{t("chatTab.idleRefreshLabel")}</p>
            <p className="text-dense text-muted-foreground">
              {t("chatTab.idleRefreshHint")}
            </p>
          </div>
        </div>
        <div className="mt-3 flex items-center gap-3 rounded-md border px-3 py-3" data-setting-row="features.idleMemoryConsolidation">
          <Switch
            checked={idleMemoryConsolidation ?? false}
            disabled={!settingsLoaded}
            aria-label={t("chatTab.idleMemoryConsolidationLabel")}
            data-testid="idle-memory-consolidation-toggle"
            data-setting-id="features.idleMemoryConsolidation"
            className="shrink-0"
            onCheckedChange={(checked) => {
              setIdleMemoryConsolidation?.(checked === true);
            }}
          />
          <div className="space-y-0.5">
            <p className="text-body-sm font-medium">{t("chatTab.idleMemoryConsolidationLabel")}</p>
            <p className="text-dense text-muted-foreground">
              {t("chatTab.idleMemoryConsolidationHint")}
            </p>
          </div>
        </div>
        <div className="mt-3 flex items-center gap-3 rounded-md border px-3 py-3" data-setting-row="features.memoryRetrievalEmbeddings">
          <Switch
            checked={memoryRetrievalEmbeddings ?? false}
            disabled={!settingsLoaded}
            aria-label={t("chatTab.memoryRetrievalEmbeddingsLabel")}
            data-testid="memory-retrieval-embeddings-toggle"
            data-setting-id="features.memoryRetrievalEmbeddings"
            className="shrink-0"
            onCheckedChange={(checked) => {
              setMemoryRetrievalEmbeddings?.(checked === true);
            }}
          />
          <div className="space-y-0.5">
            <p className="flex items-center gap-2 text-body-sm font-medium">
              {t("chatTab.memoryRetrievalEmbeddingsLabel")}
              <Badge variant="outline" className="text-tiny uppercase">{t("chatTab.experimentalBadge")}</Badge>
            </p>
            <p className="text-dense text-muted-foreground">
              {t("chatTab.memoryRetrievalEmbeddingsHint")}
            </p>
          </div>
        </div>
        <div className="mt-3 flex items-center gap-3 rounded-md border px-3 py-3" data-setting-row="features.automaticSkillMemory">
          <Switch
            checked={automaticSkillMemory ?? true}
            disabled={!settingsLoaded}
            aria-label={t("chatTab.automaticSkillMemoryLabel")}
            data-testid="automatic-skill-memory-toggle"
            data-setting-id="features.automaticSkillMemory"
            className="shrink-0"
            onCheckedChange={(checked) => {
              setAutomaticSkillMemory?.(checked === true);
            }}
          />
          <div className="space-y-0.5">
            <p className="text-body-sm font-medium">{t("chatTab.automaticSkillMemoryLabel")}</p>
            <p className="text-dense text-muted-foreground">
              {t("chatTab.automaticSkillMemoryHint")}
            </p>
          </div>
        </div>
        <div className="mt-3 flex items-center gap-3 rounded-md border px-3 py-3" data-setting-row="features.subAgentAutonomousWake">
          <Switch
            checked={subAgentAutonomousWake ?? false}
            disabled={!settingsLoaded}
            aria-label={t("chatTab.subAgentWakeLabel")}
            data-testid="subagent-autonomous-wake-toggle"
            data-setting-id="features.subAgentAutonomousWake"
            className="shrink-0"
            onCheckedChange={(checked) => {
              setSubAgentAutonomousWake?.(checked === true);
            }}
          />
          <div className="space-y-0.5">
            <p className="text-body-sm font-medium">{t("chatTab.subAgentWakeLabel")}</p>
            <p className="text-dense text-muted-foreground">
              {t("chatTab.subAgentWakeHint")}
            </p>
          </div>
        </div>
        <div className="mt-3 flex items-center gap-3 rounded-md border px-3 py-3" data-setting-row="chat.subAgentMaxRounds">
          <Input
            type="number"
            min={SUBAGENT_MAX_ROUNDS_MIN}
            max={SUBAGENT_MAX_ROUNDS_MAX}
            step={1}
            value={roundDraft}
            aria-invalid={roundError}
            aria-describedby="subagent-round-budget-hint"
            onChange={(event) => { setRoundDraft(event.target.value); setRoundError(false); }}
            disabled={!settingsLoaded}
            aria-label={t("chatTab.subAgentMaxRoundsLabel")}
            data-testid="subagent-max-rounds-input"
            data-setting-id="chat.subAgentMaxRounds"
            className="w-20"
            onBlur={(e) => {
              const parsed = e.currentTarget.value.trim() === "" ? Number.NaN : Number(e.currentTarget.value);
              if (!isSubAgentMaxRounds(parsed)) { setRoundError(true); return; }
              setRoundError(false);
              setRoundDraft(String(parsed));
              if (parsed !== subAgentMaxRounds) setSubAgentMaxRounds?.(parsed);
            }}
          />
          <div className="space-y-0.5">
            <p className="text-body-sm font-medium">{t("chatTab.subAgentMaxRoundsLabel")}</p>
            <p id="subagent-round-budget-hint" className="text-dense text-muted-foreground">
              {t("chatTab.subAgentMaxRoundsHint", { min: SUBAGENT_MAX_ROUNDS_MIN, max: SUBAGENT_MAX_ROUNDS_MAX })}
              {roundError && <span role="alert" className="block text-destructive">{t("chatTab.subAgentRoundsInvalid", { min: SUBAGENT_MAX_ROUNDS_MIN, max: SUBAGENT_MAX_ROUNDS_MAX })}</span>}
            </p>
          </div>
        </div>
      </SettingsSection>

      <SettingsSection
        data-settings-section="chat-privacy"
        title={t("chatTab.privacyTitle")}
        description={t("chatTab.privacyDescription")}
      >
        <PrivacyTab
          piiRedactEnabled={piiRedactEnabled}
          onToggle={handlePiiRedactToggle}
        />
      </SettingsSection>
    </div>
  );
}
