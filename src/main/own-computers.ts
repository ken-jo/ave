/** Both sides of the person's own computers, as the settings page and the listener use them. */
import { createHostSecretStore } from "../lib/host-secret-store.js";
import { createLogger } from "../lib/logger.js";
import type { SecretStore } from "../lib/protected-secret-store.js";
import { A2ATaskState, isA2ATerminalTaskState } from "../shared/a2a.js";
import type { SecretEncryption } from "../data/secret-document-store.js";
import type { RemoteEnvironmentIngress } from "../api/tailnet-remote-environment.js";
import type { NgrokConnectResult, OwnComputersSnapshot } from "../shared/own-computers.js";
import { onWorkspaceRootRemoved } from "../permissions/permission-settings-store.js";
import { registeredWorkspaceRoots } from "../permissions/workspace-authorized-roots.js";
import { createOwnComputerJobAgent } from "./own-computer-job-agent.js";
import { openGivenWork, type GivenWork } from "./own-computer-given-work.js";
import { createOwnComputerJobClient } from "./own-computer-job-client.js";
import { openOwnComputerJobs, type JobRunner, type OwnComputerJobs } from "./own-computer-jobs.js";
import { createTailscaleWay, type AnswerPaired } from "./own-computer-tailscale-way.js";
import { sendToOwnComputer } from "./own-computer-client.js";
import { createOwnComputerAddress } from "./own-computer-address.js";
import { readOwnComputers } from "./own-computer-list.js";
import { createOwnComputerReceiver, type OwnComputerReceiver } from "./own-computer-receiver.js";
import { openOwnComputerRecords, type OwnComputerRecords } from "./own-computer-records.js";
import { createOwnComputerSender, type OwnComputerSender } from "./own-computer-sender.js";
import { createOwnComputerTunnel, type OwnComputerTunnel, type OwnComputerTunnelHost } from "./own-computer-tunnel.js";
import { hasStoredTunnelPeers } from "./own-computer-tunnel-store.js";
import type { WorkSource } from "./own-computer-way.js";
import { createRemoteEnvironmentAdmission } from "./remote-environment-admission.js";
import type { RemoteEnvironments } from "./remote-environments.js";
import type { RemoteEnvironmentViews } from "./remote-environment-view.js";
import { openWorkPermissions, type WorkPermissions } from "./work-permissions.js";
import type { TailnetPairedSharingRuntime } from "./tailnet-paired-sharing-runtime.js";

const log = createLogger("own-computers");
const CHECK_AGAIN_MS = 15_000;
/** Every question over the tunnel is a request through a person's account at the tunnel service. */
const TUNNEL_ASK_AGAIN_MS = { running: 10_000, reached: 15_000, unreached: 15_000, refused: 15 * 60_000 } as const;
/** It may just open again, so the first tries come sooner. */
const TUNNEL_FIRST_TRIES_MS = [5_000, 10_000];
/** After about five minutes without a change. */
const TUNNEL_MANY_TIMES = 20;
const TUNNEL_ASK_SELDOM_MS = 60_000;

export interface OwnComputers {
  /** Pairing over Tailscale; absent while sharing over it is off. */
  readonly receiver?: OwnComputerReceiver;
  /** Null where no tunnel can be started. */
  readonly tunnel: OwnComputerTunnel | null;
  snapshot(): Promise<OwnComputersSnapshot>;
  ask(nodeId: string): void;
  cancel(): void;
  /** Who may hand work to this computer; a decision apart from the pairing. */
  readonly work: WorkPermissions;
  /** False: `ngrok.failure` in the snapshot says why. */
  openNgrok(time: unknown): Promise<boolean>;
  /** Take a computer's permission away. Over the tunnel that ends its pairing too. */
  endWork(id: string): Promise<boolean>;
  /** Answers what a computer paired over Tailscale asks about jobs. */
  readonly answerJobs?: AnswerPaired;
  /** Shows other computers here; absent while sharing over Tailscale is off. */
  readonly views?: RemoteEnvironmentViews;
  /** Lets paired computers open this one as a work environment; absent while sharing over Tailscale is off. */
  readonly remoteEnvironment?: RemoteEnvironmentIngress;
  /** Jobs this computer handed over, and to whom it can. */
  readonly given: GivenWork;
  /** Stop a job another computer handed over. */
  stopJob(id: string): Promise<boolean>;
  /** Put back the files such a job changed. */
  undoJob: OwnComputerJobs["undo"];
  /** Pair over the tunnel with the computer whose line this is. */
  connect(line: string): Promise<NgrokConnectResult>;
  /** Either way and either direction: ids are unique across all lists. */
  cut(id: string): Promise<boolean>;
  /** The person switched sharing over Tailscale on, or off when nothing is given. */
  followSharing(authorizer: TailnetPairedSharingRuntime["authorizer"] | undefined): Promise<void>;
  /** Ave is quitting: no further job starts, and none is asked about. */
  close(): void;
  subscribe(listener: () => void): () => void;
}

