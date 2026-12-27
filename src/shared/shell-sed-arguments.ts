import type { PathEffect } from "../permissions/allowed-directories.js";

/** What a sed script does to files and programs. Operand and command spans run to the end of their line, verbatim and in script order. */
interface SedScriptFileAccess {
  /** True when the script reads or writes a named file, or executes. */
  hasWriteOrExec: boolean;
  fileOperands: { value: string; effect: "read" | "write" }[];
  /** Command lines the script runs with `e COMMAND`. */
  execCommands: string[];
  /** True when the script executes text that only exists while sed runs: `s///e`, or a bare `e`. */
  hasDynamicExec: boolean;
  /** Set when any part of the script is outside the grammar below; the other fields then hold only what was recovered. */
  incomplete?: true;
}

interface SedScriptFindings {
  files: { value: string; effect: "read" | "write"; at: number }[];
  commands: { value: string; at: number }[];
  dynamic: boolean;
  complete: boolean;
}

const BLANK = /[ \t\r]/u;

function skipBlanks(script: string, start: number): number {
  let i = start;
  while (i < script.length && BLANK.test(script.charAt(i))) i += 1;
  return i;
}

function lineEnd(script: string, start: number): number {
  const end = script.indexOf("\n", start);
  return end < 0 ? script.length : end;
}

/** End of a bracket expression that starts at `[`, or -1 when it does not close on this line. */
function bracketEnd(script: string, start: number): number {
  let i = start + 1;
  if (script[i] === "^") i += 1;
  if (script[i] === "]") i += 1;
  while (i < script.length && script[i] !== "\n") {
    if (script[i] === "]") return i + 1;
    const kind = script[i + 1];
    if (script[i] === "[" && (kind === ":" || kind === "." || kind === "=")) {
      const close = script.indexOf(`${kind}]`, i + 2);
      if (close < 0) return -1;
      i = close + 2;
    } else i += 1;
  }
  return -1;
}

/** Index just past the closing delimiter, or -1. A backslash protects the next character; `brackets` also protects bracket expressions. */
function delimitedEnd(script: string, start: number, delimiter: string, brackets: boolean): number {
  let i = start;
  while (i < script.length) {
    const ch = script.charAt(i);
    if (ch === "\n") return -1;
    if (ch === delimiter) return i + 1;
    if (ch === "\\") i += 2;
    else if (brackets && ch === "[") {
      i = bracketEnd(script, i);
      if (i < 0) return -1;
    } else i += 1;
  }
  return -1;
}

/** End of one address, `start` when there is none, or -1 when it is malformed. */
function addressEnd(script: string, start: number, second: boolean, brackets: boolean): number {
  const ch = script[start];
  if (ch === "$") return start + 1;
  if (ch === "/" || ch === "\\") {
    const delimiter = ch === "/" ? ch : script[start + 1];
    if (delimiter === undefined || delimiter === "\n" || delimiter === "\\") return -1;
    let end = delimitedEnd(script, start + (ch === "/" ? 1 : 2), delimiter, brackets);
    while (end >= 0 && (script[end] === "I" || script[end] === "M")) end += 1;
    return end;
  }
  const number = (second ? /[+~]?\d+(?:~\d+)?/uy : /\d+(?:~\d+)?/uy);
  number.lastIndex = start;
  return number.test(script) ? number.lastIndex : start;
}

/** Index of the command letter after addresses and `!`, or -1. */
function commandStart(script: string, start: number, brackets: boolean): number {
  let i = addressEnd(script, start, false, brackets);
  if (i < 0) return -1;
  if (i > start) {
    i = skipBlanks(script, i);
    if (script[i] === ",") {
      const second = skipBlanks(script, i + 1);
      i = addressEnd(script, second, true, brackets);
      if (i <= second) return -1;
    }
  }
  i = skipBlanks(script, i);
  while (script[i] === "!") i = skipBlanks(script, i + 1);
  return i;
}

