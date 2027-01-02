import { logPermissionEvent, permissionLogId } from "../lib/permission-log.js";
/** Only accepted raises charge budgets and deliver host-owned cards, notifications, audit records, and events. */
import type {
  AlertInput,
  AlertKindDeclaration,
  AlertResult,
  AlertVisibility,
  PluginManifest,
} from "../plugins/public-contract.js";
import type { AlertCard, AlertCardClosedReason, AlertKindRow, AlertSettings, SetAlertKindResult, SetAlertOsNotificationsResult } from "../shared/alerts-types.js";
import { ALERT_HOST_PLUGIN_ID, ALERT_RESERVED_PACKAGE_ID, isAlertKindKey, isAlertKindPatch, isAlertVisibility } from "../shared/alerts-types.js";
import { t, translate, type Locale } from "../i18n/index.js";
import { getDeclaredAlertKinds, getDeclaredConfigInherits } from "../plugins/runtime/manifest-validation.js";
import { AlertMigration, type AlertMigrationPorts } from "./migration.js";
import {
  TriggerConversationRateLimiter,
  TriggerDenyAuditThrottle,
  formatPluginPendingPrompt,
} from "../boot/steps/plugin-runtime/trigger-gate.js";
import { unreadSettingsPath } from "../data/settings-read-state.js";
import { createLogger } from "../lib/logger.js";
import { errorMessage } from "../shared/error-message.js";
import { alertIdFor, loadInstallSecret } from "./identity.js";
import { ALERT_KEY_RE, checkSlots, renderAlert, type RenderedAlert } from "./render.js";
import { AlertStore, type AlertPriority, type OpenAlert } from "./store.js";
import {
  ALERT_KIND_COOLDOWN_MS,
  ALERT_RATE_MAX_CALLS,
  ALERT_RATE_WINDOW_MS,
  clampTtl,
  effectiveVisibility,
} from "./gate.js";
import { RegistrationLedger, alertKindKey, markPluginAbsent, resolveRegistration } from "./kinds.js";
import { hostAlertKinds } from "./host-kinds.js";
import { formatPluginNotificationTitle, resolvePluginDisplayName } from "../shared/plugin-provenance.js";

const log = createLogger("alerts");

const EXPIRY_SWEEP_MS = 60_000;

export type AlertWithdrawReason = "withdrawn" | "expired" | "evicted" | AlertCardClosedReason;

export interface AlertsServiceDeps {
  migration: AlertMigrationPorts;
  dir: () => string;
  settings: {
    get(): AlertSettings;
    set(next: AlertSettings): Promise<void>;
  };
  /** Plugins present on first service boot count as existing installs. */
  installedPluginIds: () => Promise<readonly string[]>;
  appVersion: string;
  locale: () => Locale;
  predecessorBlocks: (pluginId: string, sourceHint: string) => Promise<boolean>;
  overlay: {
    prepare?(): Promise<void>;
    /** Retain staged cards for windows that appear later. */
    show(card: AlertCard): void;
    dismiss(cardId: string): void;
  };
  notifications: {
    isFocusGateActive(): boolean;
    fire(opts: { kind: "alert"; title: string; body: string; bypassFocusGate?: boolean; sticky?: boolean }): void;
  };
  emit: (type: "alert.raised" | "alert.withdrawn", payload: Record<string, unknown>) => void;
  kindsChanged?: () => void;
  now?: () => number;
}

interface Registration {
  kinds: ReadonlyMap<string, AlertKindDeclaration>;
  pluginLabel: string;
  reasoning: string;
}

function isPriority(value: unknown): value is AlertPriority {
  return value === "low" || value === "normal" || value === "high";
}

function cardId(alertId: string): string {
  return `alert:${alertId}`;
}

