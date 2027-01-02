import { t } from "../i18n/runtime.js";

export function formatQueueInject(items: readonly { readonly text: string }[]): string {
  if (items.length <= 1) return items[0]?.text ?? "";
  return t("be_conversationInput.queueInjectHeader") + items.map(item => {
    // A pasted text is recognised as data only when its marker starts a line.
    return `-${item.text.startsWith("----- Pasted text #") ? "\n" : " "}${item.text}`;
  }).join("\n");
}

export function formatQueueDisplay(items: readonly { readonly text: string }[]): string | undefined {
  return items.length > 1 ? items.map(item => item.text).join("\n\n") : undefined;
}

/** What of a delivery a person is known to have typed. */
export function queueTypedText(items: readonly { readonly text: string; readonly typed?: true }[]): string[] {
  return items.flatMap(item => item.typed ? item.text : []);
}

/** The addresses of this computer that were typed in the messages of a delivery. */
export function queueTypedAddresses(items: readonly { readonly typedAddresses?: readonly string[] }[]): string[] {
  return items.flatMap(item => item.typedAddresses ?? []);
}

interface QueueInputSource {
  readonly appSource?: string;
  readonly fromPage?: true;
}

/** Mixed batches retain app provenance for the whole delivery; text is enveloped by the host send boundary. */
export function queueAppSource(items: readonly QueueInputSource[]): string | undefined {
  const sources = new Set(items.flatMap((item) => item.appSource === undefined ? [] : [item.appSource]));
  if (sources.size > 1) throw new Error("Queue delivery contains different app sources");
  return sources.values().next().value;
}

/** Preserve queue order and stop a batch before a different app's text. User text keeps the group's app provenance.
 * A message from a paired page shares no delivery: its authority is not the one of the others. */
export function groupQueueItems<T extends QueueInputSource>(items: readonly T[]): T[][] {
  const groups: T[][] = [];
  let source: string | undefined;
  for (const item of items) {
    if (groups.length === 0 || item.fromPage || groups[groups.length - 1].some(({ fromPage }) => fromPage) || (source !== undefined && item.appSource !== undefined && source !== item.appSource)) {
      groups.push([]);
      source = undefined;
    }
    groups[groups.length - 1].push(item);
    source ??= item.appSource;
  }
  return groups;
}