/** Index after a command that must end here, or -1 when something else follows it. */
function commandEnd(script: string, start: number): number {
  const i = skipBlanks(script, start);
  if (i >= script.length || script[i] === "}" || script[i] === "#") return i;
  return script[i] === ";" || script[i] === "\n" ? i + 1 : -1;
}

/** Start of the first line after `start` that no sed can take as text of `a`, `i` or `c`. A blank after the backslash is included. */
function textLimit(script: string, start: number): number {
  let end = lineEnd(script, start);
  while (end < script.length && /(?:^|\\)[ \t\r]*$/u.test(script.slice(start, end))) {
    start = end + 1;
    end = lineEnd(script, start);
  }
  return end;
}

/**
 * End of the lines that every sed takes as text: those after a backslash and a newline, and after each text line that ends in
 * a backslash. `start` when there are none. A newline in `partEnds` joins two script parts, where the text can stop.
 */
function sharedTextEnd(script: string, start: number, partEnds: ReadonlySet<number>): number {
  let end = skipBlanks(script, start) + 1;
  if (script[end - 1] !== "\\" || script[end] !== "\n") return start;
  while (end < script.length && !partEnds.has(end)) {
    const line = end + 1;
    end = lineEnd(script, line);
    if (!/(?:^|[^\\])(?:\\\\)*\\$/u.test(script.slice(line, end))) break;
  }
  return end;
}

/** With `partEnds`, lines that every sed takes as text run nothing; without it they are read as commands like all others. */
function parseSedScript(script: string, brackets: boolean, gnu: boolean, partEnds?: ReadonlySet<number>): SedScriptFindings {
  const found: SedScriptFindings = { files: [], commands: [], dynamic: false, complete: true };
  const labels = new Set<string>();
  const branches: string[] = [];
  let possibleTextEnd = 0;
  let certainTextEnd = 0;

  const takeFile = (start: number, effect: "read" | "write"): number => {
    const end = lineEnd(script, start);
    const value = script.slice(start, end).trim();
    if (value.length === 0) return -1;
    found.files.push({ value, effect, at: start - 1 });
    return end;
  };
  const substitute = (start: number): number => {
    const delimiter = script[start + 1];
    if (delimiter === undefined || delimiter === "\\" || delimiter === "\n") return -1;
    const pattern = delimitedEnd(script, start + 2, delimiter, brackets);
    let i = pattern < 0 ? -1 : delimitedEnd(script, pattern, delimiter, false);
    if (i < 0) return -1;
    while (i < script.length && /[gpiImM0-9 \t\r]/u.test(script.charAt(i))) i += 1;
    if (script[i] === "w") return takeFile(i + 1, "write");
    if (script[i] === "e" && gnu) {
      if (start >= certainTextEnd) found.dynamic = true;
      const end = script.slice(i).search(/[;\n]/u);
      return end < 0 ? script.length : i + end;
    }
    return commandEnd(script, i);
  };
  const command = (i: number): number => {
    const letter = script[i];
    switch (letter) {
      case undefined: return -1;
      case "#": return lineEnd(script, i);
      case "{": return i + 1;
      case "}": {
        const end = commandEnd(script, i + 1);
        return end < 0 ? i + 1 : end;
      }
      case "=": case "d": case "D": case "g": case "G": case "h": case "H": case "n": case "N":
      case "p": case "P": case "x": case "z": case "F":
        return commandEnd(script, i + 1);
      case "l": case "L": case "q": case "Q": {
        const argument = /[ \t]*\d*/uy;
        argument.lastIndex = i + 1;
        argument.test(script);
        return commandEnd(script, argument.lastIndex);
      }
      case "a": case "i": case "c":
        // Where the text ends depends on the sed, so the lines after the first one are read as commands too.
        possibleTextEnd = Math.max(possibleTextEnd, textLimit(script, i + 1));
        if (partEnds) certainTextEnd = Math.max(certainTextEnd, sharedTextEnd(script, i + 1, partEnds));
        return lineEnd(script, i);
      case ":": case "b": case "t": case "T": {
        const label = (letter === ":" ? /[ \t]*([^\s;]*)/uy : /[ \t]*([^\s;}]*)/uy);
        label.lastIndex = i + 1;
        const name = label.exec(script)?.[1] ?? "";
        if (letter === ":") labels.add(name);
        else if (name.length > 0 && i >= possibleTextEnd) branches.push(name);
        return letter === ":" && name.length === 0 ? -1 : commandEnd(script, label.lastIndex);
      }
      case "y": {
        const delimiter = script[i + 1];
        if (delimiter === undefined || delimiter === "\\" || delimiter === "\n") return -1;
        const from = delimitedEnd(script, i + 2, delimiter, false);
        const to = from < 0 ? -1 : delimitedEnd(script, from, delimiter, false);
        return to < 0 ? -1 : commandEnd(script, to);
      }
      case "s": return substitute(i);
      case "r": return takeFile(i + 1, "read");
      case "w": return takeFile(i + 1, "write");
      case "R": return gnu ? takeFile(i + 1, "read") : -1;
      case "W": return gnu ? takeFile(i + 1, "write") : -1;
      case "e": {
        if (!gnu) return -1;
        const end = lineEnd(script, i);
        const value = script.slice(i + 1, end).trim();
        if (i < certainTextEnd) return end;
        if (value.length > 0) found.commands.push({ value, at: i });
        else found.dynamic = true;
        return end;
      }
      default: return -1;
    }
  };

  let i = 0;
  while (i < script.length) {
    if (/[\s;]/u.test(script.charAt(i))) { i += 1; continue; }
    const letter = commandStart(script, i, brackets);
    const next = letter < 0 ? -1 : command(letter);
    if (next >= 0) { i = next; continue; }
    // Outside the grammar: the script is no longer understood, but later commands still name files worth checking.
    if (i >= possibleTextEnd) found.complete = false;
    const separator = script.slice(i + 1).search(/[;}\n]/u);
    if (separator < 0) break;
    i += separator + 2;
  }
  if (branches.some(label => !labels.has(label))) found.complete = false;
  return found;
}

