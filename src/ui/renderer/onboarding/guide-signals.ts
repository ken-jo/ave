/**
 * What Getting Started counts as done, reported by the surfaces that showed it. A milestone is credited from what the user
 * saw, not from a store that also tracks what the agent targets.
 */
/** A small in-window channel: each pane, side panel or side chat says what the user was shown; Getting Started listens. */
function channel() {
  const listeners = new Set<() => void>();
  return {
    announce(): void {
      for (const listener of [...listeners]) listener();
    },
    listen(listener: () => void): () => void {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },
  };
}

const replyShown = channel();
const toolTabShown = channel();
const knowledgeViewShown = channel();
const modelByTaskOn = channel();

/** A conversation in this window showed a succeeded answer. */
export const announceReplyShown = replyShown.announce;
export const onReplyShown = replyShown.listen;

/**
 * A terminal or browser tab was drawn: a pane showing the live surface (not the placeholder for a gone one), or a side panel
 * with the tab at its front. A parked or closed panel's front tab is not shown, even when it is the agent's target, so it is
 * not announced.
 */
export const announceToolTabShown = toolTabShown.announce;
export const onToolTabShown = toolTabShown.listen;

/** A pane drew the work board or the memory view. */
export const announceKnowledgeViewShown = knowledgeViewShown.announce;
export const onKnowledgeViewShown = knowledgeViewShown.listen;

/** The user turned the choice of a model by task on. */
export const announceModelByTaskOn = modelByTaskOn.announce;
export const onModelByTaskOn = modelByTaskOn.listen;
