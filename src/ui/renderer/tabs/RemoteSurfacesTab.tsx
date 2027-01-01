import { useCallback, useEffect, useMemo, useRef, useState, type ReactNode } from "react";
import { useTranslation } from "../../../i18n/react.js";
import { Button } from "../../../components/ui/button.js";
import { Tabs, TabsContent, TabsList, TabsTrigger } from "../../../components/ui/tabs.js";
import { SettingsPageHeader, SettingsSection } from "../components/PageShell.js";
import { ConnectionRow, type ConnectionRowState } from "../components/ConnectionRow.js";
import { LocalApiSurfacesSection } from "./LocalApiSurfacesSection.js";
import {
  MessagingConnectionsSection,
  messagingConnectionRowForSection,
} from "./MessagingConnectionsSection.js";
import { ConnectionList } from "./ConnectionList.js";
import { Row, Rows } from "./connection-rows.js";
import { GrantWorkDialog } from "./GrantWorkDialog.js";
import { AddComputerDialog, EnvironmentRequestCard, PairedByKeyCard, PairingRequestCard } from "./OwnComputerPairing.js";
import { TailnetAccessContent } from "./TailnetAccessContent.js";
import { countConnections, isOverNgrok, isOverTailscale, useConnections } from "./use-connections.js";
import { ConnectByKeyDialog, useKeyLeft, WorkKeyDialog } from "./WorkKeyDialogs.js";
import type { AveApi } from "../types.js";
import type { TailnetObserverSnapshot } from "../../../shared/tailnet-observer-config.js";

export interface RemoteSurfacesTabProps {
  api: AveApi;
  /**
   * The `data-settings-section` a deep link named, while it is still unapplied.
   *
   * The tab needs it because arrival looks its anchor up in the DOM, and an
   * anchor inside a collapsed row is not in the DOM: without this the link
   * would land the reader at the top of the page with the section they asked
   * for still folded away.
   */
  sectionTarget?: string | null;
  /** The settings search looks at what is drawn, so it needs every tab at once. */
  showAll?: boolean;
}

type ConnectionTab = "manage" | "remote" | "work" | "other";
const TABS: readonly { readonly id: ConnectionTab; readonly labelKey: string }[] = [
  { id: "manage", labelKey: "connections.tabManage" },
  { id: "remote", labelKey: "connections.remote" },
  { id: "work", labelKey: "connections.work" },
  { id: "other", labelKey: "connections.other" },
];

/** Which tab holds each anchor the registry lists for this page. */
const TAB_FOR_SECTION: Readonly<Record<string, ConnectionTab>> = Object.freeze({
  "remote-own-computers": "manage",
  "remote-environment": "remote",
  "remote-tailnet": "remote",
  "remote-tailnet-observer": "remote",
  "remote-work": "work",
  "remote-messaging-connections": "other",
  "remote-telegram": "other",
  "remote-local-api": "other",
});

const TAILNET_ROW = "connection:tailnet";
const LOCAL_API_ROW = "connection:local-api";

/** The local API binds loopback-only and cannot be made to bind anything else — the guard is in `src/api/http-server.ts`.
 * The row names the address because "on" is not one, and this is what a companion actually connects to. */
const LOCAL_API_HOST = "127.0.0.1";

/** The opt-ins the local-API row summarizes and its body switches. */
const LOCAL_API_GATE_COUNT = 2;

/**
 * Which row holds each anchor the registry lists for this tab.
 *
 * `remote-messaging-connections` is deliberately absent: it names the group of
 * installed connections, which is always mounted, so arrival finds it without
 * anything having to open.
 */
const ROW_FOR_SECTION: Readonly<Record<string, string>> = Object.freeze({
  "remote-tailnet": TAILNET_ROW,
  "remote-tailnet-observer": TAILNET_ROW,
  "remote-local-api": LOCAL_API_ROW,
});

/** What the collapsed Tailnet and local-API lines say, read from the host. */
interface HostSurfaceReadings {
  readonly tailnet: ConnectionRowState | null;
  readonly tailnetOrigin: string | null;
  readonly localApi: ConnectionRowState | null;
  /** Null when the settings could not be read, so no count is claimed. */
  readonly localApiGatesOn: number | null;
}