/** Sed versions differ on whether a delimiter inside a bracket expression ends the pattern, so both are read. `files` has those of both. */
function readSedScript(script: string, gnu: boolean, partEnds: ReadonlySet<number> = new Set()): { primary: SedScriptFindings; files: SedScriptFindings["files"] } {
  const bracketed = parseSedScript(script, true, gnu, partEnds);
  const flat = parseSedScript(script, false, gnu, partEnds);
  const primary = bracketed.complete || !flat.complete ? bracketed : flat;
  return { primary, files: [...primary.files, ...(primary === flat ? bracketed : flat).files] };
}

const SINGLE_LETTER_COMMANDS = "}pdq=lnNgGhHxDP";
const DELIMITERS = "/|,#:@!%+~_.=;";

/**
 * A closed grammar for one script part: addresses, blocks, commands of one letter, `s` with the flags g, p, i, I and digits,
 * `y`, and labels with their branches. A bracket expression protects the delimiter; the reading in which it does not must name
 * no file or program either. A label can run to the end of its line, so with a label no command may go on after a newline.
 */
function isReadPart(part: string): boolean {
  const flat = parseSedScript(part, false, true);
  if (flat.files.length > 0 || flat.commands.length > 0 || flat.dynamic) return false;
  let endsDiffer = false;
  let hasLabel = false;
  let hasLineBreak = false;
  let i = 0;
  while (i < part.length) {
    if (" \t\n;".includes(part.charAt(i))) { i += 1; continue; }
    const at = commandStart(part, i, true);
    if (at < 0 || at >= part.length || part.slice(i, at).includes("\n")) return false;
    endsDiffer ||= at !== commandStart(part, i, false);
    const letter = part.charAt(at);
    if (letter === "{") { i = at + 1; continue; }
    let end = at + 1;
    if (letter === ":" || letter === "b" || letter === "t") {
      const label = /[ \t]*(\w*)/uy;
      label.lastIndex = end;
      if (label.exec(part)?.[1] === "" && letter === ":") return false;
      end = label.lastIndex;
      hasLabel = true;
    } else if (letter === "s" || letter === "y") {
      const delimiter = part.charAt(end);
      if (delimiter === "" || !DELIMITERS.includes(delimiter)) return false;
      const middle = delimitedEnd(part, end + 1, delimiter, letter === "s");
      if (middle < 0 || part.slice(at, middle).includes("\n")) return false;
      endsDiffer ||= middle !== delimitedEnd(part, end + 1, delimiter, false);
      end = delimitedEnd(part, middle, delimiter, false);
      if (end < 0) return false;
      if (part.slice(middle, end).includes("\n")) {
        if (letter === "y") return false;
        hasLineBreak = true;
      }
      while (letter === "s" && /[gpiI0-9]/u.test(part.charAt(end))) end += 1;
    } else if (!SINGLE_LETTER_COMMANDS.includes(letter)) return false;
    i = commandEnd(part, end);
    if (i < 0) return false;
  }
  return !((hasLabel || endsDiffer) && hasLineBreak);
}