export class AlertsService {
  private readonly store: AlertStore;
  private readonly ledger: RegistrationLedger;
  private readonly migration: AlertMigration;
  private mutations: Promise<unknown> = Promise.resolve();
  private readonly registrations = new Map<string, Promise<Registration>>();
  private readonly deferred = new Map<string, () => Promise<void>>();
  private revokedPlugins = new Set<string>();
  private readonly lastFired = new Map<string, number>();
  private readonly rate = new TriggerConversationRateLimiter(ALERT_RATE_WINDOW_MS, ALERT_RATE_MAX_CALLS);
  private readonly denyThrottle = new TriggerDenyAuditThrottle();
  private readonly cards = new Map<string, AlertCard>();
  private readonly now: () => number;
  private secret: Buffer | null = null;
  private loading: Promise<void> | null = null;
  private sweepTimer: ReturnType<typeof setInterval> | null = null;

  constructor(private readonly deps: AlertsServiceDeps) {
    this.store = new AlertStore(deps.dir);
    this.ledger = new RegistrationLedger(deps.dir);
    this.migration = new AlertMigration(deps.migration, deps.settings, deps.predecessorBlocks);
    this.now = deps.now ?? Date.now;
  }

  /** Every registration and raise must await the one-time identity and ledger load. */
  load(): Promise<void> {
    this.loading ??= (async () => {
      // Read all three files before creating an identity or pruning open alerts.
      await this.store.load(this.now());
      this.secret = await loadInstallSecret(this.deps.dir(), () => this.ledger.load(this.deps.installedPluginIds));
      this.withdrawRevoked();
    })().catch((error: unknown) => {
      this.loading = null;
      throw error;
    });
    return this.loading;
  }

  /** Loads the ledger and registers the declarations that waited for it or for the settings. */
  async ready(): Promise<void> {
    await this.load();
    if (this.deferred.size === 0) return;
    // Republish only current declarations. Never replay an earlier raise.
    const declarations = [...this.deferred.values()];
    this.deferred.clear();
    await Promise.all(declarations.map(publish => publish()));
  }

  start(): void {
    if (this.sweepTimer !== null) return;
    this.sweepTimer = setInterval(() => this.sweep(), EXPIRY_SWEEP_MS);
    this.sweepTimer.unref?.();
  }

  stop(): void {
    if (this.sweepTimer !== null) clearInterval(this.sweepTimer);
    this.sweepTimer = null;
  }

  register(pluginId: string, manifest: Pick<PluginManifest, "alerts" | "configInherits" | "name">, isReady: () => boolean = () => true): Promise<void> {
    return this.prepareRegistration(pluginId, manifest, isReady).publish();
  }

  /** Keep candidate grants, choices, and inheritance private until publication. */
  prepareRegistration(pluginId: string, manifest: Pick<PluginManifest, "alerts" | "configInherits" | "name">, isReady: () => boolean = () => true): {
    publish(): Promise<void>;
    unpublish(): void;
  } {
    const kinds = getDeclaredAlertKinds(manifest, pluginId);
    const config = getDeclaredConfigInherits(manifest, pluginId) ?? [];
    let registration: Promise<Registration> | undefined;
    const isCurrent = () => this.registrations.get(pluginId) === registration && isReady();
    const publish = () => {
      // The choices of the person are in the settings: without them a registration would save defaults.
      if (!this.secret || unreadSettingsPath() !== undefined) {
        this.deferred.set(pluginId, publish);
        return Promise.resolve();
      }
      this.deferred.delete(pluginId);
      registration ??= this.mutate(async () => {
        const resolved = await this.resolve(pluginId, kinds);
        return { ...resolved, pluginLabel: resolvePluginDisplayName(pluginId, manifest.name), reasoning: manifest.alerts?.reasoning ?? "" };
      });
      const current = registration;
      this.registrations.set(pluginId, current);
      return this.mutate(async () => {
        try {
          await current;
        } catch (error) {
          // The save was refused: the next use registers again.
          if (this.registrations.get(pluginId) === current) {
            this.registrations.delete(pluginId);
            registration = undefined;
            this.deferred.set(pluginId, publish);
          }
          throw error;
        }
        if (this.registrations.get(pluginId) !== current) return;
        this.migration.register(pluginId, kinds, config, isCurrent);
        await this.migration.run();
        this.deps.kindsChanged?.();
      });
    };
    return {
      publish,
      unpublish: () => {
        if (this.deferred.get(pluginId) === publish) this.deferred.delete(pluginId);
        if (registration && this.registrations.get(pluginId) === registration) {
          this.registrations.delete(pluginId);
          this.migration.forget(pluginId);
          this.deps.kindsChanged?.();
        }
      },
    };
  }

