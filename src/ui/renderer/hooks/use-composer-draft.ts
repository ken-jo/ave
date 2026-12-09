import { useCallback, useEffect, useLayoutEffect, useRef, useState, type Dispatch, type SetStateAction } from "react";
import { isComposerDraftEmpty, parkComposerDraft, takeComposerDraft, type ComposerDraft } from "../state/composer-draft-store.js";
import type { Attachment } from "../types/attachments.js";
import { isAppMessageOrigin } from "../../../shared/mcp-app-message-source.js";

/** Text and provenance share one lifetime, including edits, clears and draft restoration. */
export function useComposerDraft() {
  const [draft, replaceDraft] = useState<ComposerDraft>({ text: "" });
  const draftRef = useRef(draft);
  const setDraft: Dispatch<SetStateAction<ComposerDraft>> = useCallback((update) => {
    const next = typeof update === "function" ? update(draftRef.current) : update;
    draftRef.current = next;
    replaceDraft(next);
  }, []);
  const setQuestion: Dispatch<SetStateAction<string>> = useCallback((update) => {
    setDraft((current) => {
      const text = typeof update === "function" ? update(current.text) : update;
      return text.length === 0 ? { text: "", ...(current.pendingAppDrafts ? { pendingAppDrafts: current.pendingAppDrafts } : {}) } : { ...current, text };
    });
  }, [setDraft]);
  const stageAppMessage = useCallback((text: string, source: string) => {
    if (!isAppMessageOrigin(source)) throw new Error("Invalid app draft source");
    setDraft((current) => !isComposerDraftEmpty(current)
      ? { ...current, pendingAppDrafts: [{ text, appSource: source }] }
      : { ...current, text, appSource: source });
  }, [setDraft]);
  const acceptPendingAppDraft = useCallback(() => {
    setDraft((current) => {
      const next = current.pendingAppDrafts?.[0];
      return next ? { ...next } : current;
    });
  }, [setDraft]);
  const dismissPendingAppDraft = useCallback(() => {
    setDraft((current) => {
      const { pendingAppDrafts: _pending, ...rest } = current;
      return rest;
    });
  }, [setDraft]);
  return { draft, draftRef, setDraft, setQuestion, stageAppMessage, acceptPendingAppDraft, dismissPendingAppDraft };
}

/** A new chat's opening text, followed by any unsent text that came along with it, so neither is lost. */
type ComposerDraftOpening = { sessionId: string; text: string; appSource?: string };

/** Keep text with its session and reclaim attachments when the active composer leaves it. */
export function useSessionComposerDraft(sessionId: string, ownerToken?: symbol, initialOpening?: ComposerDraftOpening) {
  const composer = useComposerDraft();
  const { draftRef: composerDraftRef, setDraft: setComposerDraft, setQuestion, stageAppMessage } = composer;
  const [attachments, updateAttachments] = useState<Attachment[]>([]);
  const attachmentsRef = useRef(attachments);
  const setAttachments: Dispatch<SetStateAction<Attachment[]>> = useCallback((update) => {
    const next = typeof update === "function" ? update(attachmentsRef.current) : update;
    if (next === attachmentsRef.current) return;
    attachmentsRef.current = next;
    updateAttachments(next);
  }, []);
  const draftOwnerRef = useRef<{ sessionId: string; token?: symbol } | null>(null);
  // Set by a new chat started from a conversation with no entries (the composer's project selector does this): that
  // conversation is being replaced, not left, so its text belongs to the one that replaces it.
  const draftCarryFromRef = useRef<string | null>(null);
  // Text a new chat opens with (startNewChat's `opening.draft`), waiting for the tile to switch to that conversation.
  const newChatDraftRef = useRef<ComposerDraftOpening | null>(initialOpening ?? null);
  useLayoutEffect(() => {
    const restoreDraft = () => {
      const draft = takeComposerDraft(sessionId);
      setComposerDraft(draft);
    };
    const previousOwner = draftOwnerRef.current;
    const previous = previousOwner?.sessionId ?? null;
    const replaced = previousOwner !== null && previousOwner.token !== ownerToken;
    if (previous === sessionId && !replaced) return;
    draftOwnerRef.current = { sessionId, token: ownerToken };
    // A side chat's own send binds its existing composer without replacing it.
    if (previous === "" && ownerToken !== undefined && !replaced) return;
    if (previous !== null) setAttachments(current => current.length ? [] : current);
    const carry = previous !== null && previous === draftCarryFromRef.current;
    draftCarryFromRef.current = null;
    const opening = newChatDraftRef.current;
    if (opening && opening.sessionId === sessionId) {
      newChatDraftRef.current = null;
      if (previous && !carry) {
        parkComposerDraft(previous, composerDraftRef.current.text, composerDraftRef.current.appSource, composerDraftRef.current.pendingAppDrafts);
        setComposerDraft({ text: "" });
      }
      if (opening.appSource) {
        stageAppMessage(opening.text, opening.appSource);
        return;
      }
      if (previous && !carry) {
        setQuestion(opening.text);
      } else {
        // Text typed into the conversation being replaced arrives with it, as on the ordinary path, after the opening text.
        setQuestion(opening.text + composerDraftRef.current.text);
      }
      return;
    }
    // No conversation yet (mount, or the tile's session still resolving), or
    // an empty one being replaced: whatever was typed belongs to the
    // conversation that is arriving, so it stays, and a parked draft only
    // fills an empty composer (otherwise it stays parked).
    if ((!previous && !replaced) || carry) {
      if (isComposerDraftEmpty(composerDraftRef.current)) restoreDraft();
      return;
    }
    if (previous) parkComposerDraft(previous, composerDraftRef.current.text, composerDraftRef.current.appSource, composerDraftRef.current.pendingAppDrafts);
    restoreDraft();
  }, [sessionId, ownerToken, composerDraftRef, setAttachments, setComposerDraft, setQuestion, stageAppMessage]);
  useEffect(() => () => {
    const owner = draftOwnerRef.current;
    if (owner) parkComposerDraft(owner.sessionId, composerDraftRef.current.text, composerDraftRef.current.appSource, composerDraftRef.current.pendingAppDrafts);
    draftOwnerRef.current = null;
  }, [composerDraftRef]);

  return { ...composer, attachments, attachmentsRef, setAttachments, draftCarryFromRef, newChatDraftRef };
}