/** Options n, E, r, s, u, z and e before the operands, and script parts that each fit the grammar on their own. Everything else is not a proven read. */
function isProvenRead(argv: readonly string[]): boolean {
  const parts: string[] = [];
  let index = 1;
  for (; index < argv.length; index += 1) {
    const token = argv[index] ?? "";
    if (token === "-" || !token.startsWith("-")) break;
    const option = /^-[nErsuz]*(?:e([\s\S]*))?$/u.exec(token);
    if (option === null) return false;
    if (option[1] === undefined) continue;
    if (option[1] === "") index += 1;
    const part = option[1] || argv[index];
    if (part === undefined) return false;
    parts.push(part);
  }
  if (parts.length === 0) {
    const script = argv[index];
    if (script === undefined) return false;
    parts.push(script);
    index += 1;
  }
  return parts.every(isReadPart) && argv.slice(index).every((operand) => operand === "-" || !operand.startsWith("-"));
}

export function inspectSedScriptFileAccess(script: string): SedScriptFileAccess {
  const { primary } = readSedScript(script, true);
  return {
    hasWriteOrExec: primary.files.length > 0 || primary.commands.length > 0 || primary.dynamic,
    fileOperands: primary.files.map(({ value, effect }) => ({ value, effect })),
    execCommands: primary.commands.map(({ value }) => value),
    hasDynamicExec: primary.dynamic,
    ...(primary.complete ? {} : { incomplete: true as const }),
  };
}

const GNU_LONG_FLAGS: ReadonlySet<string> = new Set([
  "--quiet", "--silent", "--debug", "--follow-symlinks", "--posix", "--binary", "--regexp-extended",
  "--separate", "--sandbox", "--unbuffered", "--null-data", "--zero-terminated",
]);
const GNU_SHORT_OPTIONS = "nErsuzbefil";
const GNU_SHORT_FLAGS = "nErsuzb";
const BSD_SHORT_OPTIONS = "nErsuaefiIl";
const BSD_SHORT_FLAGS = "nErsual";

interface SedReading {
  /** `refused`: this sed stops with a usage error. `unclear`: an option or a value is outside the grammar. */
  options: "understood" | "refused" | "unclear";
  programs: { value: string; index: number }[];
  scriptFiles: { value: string; index: number }[];
  nonPathIndices: Set<number>;
  inPlace: boolean;
  /** BSD only: `-i` took the next argument as its suffix, which GNU reads as the script. */
  suffixArgument: boolean;
  /** Only where options stop at the first operand: an argument after the first operand looks like an option but is a file name. */
  lateOption: boolean;
}