interface OwnComputersOptions {
  /** Absent while sharing over Tailscale is off: Tailscale is then not even asked for its status. */
  readonly authorizer?: TailnetPairedSharingRuntime["authorizer"];
  readonly encryption: SecretEncryption;
  readonly jobRunner: () => JobRunner | undefined;
  readonly keepConversation: (id: string, title: string) => Promise<void>;
  readonly tunnelHost?: OwnComputerTunnelHost;
  readonly environments: RemoteEnvironments;
  readonly createViews: (sender: Pick<OwnComputerSender, "open">) => RemoteEnvironmentViews;
}

/** What only the way over Tailscale has: its pairing, and opening another computer. */
function createTailscaleSide({ authorizer, records, secrets, permitted, environments, createViews }: Pick<OwnComputersOptions, "environments" | "createViews"> & {
  readonly authorizer: TailnetPairedSharingRuntime["authorizer"];
  readonly records: OwnComputerRecords;
  readonly secrets: SecretStore;
  readonly permitted: WorkPermissions["peer"];
}) {
  const ownerActorId = () => {
    const login = authorizer.currentOwnerLogin();
    return login === null ? null : authorizer.actorIdFor(login);
  };
  const stops: (() => void)[] = [];
  const receiver = createOwnComputerReceiver({
    records,
    computers: readOwnComputers,
    ownerActorId,
  });
  const sender = createOwnComputerSender({ records, computers: readOwnComputers, secrets, send: sendToOwnComputer });
  stops.push(authorizer.subscribe(receiver.prune));
  const ownAddress = createOwnComputerAddress(readOwnComputers);
  void ownAddress.read();
  const admission = createRemoteEnvironmentAdmission({
    receiver,
    ownerNow: async () => {
      await authorizer.probeOwnerIdentity();
      return ownerActorId();
    },
  });
  stops.push(records.subscribe(admission.refresh));
  const views = createViews(sender);
  stops.push(records.subscribe(() => views.keep(records.current().outgoing.map(({ id }) => id))));
  const remoteEnvironment: RemoteEnvironmentIngress = {
    admission, origin: ownAddress.known, answer: environments.answer,
    async ticket(id) {
      if (!receiver.mayOpenEnvironment(id)) return { ok: false, error: "needs-consent" };
      return await ownAddress.read() === null ? { ok: false, error: "unavailable" } : { ok: true, ticket: admission.ticket(id) };
    },
  };
  return {
    receiver,
    sender,
    views,
    way: createTailscaleWay({ access: sender.access, address: ownAddress.known, permitted }),
    remoteEnvironment,
    /** Ends what is open now. The pairings stay and count again at the next start. */
    end() {
      for (const stop of stops) stop();
      sender.cancel();
      admission.close();
      views.keep([]);
    },
    async read() {
      await authorizer.probeOwnerIdentity();
      receiver.prune();
      const list = await readOwnComputers();
      const { incoming, outgoing } = records.current();
      const asking = sender.pairing();
      return {
        available: list?.others.map(({ nodeId, name, online }) => ({ nodeId, name, online, paired: outgoing.some((computer) => computer.nodeId === nodeId) })) ?? null,
        outgoing: outgoing.map(({ id, nodeId, name }) => {
          const now = list?.others.find((computer) => computer.nodeId === nodeId);
          const state = sender.state(id);
          return { id, way: "tailscale" as const, name: now?.name ?? name, state: now?.online || state === "ended" ? state : "offline" as const, isOld: false, origin: now?.online ? now.origin : null };
        }),
        incoming: incoming.map(({ id, name, lastUsedAt }) => ({
          id, way: "tailscale" as const, name, lastUsedAt, isNew: false, use: environments.use(id), folders: permitted(id)?.folders.map((folder) => folder.name) ?? [],
        })),
        environmentRequest: receiver.environmentRequest(),
        asking: asking && { name: asking.name, digits: asking.digits, failure: asking.failure },
        request: receiver.waiting(),
      };
    },
  };
}

const NO_TAILSCALE = { available: null, outgoing: [], incoming: [], environmentRequest: null, asking: null, request: null } as const;