  private mutate<T>(operation: () => Promise<T>): Promise<T> {
    const result = this.mutations.then(operation, operation);
    this.mutations = result.catch(() => undefined);
    return result;
  }

  reconcileMigration(): Promise<void> {
    if (!this.secret) return Promise.resolve();
    return this.mutate(async () => { await this.migration.run(); });
  }

  async registerHostKinds(): Promise<void> {
    const kinds = await hostAlertKinds();
    return this.register(ALERT_HOST_PLUGIN_ID, {
      alerts: { reasoning: translate("en", "be_alerts.reasoning"), kinds },
    });
  }

  private async resolve(pluginId: string, kinds: readonly AlertKindDeclaration[]): Promise<Pick<Registration, "kinds">> {
    const origin = this.ledger.register(pluginId);
    const next = resolveRegistration(this.deps.settings.get(), pluginId, kinds, origin);
    if (next) await this.deps.settings.set(next);
    return { kinds: new Map(kinds.map((kind) => [kind.id, kind])) };
  }

  private async kindRow(pluginId: string, registration: Registration, kind: AlertKindDeclaration): Promise<AlertKindRow> {
    const predecessor = kind.inherits?.[0];
    const blocked = predecessor && await this.deps.predecessorBlocks(predecessor.pluginId, predecessor.sourceId);
    const kindKey = alertKindKey(pluginId, kind.id);
    const host = pluginId === ALERT_HOST_PLUGIN_ID;
    return structuredClone({
      kindKey, pluginId,
      pluginLabel: host ? translate(this.deps.locale(), "be_alerts.builtInLabel") : registration.pluginLabel,
      reasoning: host ? translate(this.deps.locale(), "be_alerts.reasoning") : registration.reasoning,
      declaration: kind,
      choice: this.deps.settings.get().kinds[kindKey]!,
      blockedByPredecessor: blocked ? predecessor.pluginId : null,
      predecessor: null,
    });
  }

  async listKinds(): Promise<AlertKindRow[]> {
    await this.ready();
    const rows = await Promise.all([...this.registrations].map(async ([pluginId, pending]) => {
      const registration = await pending;
      return Promise.all([...registration.kinds.values()].map((kind) => this.kindRow(pluginId, registration, kind)));
    }));
    return rows.flat();
  }

  /** Even an empty settings patch acknowledges the current declaration and clears flags. */
  async setKind(kindKey: unknown, patch: unknown): Promise<SetAlertKindResult> {
    if (!isAlertKindKey(kindKey) || !isAlertKindPatch(patch)) return { ok: false, error: "invalid-arguments" };
    if (!this.secret || this.deferred.size) await this.ready();
    const [pluginId, kindId] = kindKey.split(":") as [string, string];
    const pending = this.registrations.get(pluginId);
    if (!pending) return { ok: false, error: "kind-not-registered" };
    const registration = await pending;
    const kind = registration.kinds.get(kindId);
    if (!kind) return { ok: false, error: "kind-not-registered" };
    if (patch.osNotification === true && !kind.osNotification) return { ok: false, error: "invalid-arguments" };
    const result = await this.mutate(async (): Promise<SetAlertKindResult> => {
      // Recheck the declaration after waiting so uninstall or update cannot consent to stale data.
      if (this.registrations.get(pluginId) !== pending) return { ok: false, error: "kind-not-registered" };
      const settings = this.deps.settings.get();
      const existing = settings.kinds[kindKey]!;
      const { repaired: _repaired, escalated: _escalated, ...choice } = existing;
      await this.deps.settings.set({
        ...settings,
        kinds: {
          ...settings.kinds,
          [kindKey]: { ...choice, ...patch, visibility: kind.visibility, seenByUser: true },
        },
      });
      return this.kindRow(pluginId, registration, kind);
    });
    if (!("error" in result)) this.deps.kindsChanged?.();
    return result;
  }

