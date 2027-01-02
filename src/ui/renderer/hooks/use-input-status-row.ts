import type { ConversationModelView } from "../../../shared/conversation-model.js";
import { useSandboxCapability } from "./use-sandbox-capability.js";
import { useEffect, useState } from "react";
import type { SandboxCapabilityInfo } from "../../../shared/sandbox-capability-info.js";
import type { AppSettings, AveApi } from "../types.js";
import { shortVendorLabel } from "./status-bar/vendor-label.js";
import { t } from "../../../i18n/runtime.js";
import { subscriptionRuntimeDescriptor, type SubscriptionRuntimeId } from "../../../shared/subscription-runtime.js";
import { normalizeExecutionMode, type ExecutionModeDisplay } from "../../../shared/permission-mode.js";
import type { ActiveChatModel } from "../../../shared/active-chat-model.js";

type ProviderPresets = AppSettings["marketplace"]["installedProviderPresets"] | undefined;

/** Resolve composer model and permission status from settings and permission subscriptions; missing-model alerts belong to the sidebar.
 * Depend only on stable API references and store primitives so repeated resolutions cannot create render loops. */
export interface InputStatusRow {
  /** "OpenAI · gpt-5.4" style label (vendor · model), or vendor alone. */
  vendorModel: string;
  /** Main's answer to which model chat is on; null until the first settings snapshot lands. `kind:
   * "none"` means there is no model to name, and the row offers provider setup instead of a label. */
  activeChatModel: ActiveChatModel | null;
  /** Permission policy mode for per-mode text color + label. */
  permissionMode: ExecutionModeDisplay;
  /** Recent denials in this chat (appended to the permission cell). */
  pendingApprovals: number;
  /** Host-issued shell execution status, independent of the desired setting. */
  sandboxCapability?: SandboxCapabilityInfo | null;
  sandboxStatusQueryFailed?: boolean;
  refreshSandboxStatus?: ReturnType<typeof useSandboxCapability>["refresh"];
}

function planModelLabel(provider: SubscriptionRuntimeId, model: string | null): string {
  const descriptor = subscriptionRuntimeDescriptor(provider);
  if (model) return `${descriptor.planName} · ${model}`;
  // A CLI with no chosen model runs its own default; say so rather than name a model Ave did not pick.
  return descriptor.offersCliDefaultModel ? `${descriptor.planName} · ${t("llmTab.cliDefaultModel")}` : descriptor.planName;
}

/** An installed provider package goes by its own name. The model is the route's: a package's is not stored in the vendor block. */
function apiModelLabel(active: Extract<ActiveChatModel, { kind: "api" }>, presets: ProviderPresets): string {
  const preset = presets?.find(({ providerId }) => providerId === active.marketplaceProviderPresetId);
  return `${preset?.label ?? shortVendorLabel(active.vendor)} · ${active.model}`;
}

/** The composer names the model the next message goes to, after its provider, and says when the orchestrator chose it. */
function conversationModelLabel({ own, pick, automatic }: ConversationModelView, settingsLabel: string, presets: ProviderPresets): string {
  if (automatic && !pick && !own) return t("modelPick.automatic");
  const label = !own ? settingsLabel
    : own.active.kind === "subscription" ? planModelLabel(own.active.provider, own.active.model)
      : apiModelLabel(own.active, presets);
  if (!automatic) return label;
  const at = label.indexOf(" · ");
  return at < 0 ? `${label} · ${t("modelPick.automatic")}` : `${label.slice(0, at)} · ${t("modelPick.automatic")}${label.slice(at)}`;
}

