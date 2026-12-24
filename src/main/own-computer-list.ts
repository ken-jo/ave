import { readTailscaleStatus, tailnetOwnerLoginFromStatus } from "./tailnet-owner-identity.js";
import { isRecord } from "../shared/is-record.js";
import { isTailnetWebOrigin } from "../shared/tailnet-web-origin.js";

interface OwnComputer {
  /** Tailscale's stable id: a computer that takes over another's name keeps its own. */
  readonly nodeId: string;
  readonly name: string;
  readonly online: boolean;
  readonly origin: string;
}

export interface OwnComputerList {
  readonly self: OwnComputer;
  readonly others: readonly OwnComputer[];
}

/** Phones and TVs run no Ave. */
const COMPUTER_OS: readonly unknown[] = ["macOS", "windows", "linux"];

function computerFrom(node: unknown): OwnComputer | null {
  if (!isRecord(node) || typeof node.ID !== "string" || !/^[A-Za-z0-9]{1,64}$/.test(node.ID) || typeof node.DNSName !== "string") return null;
  const host = node.DNSName.replace(/\.$/, "");
  const origin = `https://${host}`;
  return isTailnetWebOrigin(origin) ? { nodeId: node.ID, name: host.slice(0, host.indexOf(".")), online: node.Online === true, origin } : null;
}

/** The untagged computers of the account this one is signed in to. */
export function ownComputersFromStatus(status: unknown): OwnComputerList | null {
  if (tailnetOwnerLoginFromStatus(status) === null || !isRecord(status) || !isRecord(status.Self)) return null;
  const self = computerFrom(status.Self);
  if (self === null) return null;
  const { UserID } = status.Self;
  const others = Object.values(isRecord(status.Peer) ? status.Peer : {}).flatMap((node) => {
    if (!isRecord(node) || node.UserID !== UserID || node.ShareeNode === true || node.Expired === true || !COMPUTER_OS.includes(node.OS)) return [];
    if (Array.isArray(node.Tags) ? node.Tags.length > 0 : node.Tags != null) return [];
    return computerFrom(node) ?? [];
  });
  return { self, others: others.sort((left, right) => left.name.localeCompare(right.name)) };
}

export async function readOwnComputers(): Promise<OwnComputerList | null> {
  const read = await readTailscaleStatus();
  return "status" in read ? ownComputersFromStatus(read.status) : null;
}