  async setOsNotificationsEnabled(enabled: unknown): Promise<SetAlertOsNotificationsResult> {
    if (typeof enabled !== "boolean") return { ok: false, error: "invalid-arguments" };
    await this.ready();
    await this.mutate(() => this.deps.settings.set({ ...this.deps.settings.get(), osNotificationsEnabled: enabled }));
    this.deps.kindsChanged?.();
    return { osNotificationsEnabled: enabled };
  }

  async raise(pluginId: string, input: AlertInput): Promise<AlertResult> {
    if (!this.secret || this.deferred.size) await this.ready();
    const pending = this.registrations.get(pluginId);
    if (!pending) throw new Error(`raiseAlert from '${pluginId}' before its kinds were registered`);
    const registration = await pending;
    await this.reconcileMigration();
    if (!input || typeof input !== "object") return { status: "invalid", field: "input" };
    const kind = typeof input.kind === "string" ? registration.kinds.get(input.kind) : undefined;
    if (!kind) return { status: "kind_not_granted", kind: String(input.kind) };

    if (typeof input.key !== "string" || !ALERT_KEY_RE.test(input.key)) return { status: "invalid", field: "key" };
    if (input.priority !== undefined && !isPriority(input.priority)) return { status: "invalid", field: "priority" };
    if (input.visibility !== undefined && !isAlertVisibility(input.visibility)) {
      return { status: "invalid", field: "visibility" };
    }
    const ttlMs = clampTtl(input.ttlMs);
    if (ttlMs === null) return { status: "invalid", field: "ttlMs" };
    const slots = checkSlots(kind, input.slots);
    if (!slots.ok) return { status: "invalid", field: slots.field };

    const predecessor = kind.inherits?.[0];
    if (predecessor && (await this.deps.predecessorBlocks(predecessor.pluginId, predecessor.sourceId))) {
      this.auditSuppressed(pluginId, kind.id, "blocked_by_predecessor");
      return { status: "blocked_by_predecessor", pluginId: predecessor.pluginId };
    }

    // Recheck revocation after asynchronous predecessor lookup.
    if (this.revokedPlugins.has(pluginId)) return { status: "kind_not_granted", kind: kind.id };
    const settings = this.deps.settings.get();
    const choice = settings.kinds[alertKindKey(pluginId, kind.id)];
    if (!choice?.enabled) {
      this.auditSuppressed(pluginId, kind.id, "disabled_by_user");
      return { status: "disabled_by_user" };
    }

    const now = this.now();
    const priority: AlertPriority = input.priority ?? "normal";
    const visibility = effectiveVisibility(kind.visibility, input.visibility);
    const alertId = alertIdFor(this.requireSecret(), pluginId, kind.id, input.key);
    const rendered = renderAlert(kind, slots.values, this.deps.locale());

    let open = this.store.getOpen(alertId);
    if (open && open.expiresAt <= now) {
      this.store.remove(alertId);
      this.finish(open, "expired");
      open = undefined;
    }
    if (open) {
      if (!this.store.refresh(alertId, now, { expiresAt: now + ttlMs, priority })) {
        this.auditSuppressed(pluginId, kind.id, "rate_limited");
        return { status: "rate_limited" };
      }
      // Refresh preserves opening visibility; redraw restart-lost cards without promoting cardless alerts.
      if (open.visibility === "user-visible") await this.stageCard(pluginId, registration.pluginLabel, kind.id, alertId, rendered, priority, now);
      return { status: "refreshed", alertId };
    }
    if (this.store.isClosed(alertId, now)) {
      this.auditSuppressed(pluginId, kind.id, "closed");
      return { status: "closed" };
    }
    const cooldownKey = alertKindKey(pluginId, kind.id);
    const last = this.lastFired.get(cooldownKey);
    if (last !== undefined && now - last < ALERT_KIND_COOLDOWN_MS) {
      this.auditSuppressed(pluginId, kind.id, "cooldown");
      return { status: "cooldown" };
    }
    if (this.rate.isOverCap(pluginId, now)) {
      this.auditSuppressed(pluginId, kind.id, "rate_limited");
      return { status: "rate_limited" };
    }

    this.lastFired.set(cooldownKey, now);
    this.rate.record(pluginId, now);
    const evicted = this.store.add({
      alertId,
      pluginId,
      kindId: kind.id,
      priority,
      visibility,
      raisedAt: now,
      expiresAt: now + ttlMs,
      refreshes: [],
    });
    for (const gone of evicted) this.finish(gone, "evicted");

    const card = visibility === "user-visible";
    const delivery = card ? this.stageCard(pluginId, registration.pluginLabel, kind.id, alertId, rendered, priority, now) : undefined;
    const cues = this.notify(pluginId, registration.pluginLabel, kind, rendered, visibility, priority, choice.osNotification && settings.osNotificationsEnabled);

    logPermissionEvent("alert_raised", {
      pluginId: permissionLogId(pluginId), alertKind: permissionLogId(kind.id), visibility, priority,
    });
    this.deps.emit("alert.raised", { pluginId, kind: kind.id, alertId, visibility, priority, raisedAt: new Date(now).toISOString() });
    if (delivery) await delivery;
    return { status: "raised", alertId, delivered: { card, osNotification: cues.os, toast: cues.toast } };
  }