/** `sessionId` is the composer's chat; a chat with none yet has no denials of its own. */
export function useInputStatusRow(api: AveApi, sessionId?: string | null, conversation?: ConversationModelView): InputStatusRow {
  const [vendorModel, setVendorModel] = useState("");
  const [presets, setPresets] = useState<ProviderPresets>();
  const [activeChatModel, setActiveChatModel] = useState<ActiveChatModel | null>(null);
  const [permissionMode, setPermissionMode] = useState<ExecutionModeDisplay>("unknown");
  const [pendingApprovals, setPendingApprovals] = useState(0);
  const { capability: sandboxCapability, statusQueryFailed: sandboxStatusQueryFailed, refresh: refreshSandboxStatus } =
    useSandboxCapability(window.ave?.permission, api.onSettingsUpdated);

  // Vendor + model; mirrors use-status-bar-vendor.
  useEffect(() => {
    if (typeof api.getSettings !== "function") return;
    let cancelled = false;
    let receivedUpdate = false;

    const apply = (settings: Awaited<ReturnType<AveApi["getSettings"]>>) => {
      if (cancelled) return;
      const active = settings.activeChatModel;
      setPresets(settings.marketplace?.installedProviderPresets);
      setActiveChatModel((current) =>
        JSON.stringify(current) === JSON.stringify(settings.activeChatModel) ? current : settings.activeChatModel);
      // No connected provider: the vendor block still carries its default id, but nothing was chosen and nothing could answer, so nothing is named.
      if (settings.activeChatModel.kind === "none" && settings.activeChatModel.reason === "no-connected-provider") {
        setVendorModel("");
        return;
      }
      if (active.kind === "none" && active.reason === "no-model-selected") {
        setVendorModel(t("modelPicker.choose"));
        return;
      }
      if (active.kind === "none" && active.reason === "settings-not-read") {
        setVendorModel(t("homePrivacy.settingsNotReadTitle"));
        return;
      }
      if (active.kind === "none" && active.reason === "provider-withheld") {
        setVendorModel(t("chatView.providerWithheldTitle"));
        return;
      }
      if (active.kind === "subscription") {
        setVendorModel(planModelLabel(active.provider, active.model));
        return;
      }
      if (active.kind === "api") {
        setVendorModel(apiModelLabel(active, settings.marketplace?.installedProviderPresets));
        return;
      }
      const provider = settings.llm?.provider ?? "";
      const model = settings.llm?.vendors?.[provider]?.model ?? "";
      const vendorLabel = shortVendorLabel(provider);
      setVendorModel(model.length > 0 ? `${vendorLabel} · ${model}` : vendorLabel);
    };

    void api.getSettings().then((settings) => {
      if (!receivedUpdate) apply(settings);
    }).catch(() => {
      // Awareness-only; leave the prior value on transient read failure.
    });

    const unsubs: Array<() => void> = [];
    if (typeof api.onSettingsUpdated === "function") {
      unsubs.push(api.onSettingsUpdated((next) => {
        receivedUpdate = true;
        apply(next);
      }));
    }
    return () => {
      cancelled = true;
      for (const u of unsubs) u();
    };
  }, [api]);

  // Permission mode + pending approvals; mirrors use-status-bar-permission.
  useEffect(() => {
    const perm = window.ave?.permission;
    if (!perm) return;
    let cancelled = false;

    void (async () => {
      try {
        const r = await perm.getMode();
        if (!cancelled) setPermissionMode(normalizeExecutionMode(r.mode));
      } catch {
        if (!cancelled) setPermissionMode("unknown");
      }
    })();

    const offMode = perm.onModeChanged?.((next) => setPermissionMode(normalizeExecutionMode(next)));
    return () => {
      cancelled = true;
      offMode?.();
    };
  }, [api]);

  // The history is app-wide and its change event carries only the app-wide total, so every change is recounted for this chat.
  useEffect(() => {
    const perm = window.ave?.permission;
    if (!perm) return;
    let generation = 0;
    const recount = async () => {
      const mine = ++generation;
      if (!sessionId) { setPendingApprovals(0); return; }
      try {
        const result = await perm.recentlyDeniedList();
        if (mine === generation && result.ok) setPendingApprovals(result.entries.filter((entry) => entry.sessionId === sessionId).length);
      } catch { if (mine === generation) setPendingApprovals(0); }
    };
    void recount();
    const offHistory = perm.onRecentlyDeniedChanged(() => { void recount(); });
    return () => {
      generation += 1;
      offHistory();
    };
  }, [sessionId]);

  return {
    vendorModel: conversation ? conversationModelLabel(conversation, vendorModel, presets) : vendorModel,
    activeChatModel: conversation?.own?.active ?? activeChatModel,
    permissionMode, pendingApprovals, sandboxCapability, sandboxStatusQueryFailed, refreshSandboxStatus,
  };
}
