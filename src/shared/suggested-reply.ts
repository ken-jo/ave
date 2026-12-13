/** A suggested reply is meant to be inserted as plain user input. */
export function hasSuggestedReplyCommandPrefix(text: string): boolean {
  return /^(?:[/!]|\$[A-Za-z_][A-Za-z0-9_]*=)/u.test(text.trimStart());
}
