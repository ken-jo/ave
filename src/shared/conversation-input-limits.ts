/** A sanity bound on one queued message, not a delivery limit: a row holds its pasted texts whole. A steer longer than the
 * running turn accepts stays queued and goes out after the turn. */
export const CONVERSATION_INPUT_MAX_CHARS = 512 * 1024;
export const CONVERSATION_INPUT_MAX_ROWS = 50;
/** All rows together. The window reads the whole queue as one protocol frame, where JSON can spend six bytes on a character. */
export const CONVERSATION_INPUT_MAX_TOTAL_CHARS = 4 * CONVERSATION_INPUT_MAX_CHARS;
