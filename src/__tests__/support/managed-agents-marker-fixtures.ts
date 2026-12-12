const BEGIN = "<!-- AVE:BEGIN MANAGED build=1.2.3 -->";
const END = "<!-- AVE:END MANAGED -->";
const PAIR = `${BEGIN}\nManaged instructions\n${END}`;

export const INVALID_MANAGED_AGENTS_MARKER_CASES = [
  ["fenced example", `${PAIR}\r\n\r\n~~~md\r\n${PAIR.replaceAll("\n", "\r\n")}\r\n~~~\r\n한글`],
  ["list example", `${PAIR}\n\n10. Example\n\n    ~~~md\n    ${END}\n    ~~~\n`],
  ["paragraph-continuation fence", `Intro\n2. Continuation\n   ~~~md\n${PAIR}\n   ~~~\n\n${PAIR}\n`],
  ["four-space shifted close", `${BEGIN}\r\nManaged instructions\r\n    ${END}\r\nUser instructions 한글\r\n${END}`],
  ["four-space indented example", `${PAIR}\n\nIntro\n2. Continuation\n\n    ${BEGIN}\n    Example\n    ${END}\n`],
  ["second pair", `${PAIR}\n\n${PAIR}\n`],
  ["inline malformed delimiter", `${PAIR}\nUser instructions with <!--\tAVE:END near the middle.\n`],
] as const;