  async withdraw(pluginId: string, kindId: string, key: string): Promise<boolean> {
    await this.ready();
    if (typeof kindId !== "string" || typeof key !== "string" || !ALERT_KEY_RE.test(key)) return false;
    const alertId = alertIdFor(this.requireSecret(), pluginId, kindId, key);
    // Caller-keyed ids prevent naming another plugin's alert.
    const open = this.store.remove(alertId);
    if (!open) return false;
    this.finish(open, "withdrawn");
    return true;
  }

  /** User answers close an identity for the remainder of its lifetime. */
  cardClosed(alertId: string, reason: AlertCardClosedReason): boolean {
    if (!this.secret) return false;
    const open = this.store.close(alertId);
    if (!open) return false;
    this.cards.delete(alertId);
    this.announceWithdrawn(open, reason);
    return true;
  }

  listOpen(): AlertCard[] {
    return [...this.cards.values()];
  }

  /** Revocation withdraws cards but preserves installed choices. */
  setRevokedPlugins(pluginIds: readonly string[]): void {
    this.revokedPlugins = new Set(pluginIds);
    if (this.secret) this.withdrawRevoked();
    this.deps.kindsChanged?.();
  }

  private withdrawRevoked(): void {
    for (const pluginId of this.revokedPlugins) {
      for (const open of this.store.removePlugin(pluginId)) this.finish(open, "withdrawn");
    }
  }

  /** Uninstall removes cards while retaining choices until expiry. */
  async pluginUninstalled(pluginId: string): Promise<void> {
    this.deferred.delete(pluginId);
    await this.ready();
    await this.mutate(async () => {
      for (const open of this.store.removePlugin(pluginId)) this.finish(open, "withdrawn");
      this.registrations.delete(pluginId);
      this.migration.forget(pluginId);
      this.ledger.forget(pluginId);
      const next = markPluginAbsent(this.deps.settings.get(), pluginId, this.deps.appVersion);
      if (next) await this.deps.settings.set(next);
      await this.migration.run();
    });
    this.deps.kindsChanged?.();
  }

  sweep(): void {
    if (!this.secret) return;
    for (const open of this.store.expire(this.now())) this.finish(open, "expired");
  }

  async flush(): Promise<void> {
    await this.mutations;
    await this.store.flush();
    await this.ledger.flush();
  }

