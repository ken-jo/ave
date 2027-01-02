/** How many closed files an isolated command on Windows is started with. Each one makes the start slower: 100 add half a second, 400 add 1.2 seconds, 1,000 add 2. */
export const MAX_WINDOWS_CLOSED_FILES = 400;
