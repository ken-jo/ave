import { useCallback, useLayoutEffect, useRef, useState } from "react";
import type { Attachment } from "../types/attachments.js";

/** The path an attachment holds an authorization for in main: an image's file (a clipboard image is a temp file this app
 * wrote) and a picked or dropped file. An `@file` mention, a pasted text and a resource hold none. */
function heldPath(attachment: Attachment): string | null {
  if (attachment.kind === "image") return attachment.path;
  if (attachment.kind === "file" && attachment.reference !== true) return attachment.path;
  return null;
}

// Each attachment carries one host authorization, even when two attachments share a path.
const attachmentOwners = new WeakMap<Attachment, number>();

function retainAttachment(attachment: Attachment): void {
  attachmentOwners.set(attachment, (attachmentOwners.get(attachment) ?? 0) + 1);
}

function releaseAttachments(attachments: Iterable<Attachment>): void {
  const paths: string[] = [];
  for (const attachment of attachments) {
    const owners = attachmentOwners.get(attachment);
    if (owners === undefined) continue;
    if (owners > 1) attachmentOwners.set(attachment, owners - 1);
    else {
      attachmentOwners.delete(attachment);
      const path = heldPath(attachment);
      if (path !== null) paths.push(path);
    }
  }
  if (paths.length) void window.ave.attach.release(paths);
}

/** A pending or recoverable draft owns its paths independently of any mounted composer. */
export function retainDraftAttachments(attachments: readonly Attachment[]): () => void {
  const held = new Set(attachments.filter(attachment => heldPath(attachment) !== null));
  for (const attachment of held) retainAttachment(attachment);
  return () => releaseAttachments(held);
}

export interface AttachmentReclaim {
  /** Keep what leaves the composer while `send` is in flight. A send clears the composer before main has answered, and a
   * refused send puts the draft back with its attachments, which must still be openable then. Returns `send` itself. */
  holdDuring: <T>(send: Promise<T>) => Promise<T>;
}

/**
 * Gives back to main what a composer's attachments hold, once they are gone for good: when a chip is removed (by its
 * button or by deleting its marker), when the message carrying them was sent, when the conversation changes, and when the
 * composer's owner unmounts. Main then drops the path authorization and deletes the clipboard image it wrote.
 *
 * Driven by the attachment list itself, so every way an attachment can leave is covered without each one having to
 * remember to release.
 */
export function useAttachmentReclaim(attachments: readonly Attachment[]): AttachmentReclaim {
  const presentRef = useRef(new Set<Attachment>());
  const departedRef = useRef(new Set<Attachment>());
  // State, not a ref: a send that settles must run the effect below again, after the commit that may have put a refused
  // draft back. A send starts in the same synchronous step that empties the composer, so both land in one render.
  const [sendsInFlight, setSendsInFlight] = useState(0);

  useLayoutEffect(() => {
    const present = new Set(attachments.filter(attachment => heldPath(attachment) !== null));
    for (const attachment of presentRef.current) {
      if (!present.has(attachment)) departedRef.current.add(attachment);
    }
    for (const attachment of present) {
      if (!departedRef.current.delete(attachment) && !presentRef.current.has(attachment)) retainAttachment(attachment);
    }
    presentRef.current = present;
    if (sendsInFlight > 0 || departedRef.current.size === 0) return;
    releaseAttachments(departedRef.current);
    departedRef.current.clear();
  }, [attachments, sendsInFlight]);

  useLayoutEffect(() => () => {
    releaseAttachments([...presentRef.current, ...departedRef.current]);
    presentRef.current.clear();
    departedRef.current.clear();
  }, []);

  const holdDuring = useCallback(<T,>(send: Promise<T>): Promise<T> => {
    setSendsInFlight((count) => count + 1);
    const settle = () => setSendsInFlight((count) => count - 1);
    send.then(settle, settle);
    return send;
  }, []);

  return { holdDuring };
}
