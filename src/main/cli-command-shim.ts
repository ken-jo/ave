// Text of the `ave` command shim: it runs the bundled command entry with the app's executable as Node. The marker line is how
// install, remove and the stale check recognise a file Ave wrote; any other file at the shim path is left alone.
const MARKER = "ave-cli-shim v1";
const WINDOWS_MARKER_LINE = `rem ${MARKER}`;
const POSIX_MARKER_LINE = `# ${MARKER}`;

function assertShimPath(path: string): void {
  if (/["%\r\n]/u.test(path)) throw new Error("command shim paths must not contain quotes, percent signs or newlines");
}

function shellQuote(value: string): string {
  return `'${value.replace(/'/gu, `'\\''`)}'`;
}

export function windowsCliShim(execPath: string, cliEntryPath: string): string {
  assertShimPath(execPath);
  assertShimPath(cliEntryPath);
  return [
    "@echo off",
    WINDOWS_MARKER_LINE,
    "setlocal",
    'set "ELECTRON_RUN_AS_NODE=1"',
    `"${execPath}" "${cliEntryPath}" %*`,
    "endlocal & exit /b %ERRORLEVEL%",
    "",
  ].join("\r\n");
}

export function macCliShim(execPath: string, cliEntryPath: string): string {
  assertShimPath(execPath);
  assertShimPath(cliEntryPath);
  return [
    "#!/bin/sh",
    POSIX_MARKER_LINE,
    "ELECTRON_RUN_AS_NODE=1",
    "export ELECTRON_RUN_AS_NODE",
    `exec ${shellQuote(execPath)} ${shellQuote(cliEntryPath)} "$@"`,
    "",
  ].join("\n");
}

/** True when the file's second line is the shim marker. */
export function isOwnedCliShim(text: string): boolean {
  const secondLine = text.split(/\r?\n/u)[1];
  return secondLine === WINDOWS_MARKER_LINE || secondLine === POSIX_MARKER_LINE;
}
