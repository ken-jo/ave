const ENTITIES: Readonly<Record<string, string>> = { lt: "<", gt: ">", quot: '"', apos: "'", amp: "&" };

/**
 * The output of a PowerShell command with its errors as the lines they were. With its error stream redirected, Windows PowerShell writes
 * them as XML records (`#< CLIXML`), one for each line of its window, which hides every path that is broken over two of them.
 */
export function withPowerShellErrorLines(output: string): string {
  const start = output.indexOf("#< CLIXML");
  if (start < 0) return output;
  return output.slice(0, start) + output.slice(start)
    .replace(/#< CLIXML\r?\n?|<\/?Objs\b[^>]*>/gu, "")
    .replace(/<S S="\w+">([^<]*)<\/S>/gu, (_record, text: string) => text
      .replace(/_x([\dA-F]{4})_/giu, (_code, hex: string) => String.fromCharCode(Number.parseInt(hex, 16)))
      .replace(/&(lt|gt|quot|apos|amp);/gu, (_entity, name: string) => ENTITIES[name] ?? ""));
}