/** Bind every argument the way one sed family does. */
function readSedArguments(argv: readonly string[], gnu: boolean, stopsAtOperand = !gnu): SedReading {
  const reading: SedReading = { options: "understood", programs: [], scriptFiles: [], nonPathIndices: new Set(), inPlace: false,
    suffixArgument: false, lateOption: false };
  const { programs, scriptFiles, nonPathIndices } = reading;
  const flag = (state: "refused" | "unclear") => { if (reading.options !== "unclear") reading.options = state; };
  const operands: number[] = [];
  let informational = false;
  let index = 1;
  const takeValue = (option: string, attached: string | undefined): void => {
    const at = index;
    let value = attached;
    if (value === undefined) {
      value = argv[index + 1];
      if (value === undefined) { flag("unclear"); return; }
      index += 1;
    }
    if (option === "e" || option === "f") {
      nonPathIndices.add(at).add(index);
      (option === "e" ? programs : scriptFiles).push({ value, index });
    } else {
      if (index !== at) nonPathIndices.add(index);
      // GNU can place the backup elsewhere when its suffix names a directory.
      if (option === "i" && attached?.includes("/")) flag("unclear");
    }
  };
  const readLong = (token: string): void => {
    const equals = token.indexOf("=");
    const name = equals < 0 ? token : token.slice(0, equals);
    const attached = equals < 0 ? undefined : token.slice(equals + 1);
    if (name === "--expression") takeValue("e", attached);
    else if (name === "--file") takeValue("f", attached);
    else if (name === "--line-length") takeValue("l", attached);
    else if (name === "--in-place") {
      reading.inPlace = true;
      if (attached !== undefined) takeValue("i", attached);
    } else if (token === "--help" || token === "--version") informational = true;
    else if (!GNU_LONG_FLAGS.has(token)) flag("unclear");
  };
  const readShort = (token: string): void => {
    for (let position = 1; position < token.length; position += 1) {
      const letter = token.charAt(position);
      const attached = token.slice(position + 1) || undefined;
      if (!(gnu ? GNU_SHORT_OPTIONS : BSD_SHORT_OPTIONS).includes(letter)) {
        flag((gnu ? BSD_SHORT_OPTIONS : GNU_SHORT_OPTIONS).includes(letter) ? "refused" : "unclear");
        return;
      }
      if ((gnu ? GNU_SHORT_FLAGS : BSD_SHORT_FLAGS).includes(letter)) continue;
      if (letter === "i" || letter === "I") {
        reading.inPlace = true;
        // GNU takes a backup suffix only when it is attached; BSD always takes one.
        if (gnu && attached === undefined) return;
        reading.suffixArgument = attached === undefined;
        takeValue("i", attached);
      } else takeValue(letter, attached);
      return;
    }
  };

  for (; index < argv.length; index += 1) {
    const token = argv[index] ?? "";
    if (token === "--") {
      for (index += 1; index < argv.length; index += 1) operands.push(index);
    } else if (!token.startsWith("-") || token === "-") {
      operands.push(index);
      // BSD stops reading options at the first operand; GNU goes on unless it is told to follow the standard.
      if (stopsAtOperand) {
        for (index += 1; index < argv.length; index += 1) {
          operands.push(index);
          reading.lateOption ||= /^-./u.test(argv[index] ?? "");
        }
      }
    } else {
      nonPathIndices.add(index);
      if (!token.startsWith("--")) readShort(token);
      else if (gnu) readLong(token);
      else flag("refused");
    }
  }
  const first = operands[0];
  if (first !== undefined && programs.length === 0 && scriptFiles.length === 0 && !informational) {
    programs.push({ value: argv[first] ?? "", index: first });
    nonPathIndices.add(first);
  }
  return reading;
}

const UNREAD_ARGUMENTS = "Dynamic path: the files this sed command writes cannot be determined from its options and script.";

/**
 * The one parser of a sed command: its options, its script and every file and program they name. GNU and BSD sed bind some
 * options differently, so a command is read both ways and every reading contributes the files it names. Whether the command
 * only reads is decided apart from that, by a closed grammar.
 */