export async function createOwnComputers({ authorizer, encryption, jobRunner, keepConversation, tunnelHost, environments, createViews }: OwnComputersOptions): Promise<OwnComputers> {
  const records = await openOwnComputerRecords();
  let opened: Promise<SecretStore> | null = null;
  /** The one place that opens it. Not at every start: opening creates its key, also for a person who uses neither way. */
  const secrets = () => opened ??= createHostSecretStore(encryption).catch((err: unknown) => {
    opened = null;
    throw err;
  });
  let checkedAt = 0;

  const listeners = new Set<() => void>();
  const changed = () => { for (const listener of [...listeners]) listener(); };
  records.subscribe(changed);
  environments.subscribe(changed);
  let tailscale: ReturnType<typeof createTailscaleSide> | undefined;
  const work: WorkPermissions = await openWorkPermissions({
    connectedName: ({ computerId }) => tailscale?.receiver.pairedName(computerId) ?? null,
    folderPaths: () => registeredWorkspaceRoots().filter(({ isDefault }) => !isDefault).map(({ path }) => path),
  });
  const tunnelListeners = new Set<() => void>();
  /** Work must end with its permission, so one listener that fails does not keep the next from hearing it. */
  const tunnelChanged = () => {
    for (const listener of tunnelListeners) {
      try { listener(); }
      catch (err) { log.error({ err }, "a listener failed after a computer's permission changed"); }
    }
  };
  const tunnel = tunnelHost === undefined ? null : createOwnComputerTunnel({ host: tunnelHost, secrets, folders: work.projects, changed: tunnelChanged, paired: (id) => given.paired(id) });
  if (tunnel !== null) {
    onWorkspaceRootRemoved(tunnelChanged);
    if (hasStoredTunnelPeers()) await tunnel.load();
  }
  const tunnelSource = tunnel && {
    peer: tunnel.peer,
    isClosed(id: string) {
      const { state, incoming } = tunnel.state();
      return state !== "open" && incoming.some((computer) => computer.id === id);
    },
    subscribe(listener: () => void) { tunnelListeners.add(listener); },
  };
  // Without its side a permission given over Tailscale stays as it is, and so does a job that waits under it.
  const tailscaleSource: WorkSource = { ...work, isAway: (id) => tailscale === undefined && work.current().some(({ computerId }) => computerId === id) };
  const jobs = await openOwnComputerJobs({ runner: jobRunner, ways: tunnelSource ? [tailscaleSource, tunnelSource] : [tailscaleSource], changed });
  tunnelSource?.subscribe(changed);
  // Over the tunnel the pairing is the permission, so giving one up ends both.
  tunnel?.way.receive(createOwnComputerJobAgent(jobs, tunnel.way.address, async (id) => tunnel.cut(id)));
  work.subscribe(changed);
  const overTunnel = (id: string) => tunnel?.state().outgoing.find((computer) => computer.id === id);
  // The id names the way. No answer there is never followed by a try over the other one.
  const client = createOwnComputerJobClient({
    send: async (id, request) => await (tunnel && overTunnel(id) ? tunnel : tailscale)?.way.send(id, request) ?? null,
  });
  const given: GivenWork = await openGivenWork({
    client: {
      ...client,
      // Once the other side has let go of this computer it only refuses, so a lost answer would be asked for without end.
      leave: async (id) => await client.leave(id) || overTunnel(id)?.state === "refused",
    },
    computers: () => [...records.current().outgoing, ...tunnel?.state().outgoing ?? []],
    askAgainMs(id, last, times) {
      const computer = overTunnel(id);
      if (!computer) return undefined;
      if (computer.state === "refused" || last === "refused") return TUNNEL_ASK_AGAIN_MS.refused;
      if (last !== "running" && times > TUNNEL_MANY_TIMES) return TUNNEL_ASK_SELDOM_MS;
      return (last === "unreached" ? TUNNEL_FIRST_TRIES_MS[times - 1] : undefined) ?? TUNNEL_ASK_AGAIN_MS[last];
    },
    left: async (id) => { if (overTunnel(id)) await tunnel?.cut(id); },
    keepConversation, changed,
  });
  records.subscribe(given.refresh);
  tunnelSource?.subscribe(given.refresh);
  given.refresh();
  // While sharing is off nothing is connected, and that takes no permission away: it counts again once sharing is on.
  records.subscribe(() => { if (tailscale) work.refresh(); });
  const followSharing = async (sharing: OwnComputersOptions["authorizer"]): Promise<void> => {
    const ended = tailscale;
    tailscale = undefined;
    ended?.end();
    if (sharing) {
      const side = createTailscaleSide({ authorizer: sharing, records, secrets: await secrets(), permitted: (id) => work.peer(id), environments, createViews });
      side.way.receive(createOwnComputerJobAgent(jobs, side.way.address, work.end));
      tailscale = side;
      work.refresh();
    }
    jobs.refresh();
    changed();
  };
  await followSharing(authorizer);

  return {
    followSharing,
    get receiver() { return tailscale?.receiver; },
    tunnel,
    work,
    get answerJobs() { return tailscale?.way.answer; },
    given,
    stopJob: async (id) => await jobs.stop(id, "here") !== "unknown",
    undoJob: jobs.undo,
    get views() { return tailscale?.views; },
    get remoteEnvironment() { return tailscale?.remoteEnvironment; },
    async snapshot() {
      const paired = await tailscale?.read() ?? NO_TAILSCALE;
      const overNgrok = tunnel?.state();
      if ((tailscale || overNgrok?.outgoing.length) && Date.now() - checkedAt >= CHECK_AGAIN_MS) {
        checkedAt = Date.now();
        const warn = (err: unknown) => log.warn({ err }, "own computers could not be asked");
        void Promise.resolve(tailscale?.sender.check()).catch(warn).then(() => given.check()).catch(warn);
      }
      const outgoing = [...paired.outgoing, ...overNgrok?.outgoing.map(({ id, name, state, isOld }) => ({
        id, name, way: "ngrok" as const, state: state === "refused" ? "ended" as const : state === "gone" ? "offline" as const : state, isOld, isGone: state === "gone", origin: null,
      })) ?? []];
      const fromNgrok = overNgrok?.incoming.map((computer) => ({ ...computer, way: "ngrok" as const, use: null })) ?? [];
      return {
        ...paired,
        outgoing,
        incoming: [...paired.incoming, ...fromNgrok],
        tailscale: tailscale !== undefined,
        ngrok: tunnelHost && overNgrok ? {
          state: overNgrok.state, installed: tunnelHost.isInstalled(), failure: overNgrok.failure, until: overNgrok.until, key: overNgrok.key, moved: overNgrok.moved,
          folders: overNgrok.folders.map(({ id, name }) => ({ id, name })),
        } : null,
        work: [
          ...tailscale ? work.current().map(({ computerId, way }) => ({ computerId, way, folders: work.peer(computerId)?.folders.map(({ name }) => name) ?? [] })) : [],
          ...fromNgrok.map(({ id, way, folders }) => ({ computerId: id, way, folders })),
        ],
        jobs: jobs.all().filter(({ state, undoable }) => !isA2ATerminalTaskState(state) || undoable).map(({ id, computerId, computer, folder, title, state, undoable }) => ({
          id, computerId, computer, folder, title, undoable: undoable ?? 0,
          state: isA2ATerminalTaskState(state) ? "over" : state === A2ATaskState.WORKING ? "running" : "waiting",
        })),
        workers: given.workers().flatMap(({ computerId, name, folders }) => {
          const computer = outgoing.find(({ id }) => id === computerId);
          return computer ? [{ computerId, way: computer.way, name, folders, state: computer.state, ...("isGone" in computer ? { isGone: computer.isGone } : {}) }] : [];
        }),
        projects: work.projects(),
      };
    },
    ask: (nodeId) => { void tailscale?.sender.start(nodeId); },
    cancel: () => tailscale?.sender.cancel(),
    endWork: async (id) => tunnel?.state().incoming.some((peer) => peer.id === id) ? tunnel.cut(id) : work.end(id),
    async openNgrok(time) {
      if (tunnel === null || await tunnel.open(time) !== null) return false;
      void given.check(true).catch((err: unknown) => log.warn({ err }, "own computers could not be asked"));
      return true;
    },
    async connect(line) {
      const result = await tunnel?.connect(line) ?? "own-computers-rejected";
      if (result !== "paired") return { ok: false, error: result };
      // So that its folders are not first known at the next look.
      void given.check().catch((err: unknown) => log.warn({ err }, "own computers could not be asked"));
      return { ok: true };
    },
    cut: async (id) => await tunnel?.cut(id) || tailscale !== undefined && (await tailscale.receiver.cut(id, "here") || await tailscale.sender.cut(id)),
    close() {
      jobs.close();
      given.dispose();
    },
    subscribe(listener) {
      listeners.add(listener);
      return () => { listeners.delete(listener); };
    },
  };
}