  private requireSecret(): Buffer {
    if (!this.secret) throw new Error("AlertsService used before load() resolved");
    return this.secret;
  }

  private async stageCard(
    pluginId: string,
    pluginDisplayName: string,
    kindId: string,
    alertId: string,
    rendered: RenderedAlert,
    priority: AlertPriority,
    now: number,
  ): Promise<void> {
    const item: AlertCard = {
      id: cardId(alertId),
      source: { kind: "alert", pluginId, kindId, alertId },
      pluginDisplayName,
      title: rendered.title,
      summary: rendered.summary,
      running: false,
      primaryActionLabel: rendered.actionLabel ?? t("be_pluginRuntime.overlayPrimaryActionLabel"),
      pendingPrompt: formatPluginPendingPrompt(rendered.prompt, `overlay:${pluginId === ALERT_HOST_PLUGIN_ID ? ALERT_RESERVED_PACKAGE_ID : pluginId}--${kindId}`),
      priority,
      createdAt: new Date(now).toISOString(),
    };
    this.cards.set(alertId, item);
    try {
      if (this.deps.overlay.prepare) {
        await this.deps.overlay.prepare();
        // A refresh, withdrawal or revocation may have superseded the card.
        if (this.cards.get(alertId) !== item) return;
      }
      this.deps.overlay.show(item);
    } catch (err) {
      log.warn(`alert card delivery failed: ${errorMessage(err)}`);
    }
  }

  /** Gate OS notifications on declared capability, consent, priority, and focus. Focused summary-only alerts use toasts; high-priority toasts persist. */
  private notify(
    pluginId: string,
    pluginDisplayName: string,
    kind: AlertKindDeclaration,
    rendered: RenderedAlert,
    visibility: AlertVisibility,
    priority: AlertPriority,
    osToggles: boolean,
  ): { toast: boolean; os: boolean } {
    if (visibility === "silent") return { toast: false, os: false };
    const focused = this.deps.notifications.isFocusGateActive();
    const bypass = kind.osNotification?.bypassFocusGate === true;
    const os = kind.osNotification !== undefined && osToggles && priority !== "low" && (!focused || bypass);
    const toast = !os && visibility === "summary-only" && focused;
    const title = pluginId === ALERT_HOST_PLUGIN_ID
      ? rendered.title
      : formatPluginNotificationTitle(
        (key, vars) => translate(this.deps.locale(), key, vars), pluginId, pluginDisplayName, rendered.title,
      );
    if (os) {
      this.deps.notifications.fire({
        kind: "alert",
        title,
        body: rendered.notificationBody,
        ...(focused ? { bypassFocusGate: true } : {}),
      });
    } else if (toast) {
      this.deps.notifications.fire({
        kind: "alert",
        title,
        body: rendered.notificationBody,
        ...(priority === "high" ? { sticky: true } : {}),
      });
    }
    return { toast, os };
  }

  private finish(open: OpenAlert, reason: Exclude<AlertWithdrawReason, AlertCardClosedReason>): void {
    if (this.cards.delete(open.alertId)) {
      try {
        this.deps.overlay.dismiss(cardId(open.alertId));
      } catch (err) {
        log.warn(`alert card dismissal failed: ${errorMessage(err)}`);
      }
    }
    this.announceWithdrawn(open, reason);
  }

  private announceWithdrawn(open: OpenAlert, reason: AlertWithdrawReason): void {
    this.deps.emit("alert.withdrawn", { pluginId: open.pluginId, kind: open.kindId, alertId: open.alertId, reason });
  }

  private auditSuppressed(pluginId: string, kindId: string, reason: string): void {
    if (!this.denyThrottle.shouldEmit(pluginId, reason, this.now())) return;
    const suppressed = this.denyThrottle.drainSuppressed(pluginId, reason);
    logPermissionEvent("alert_suppressed", {
      pluginId: permissionLogId(pluginId), alertKind: permissionLogId(kindId),
      reasonCode: permissionLogId(reason), suppressed,
    }, "warn");
  }


}