export function classifySedArgumentSlots(argv: readonly string[]) {
  const bind = (gnu: boolean, stopsAtOperand?: boolean) => {
    const reading = readSedArguments(argv, gnu, stopsAtOperand);
    // sed joins its script parts with newlines, so a block, label or replacement may continue in the next one.
    const starts: number[] = [];
    let script = "";
    for (const program of reading.programs) {
      if (starts.length > 0) script += "\n";
      starts.push(script.length);
      script += program.value;
    }
    const { primary, files } = readSedScript(script, gnu, new Set(starts.slice(1).map(start => start - 1)));
    const indexAt = (at: number): number => reading.programs[starts.findLastIndex(start => start <= at)]?.index ?? 0;
    // Each part is also read on its own: where one sed continues a command into the next part, another starts a new one.
    const named = [
      ...files.map(({ value, effect, at }) => ({ value, effect, index: indexAt(at) })),
      ...(starts.length < 2 ? [] : reading.programs.flatMap(({ value: part, index }) =>
        readSedScript(part, gnu).files.map(({ value, effect }) => ({ value, effect, index })))),
    ];
    return { ...reading, script, primary, named, understood: reading.options === "understood" && primary.complete, indexAt };
  };
  const readings = [bind(true), bind(false)];
  const [gnuReading, bsdReading] = readings as [(typeof readings)[number], (typeof readings)[number]];
  // Options after the first operand are options to GNU, and a word with a blank is likelier a script than a file name:
  // when GNU reads either one and it is not understood, the BSD reading alone does not settle the command.
  if (!gnuReading.understood && (bsdReading.lateOption || gnuReading.options === "understood" && /\s/u.test(gnuReading.script))) {
    bsdReading.understood = false;
  }
  const accepted = readings.filter(reading => reading.options !== "refused");
  // `sed -i SCRIPT FILE`: a file name without a blank is not taken for a BSD script.
  const editsFile = gnuReading.understood && gnuReading.script.length > 0 && bsdReading.suffixArgument && !/\s/u.test(bsdReading.script);
  const understood = accepted.filter(reading => reading.understood && !(editsFile && reading === bsdReading));
  const used = understood.length > 0 ? understood : accepted.slice(0, 1);
  const shared = (select: (reading: (typeof readings)[number]) => Iterable<number>): Set<number> => {
    const [head, ...rest] = used.map(reading => new Set(select(reading)));
    return new Set([...(head ?? [])].filter(index => rest.every(indices => indices.has(index))));
  };

  const extraCandidates: { value: string; index: number; effect?: PathEffect }[] = [];
  const nestedCommands: { value: string; index: number }[] = [];
  let dynamicExecution: string | null = null;
  const naming = accepted.filter(reading => !(editsFile && reading === bsdReading));
  if (bsdReading.lateOption) naming.push(bind(true, true));
  for (const { scriptFiles, named } of naming) {
    for (const candidate of [...scriptFiles, ...named]) {
      if (!extraCandidates.some(known => known.value === candidate.value && known.index === candidate.index)) extraCandidates.push(candidate);
    }
  }
  for (const { primary, indexAt, script } of used) {
    for (const { value, at } of primary.commands) {
      if (!nestedCommands.some(known => known.value === value && known.index === indexAt(at))) nestedCommands.push({ value, index: indexAt(at) });
    }
    if (primary.dynamic) {
      dynamicExecution ??= `Dynamic path: \`sed\` script \`${script}\` executes text that only exists while sed runs ` +
        "(`s///e`, or `e` with no command, run the pattern space), so the paths it uses cannot be " +
        "checked beforehand. Put the command in the shell call itself instead.";
    }
  }
  const unreadOptions = understood.length === 0 && accepted.some(reading => reading.options === "unclear");
  if (unreadOptions) dynamicExecution ??= UNREAD_ARGUMENTS;
  return {
    nonPathIndices: shared(reading => reading.nonPathIndices),
    programIndices: shared(reading => reading.programs.map(program => program.index)),
    extraCandidates,
    nestedCommands,
    dynamicExecution,
    readOnly: understood.length > 0 && isProvenRead(argv),
    inPlace: used.some(reading => reading.inPlace),
    ...(unreadOptions ? { unknownWriteTarget: UNREAD_ARGUMENTS } : {}),
    // The caller knows the words: a script with an expanded value is already reported there as unresolved.
    ...(understood.length === 0 && !unreadOptions ? { unreadProgram: UNREAD_ARGUMENTS } : {}),
  };
}
