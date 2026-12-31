// Bound the number of separate Markdown processors for long answers.
const MIN_SECTION_CHARS = 1_024;
// The opening sections stay small: until frame batching starts, every delta reparses the open one.
const EARLY_SECTION_CHARS = 256;
const EARLY_CHARS = 4_096;

// A flush-left heading, pipe row or letter after a blank line closes every list, quote and table before it.
const SECTION_START = /^(?:#{1,6}[ \t]|\||\p{L})/u;
const FENCE = /^([ \t]*)(`{3,}(?!.*`)|~{3,})(.*)$/u;
// These HTML blocks go on across blank lines, also inside a quote or list item, as does a fence on the line of a list marker.
const LASTING_BLOCK =
  /^[\s>]*(?:(?:[-*+]|\d+[.)])\s+)*<(?:[!?]|(?:script|pre|style|textarea)\b)|^[\s>]*(?:(?:[-*+]|\d+[.)])\s+)+(?:```|~~~)/iu;

/** Markdown counts only spaces and tabs as blank, unlike `trim()`. */
const BLANK = /^[ \t]*$/u;

/**
 * Offsets at which `text` can be handed to separate Markdown parsers and still give the document one parser gives.
 * Appending text never moves an earlier offset, except when a link definition or footnote arrives: it can change any
 * earlier `[`, so everything from the first one on goes back to a single parser.
 */
export function markdownSectionStarts(text: string): number[] {
  const starts = [0];
  let start = 0;
  let offset = 0;
  let fence: { indent: string; marker: string } | undefined;
  let splitting = true;
  let afterBlank = false;
  let inHtml = false;
  let defines = text.includes("\r");
  for (const line of defines ? [] : text.split("\n")) {
    const mark = FENCE.exec(line);
    if (fence && splitting) {
      const { indent, marker } = fence;
      if (indent && !BLANK.test(line) && !line.startsWith(indent)) splitting = false;
      else if (mark && mark[2][0] === marker[0] && mark[2].length >= marker.length && BLANK.test(mark[3])) {
        // A flush-left fence closes with up to three spaces. Inside a list only the same indent is certain.
        if (indent ? mark[1] === indent : /^ {0,3}$/u.test(mark[1])) fence = undefined;
        else if (indent) splitting = false;
      }
      if (indent && line.includes("]:")) defines = true;
    } else {
      if (line.includes("]:")) defines = true;
      // A fence inside an HTML block is plain text, so what follows it is not known.
      if (LASTING_BLOCK.test(line) || (mark && inHtml)) splitting = false;
      else if (mark) fence = { indent: mark[1], marker: mark[2] };
      else if (splitting && afterBlank && SECTION_START.test(line)) {
        const size = start < EARLY_CHARS ? EARLY_SECTION_CHARS : MIN_SECTION_CHARS;
        if (offset - start >= size && text.slice(start, offset).trim()) {
          starts.push(offset);
          start = offset;
        }
      }
    }
    if (defines) break;
    afterBlank = line === "";
    if (BLANK.test(line)) inHtml = false;
    else if (/^[\s>]*</u.test(line)) inHtml = true;
    offset += line.length + 1;
  }
  if (!defines) return starts;
  const reference = text.search(/\[|\r/u);
  return starts.filter((next) => next === 0 || next <= reference);
}