const UNREAD: HostSurfaceReadings = Object.freeze({
  tailnet: null,
  tailnetOrigin: null,
  localApi: null,
  localApiGatesOn: null,
});

/** Listener/probe failures mean needs attention; a running listener without external serving still needs setup rather than
 * claiming connectivity. */
function tailnetRowState(snapshot: TailnetObserverSnapshot): ConnectionRowState {
  if (snapshot.configFileError !== null
    || snapshot.lastStartError !== null
    || snapshot.pairedSharingBootstrapFailed) {
    return "attention";
  }
  if (!snapshot.effective.enabled || snapshot.listeningPort === null) return "needs-setup";
  if (snapshot.environment.state !== "ready") return "attention";
  const serveOn = snapshot.environment.serveConfigured
    && snapshot.environment.serveTargetPort === snapshot.listeningPort;
  return serveOn ? "connected" : "needs-setup";
}

/** Connection rows open independently, collapse after success, and stay open with errors after failure. */
export function RemoteSurfacesTab({ api, sectionTarget = null, showAll = false }: RemoteSurfacesTabProps) {
  const { t } = useTranslation();
  const [expandedRowIds, setExpandedRowIds] = useState<readonly string[]>([]);
  const [tab, setTab] = useState<ConnectionTab>("manage");
  const [adding, setAdding] = useState(false);
  const [workDialog, setWorkDialog] = useState<"grant" | "new-key" | "reopen" | "key" | "connect" | null>(null);
  /** What the last key of this visit releases, for the one after it. */
  const [keyFolders, setKeyFolders] = useState<readonly string[]>([]);
  const { connections, failed, refresh, change } = useConnections(api);
  const [readings, setReadings] = useState<HostSurfaceReadings>(UNREAD);

  const toggleRow = useCallback((rowId: string) => {
    setExpandedRowIds((open) => (
      open.includes(rowId) ? open.filter((id) => id !== rowId) : [...open, rowId]
    ));
  }, []);

  const closeRow = useCallback((rowId: string) => {
    setExpandedRowIds((open) => open.filter((id) => id !== rowId));
  }, []);

  useEffect(() => {
    if (sectionTarget === null) return;
    const holder = TAB_FOR_SECTION[sectionTarget];
    if (holder !== undefined) setTab(holder);
    const row = ROW_FOR_SECTION[sectionTarget] ?? messagingConnectionRowForSection(sectionTarget);
    // Not every anchor on this tab belongs to a row. One that does not is already in the DOM, and arrival will find it on its
    // own.
    if (row === undefined || row === null) return;
    setExpandedRowIds((open) => (open.includes(row) ? open : [...open, row]));
  }, [sectionTarget]);

  // Re-read whenever the open set changes. Neither the Tailnet listener config
  // nor the local-API gates emit a change event, and the only things that write
  // them are the controls inside these rows — so a row opening or closing is
  // exactly the moment a collapsed line could be reporting a stale answer.
  useEffect(() => {
    let alive = true;
    void (async () => {
      // Settled separately: one read failing must not leave the other row unread, and a rejected read is a state to show, not an
      // unhandled rejection that leaves both lines blank.
      const [observerRead, settingsRead] = await Promise.allSettled([
        api.tailnetObserver.snapshot(),
        api.getSettings(),
      ]);
      if (!alive) return;
      const observer = observerRead.status === "fulfilled" && observerRead.value.ok
        ? observerRead.value.snapshot
        : null;
      const settings = settingsRead.status === "fulfilled" ? settingsRead.value : null;
      const gatesOn = settings === null ? null : [
        settings.system?.localApiServer,
        settings.features?.a2aLoopbackServer,
      ].filter((gate) => gate === true).length;
      setReadings({
        tailnet: observer === null ? "attention" : tailnetRowState(observer),
        tailnetOrigin: observer?.derivedWebOrigin ?? null,
        // Off rather than "setup needed": these are the owner's own switches, and all of them down is a resting state, not an
        // unfinished one.
        localApi: gatesOn === null ? "attention" : gatesOn > 0 ? "connected" : "off",
        localApiGatesOn: gatesOn,
      });
    })();
    return () => { alive = false; };
  }, [api, expandedRowIds]);

  const localApiSubline = useMemo(
    () => (readings.localApiGatesOn === null ? null : t("localApiSurfaces.rowSubline", {
      host: LOCAL_API_HOST,
      enabled: String(readings.localApiGatesOn),
      total: String(LOCAL_API_GATE_COUNT),
    })),
    [readings.localApi, readings.localApiGatesOn, t],
  );

  const computers = connections?.computers ?? null;
  // From here the request keeps the dialog open, so it closes by itself once the other computer allowed it.
  const isAsking = computers !== null && computers.asking !== null;
  useEffect(() => { if (isAsking) setAdding(false); }, [isAsking]);
  // Whatever was added is found in the list.
  const paired = computers?.outgoing.length ?? 0;
  const pairedBefore = useRef(paired);
  const wasAsking = useRef(false);
  useEffect(() => {
    if (connections === null) return;
    if (paired > pairedBefore.current && wasAsking.current) setTab("manage");
    pairedBefore.current = paired;
    wasAsking.current = isAsking;
  }, [connections, isAsking, paired]);

  const ngrok = computers?.ngrok ?? null;
  const key = ngrok?.key ?? null;
  const keyLeft = useKeyLeft(key?.until ?? null);
  // The key on show was used: who came with it is above the tabs, and in the list.
  const moved = ngrok?.moved ?? [];
  const hasConnected = computers?.incoming.some(isOverNgrok) ?? false;
  const [isRenewing, setIsRenewing] = useState(false);
  const renewKey = async () => {
    setIsRenewing(true);
    if (!await change(() => api.ownComputers.newNgrokKey(null))) return;
    await refresh();
    setWorkDialog("key");
  };
  const movedCount = moved.length;
  const movedBefore = useRef(movedCount);
  useEffect(() => {
    if (movedCount < movedBefore.current && isRenewing && workDialog === "key") setWorkDialog(null);
    movedBefore.current = movedCount;
  }, [movedCount, isRenewing, workDialog]);
  const newcomers = computers?.incoming.filter(({ isNew }) => isNew) ?? [];
  const newcomerCount = newcomers.length;
  const newcomersBefore = useRef(newcomerCount);
  useEffect(() => {
    if (newcomerCount > newcomersBefore.current && workDialog === "key") {
      setWorkDialog(null);
      setTab("manage");
    }
    newcomersBefore.current = newcomerCount;
  }, [newcomerCount, workDialog]);

  const counts = connections === null ? { remote: 0, work: 0, other: 0 } : countConnections(connections);
  const request = computers?.request ?? null;
  const environmentRequest = computers?.environmentRequest ?? null;
  const canPermit = computers?.incoming.filter(isOverTailscale).filter(({ id }) => !computers.work.some(({ computerId }) => computerId === id)) ?? [];
  const openTab = (next: ConnectionTab) => {
    setTab(next);
    void refresh();
  };
  const panel = (id: ConnectionTab, children: ReactNode) => (
    <TabsContent value={id} forceMount={showAll ? true : undefined} className="mt-5 grid gap-3" onFocusCapture={() => { if (showAll) setTab(id); }} data-testid={`connections-panel-${id}`}>
      {children}
    </TabsContent>
  );
  const listed = (count: number) => count === 0 ? null : (
    <p className="text-micro text-muted-foreground">
      {t("connections.listed", { count })}{" "}
      <button type="button" className="rounded-sm underline underline-offset-2 outline-none hover:text-foreground focus-visible:ring-2 focus-visible:ring-ring" onClick={() => openTab("manage")}>{t("connections.showList")}</button>
    </p>
  );

  return (
    <div className="space-y-4" data-testid="remote-surfaces-tab">
      <SettingsPageHeader
        title={t("settingsContent.tabRemoteSurfaces")}
        description={t("remoteSurfacesTab.pageDescription")}
      />
      {request ? (
        <PairingRequestCard
          key={request.id}
          request={request}
          onAllow={async () => { if (await change(() => api.ownComputers.allow(request.id))) setTab("manage"); }}
          onDecline={() => change(() => api.ownComputers.decline(request.id))}
        />
      ) : null}
      {environmentRequest ? (
        <EnvironmentRequestCard
          key={environmentRequest.id}
          name={environmentRequest.name}
          onAllow={() => change(() => api.ownComputers.allowEnvironment(environmentRequest.id))}
          onDecline={() => change(() => api.ownComputers.declineEnvironment(environmentRequest.id))}
        />
      ) : null}
      {moved.length > 0 ? (
        <section aria-labelledby="own-computer-moved" className="grid gap-3 rounded-lg bg-card p-4 text-body-sm shadow-(--depth-plane)" data-testid="own-computer-moved">
          <h3 id="own-computer-moved" className="font-semibold">{t("connections.movedTitle")}</h3>
          <p role="status">{t("connections.movedText", { names: moved.join(", ") })}</p>
          <div><Button type="button" size="sm" onClick={() => { void renewKey(); }} data-testid="renew-work-key">{t("connections.newKey")}</Button></div>
        </section>
      ) : null}
      {newcomers.map((computer) => (
        <PairedByKeyCard
          key={computer.id}
          computer={computer}
          onSeen={() => change(() => api.ownComputers.noticedNgrok(computer.id))}
          onCut={() => change(() => api.ownComputers.cut(computer.id))}
        />
      ))}
      {connections !== null && computers === null ? <p role="alert" className="text-body-sm ave-mark-destructive">{t("connections.unavailable")}</p> : null}
      {failed ? <p role="alert" className="text-body-sm ave-mark-destructive">{t("ownComputers.changeFailed")}</p> : null}
      <Tabs value={tab} onValueChange={(next) => openTab(next as ConnectionTab)}>
        <TabsList aria-label={t("settingsContent.tabRemoteSurfaces")} className="h-auto max-w-full flex-wrap justify-start">
          {TABS.map(({ id, labelKey }) => <TabsTrigger key={id} value={id} data-testid={`connections-tab-${id}`}>{t(labelKey)}</TabsTrigger>)}
        </TabsList>

        {/* Drawn before the first answer: a link to this page looks for its anchor at once. */}
        {panel("manage", (
          <div data-settings-section="remote-own-computers" tabIndex={-1} className="outline-none">
            {connections ? <ConnectionList api={api} connections={connections} change={change} onAddRemote={() => openTab("remote")} onAddWork={() => openTab("work")} onOpenThis={() => setWorkDialog("reopen")} onEnterKey={() => setWorkDialog("connect")} onOpenOther={() => openTab("other")} /> : null}
          </div>
        ))}

        {panel("remote", (
          <SettingsSection data-settings-section="remote-environment" title={t("connections.remoteTitle")} description={t("connections.remoteDescription")}>
            <div className="flex flex-col gap-3">
              {computers ? <Rows>
                {computers.tailscale && computers.available ? (
                  <Row name={t("connections.addComputerRow")} detail={t("connections.addComputerHint")}>
                    <Button type="button" size="sm" variant="outline" onClick={() => { setAdding(true); void refresh(); }} data-testid="own-computers-add">{t("ownComputers.add")}</Button>
                  </Row>
                ) : (
                  <Row name={t("connections.needsTailscale")} detail={t("connections.needsTailscaleHint")}>
                    <Button type="button" size="sm" variant="outline" onClick={() => setExpandedRowIds((open) => open.includes(TAILNET_ROW) ? open : [...open, TAILNET_ROW])}>{t("ownComputers.setUpTailscale")}</Button>
                  </Row>
                )}
              </Rows> : null}
              <ConnectionRow
                label={t("remoteSurfacesTab.tailnetSectionTitle")}
                state={readings.tailnet}
                endpoint={readings.tailnetOrigin}
                expanded={expandedRowIds.includes(TAILNET_ROW)}
                onToggle={() => toggleRow(TAILNET_ROW)}
                testId={TAILNET_ROW}
              >
                <TailnetAccessContent api={api} onCompleted={() => closeRow(TAILNET_ROW)} />
              </ConnectionRow>
              {listed(counts.remote)}
            </div>
          </SettingsSection>
        ))}

        {panel("work", (
          <SettingsSection data-settings-section="remote-work" title={t("connections.workTitle")} description={t("connections.workDescription")}>
            <div className="grid gap-3">
              {computers ? <Rows>
                <Row name={t("connections.giveRow")} detail={t(ngrok ? "connections.giveHintKey" : "connections.giveHint")}>
                  {ngrok ? <Button type="button" size="sm" variant="outline" onClick={() => setWorkDialog("connect")} data-testid="enter-work-key">{t("connections.enterKey")}</Button> : null}
                </Row>
                <Row name={t("connections.takeRow")} detail={t(ngrok || canPermit.length > 0 ? "connections.takeHint" : computers.incoming.length ? "connections.takeAllPermitted" : "connections.takeNeedsRemote")}>
                  {ngrok || canPermit.length > 0 ? <Button type="button" size="sm" variant="outline" onClick={() => { setKeyFolders([]); setWorkDialog("grant"); }} data-testid="grant-work">{t("connections.grant")}</Button> : null}
                </Row>
                {key && keyLeft ? (
                  <Row name={t("connections.keyWaiting")} detail={t("connections.keyLeft", { left: keyLeft })} way="ngrok">
                    <Button type="button" size="sm" variant="outline" onClick={() => setWorkDialog("key")} data-testid="show-work-key">{t("connections.showKey")}</Button>
                  </Row>
                ) : null}
              </Rows> : null}
              {listed(counts.work)}
            </div>
          </SettingsSection>
        ))}

        {panel("other", (
          <div className="flex flex-col gap-3" data-testid="remote-connections-list">
            <MessagingConnectionsSection
              api={api}
              expandedRowIds={expandedRowIds}
              onToggleRow={toggleRow}
              onRowCompleted={closeRow}
            />
            {/* Last, and this desktop's own setting rather than a vendor. */}
            <ConnectionRow
              label={t("localApiSurfaces.sectionTitle")}
              state={readings.localApi}
              endpoint={localApiSubline}
              expanded={expandedRowIds.includes(LOCAL_API_ROW)}
              onToggle={() => toggleRow(LOCAL_API_ROW)}
              testId={LOCAL_API_ROW}
            >
              <LocalApiSurfacesSection />
            </ConnectionRow>
            {listed(counts.other)}
          </div>
        ))}
      </Tabs>

      <AddComputerDialog api={api} available={computers?.available ?? null} asking={computers?.asking ?? null} open={adding} onOpenChange={setAdding} change={change} />
      {workDialog === "connect" ? (
        <ConnectByKeyDialog
          connect={api.ownComputers.connectNgrok}
          onConnected={() => {
            setWorkDialog(null);
            openTab("manage");
          }}
          onClose={() => setWorkDialog(null)}
        />
      ) : null}
      {workDialog === "key" ? (
        <WorkKeyDialog
          keyLine={key}
          hasConnected={hasConnected}
          onNewKey={() => { if (isRenewing) void renewKey(); else setWorkDialog("new-key"); }}
          onDrop={() => {
            setWorkDialog(null);
            void change(() => api.ownComputers.dropNgrokKey());
          }}
          onClose={() => setWorkDialog(null)}
        />
      ) : null}
      {(workDialog === "grant" || workDialog === "new-key" || workDialog === "reopen") && computers ? (
        <GrantWorkDialog
          own={api.ownComputers}
          ngrok={ngrok}
          hasConnected={hasConnected}
          purpose={workDialog}
          folders={keyFolders}
          refresh={refresh}
          onKey={(folderIds) => {
            setKeyFolders(folderIds);
            setIsRenewing(false);
            // The key is in the next answer; without it the dialog would say that it is over.
            void refresh().then(() => setWorkDialog("key"));
          }}
          computers={canPermit}
          projects={computers.projects}
          onClose={() => setWorkDialog(null)}
          onAllow={async (computerId, folderIds) => {
            const result = await api.ownComputers.allowWork(computerId, folderIds).catch(() => null);
            if (result?.ok !== true) return false;
            setWorkDialog(null);
            openTab("manage");
            return true;
          }}
        />
      ) : null}
    </div>
  );
}
