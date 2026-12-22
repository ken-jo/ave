import { createContext, useContext, useMemo, useReducer, useState } from "react";
import { Dialog, DialogContent, DialogTitle } from "../../../components/ui/dialog.js";
import { Button } from "../../../components/ui/button.js";
import { useTranslation } from "../../../i18n/react.js";
import { blockEnd, lineOffset, type Transfer } from "../../../shared/transcript-blocks.js";
import { contentMatch } from "../state/transcript-find.js";

// Only the number of revealed blocks survives eviction. Weak keys keep
// replaced entries and payloads out of the view's retained state.
export const ProgressiveBlocksContext = createContext<WeakMap<object, number> | undefined>(undefined);

export const ContentTransferContext = createContext<{ sessionId: string; transfer?: Transfer; query?: string; sensitive?: boolean } | undefined>(undefined);

// Match against the entire display text, then take a bounded excerpt. Searching
// each progressive block separately would lose matches across block edges.
export function useContentMatch(text: string, enabled = true) {
  const owner = useContext(ContentTransferContext);
  const query = enabled ? owner?.query : undefined;
  const sensitive = owner?.sensitive;
  return useMemo(() => query ? contentMatch(text, query, sensitive) : undefined, [query, sensitive, text]);
}

function LargeContentDialog({ text, close }: { text: string; close: () => void }) {
  const { t } = useTranslation();
  const owner = useContext(ContentTransferContext);
  const [query, setQuery] = useState("");
  const [start, setStart] = useState(0);
  const [miss, setMiss] = useState(false);
  const [hit, setHit] = useState(-1);
  const [failed, setFailed] = useState(false);
  const end = blockEnd(text, start);
  const find = () => {
    const index = text.indexOf(query, hit + 1);
    const next = index === -1 ? text.indexOf(query) : index;
    setMiss(next === -1);
    setHit(next);
    if (next >= 0) setStart(next);
  };
  const save = async () => {
    if (!owner?.transfer) return;
    try {
      const result = await owner.transfer({ sessionId: owner.sessionId, action: "save", text });
      setFailed(!result.ok && result.error !== "cancelled");
    } catch { setFailed(true); }
  };
  return <Dialog open onOpenChange={open => { if (!open) close(); }}>
    <DialogContent className="max-w-3xl" aria-describedby={undefined}>
      <DialogTitle>{t("transcriptContent.open")}</DialogTitle>
      <div className="flex flex-wrap items-center gap-2">
        <input aria-label={t("unifiedSearchPanel.searchAriaLabel")} value={query}
          onChange={event => { setQuery(event.target.value); setHit(-1); setMiss(false); }}
          onKeyDown={event => { if (!event.nativeEvent.isComposing && event.key === "Enter" && query) find(); }} />
        <Button disabled={!query} onClick={find}>{t("transcriptContent.find")}</Button>
        <label>{t("transcriptContent.line")} <input type="number" min={1} className="w-20"
          onChange={event => { setStart(lineOffset(text, event.target.valueAsNumber)); setHit(-1); }} /></label>
        {owner?.transfer && <Button onClick={save}>{t("common.save")}</Button>}
        {miss && <span role="status">{t("transcriptContent.noMatch")}</span>}
        {failed && <span role="alert">{t("transcriptContent.failed")}</span>}
      </div>
      <pre key={start} className="max-h-[60vh] overflow-auto whitespace-pre-wrap break-words text-dense">
        {hit === start ? <><mark>{text.slice(start, Math.min(end, start + query.length))}</mark>{text.slice(start + query.length, end)}</> : text.slice(start, end)}
      </pre>
      <Button disabled={end === text.length} onClick={() => setStart(end)}>{t("transcriptContent.next")}</Button>
    </DialogContent>
  </Dialog>;
}

// Render source as source. Independent Markdown parsers cannot share a list,
// footnote definition or fence across arbitrary block boundaries.
export function ProgressiveContent({
  text, source, searchable = true,
  renderSlice = (start, end, match) => match
    ? <>{text.slice(start, match.start)}<mark data-transcript-hit="">{text.slice(match.start, match.end)}</mark>{text.slice(match.end, end)}</>
    : text.slice(start, end),
}: {
  text: string;
  source?: object;
  searchable?: boolean;
  renderSlice?: (start: number, end: number, match?: { start: number; end: number }) => React.ReactNode;
}) {
  const { t } = useTranslation();
  const [open, setOpen] = useState(false);
  const match = useContentMatch(text, searchable);
  const progress = useContext(ProgressiveBlocksContext);
  const [localBlocks, showMore] = useReducer((count: number) => count + 1, 1);
  const blocks = source && progress ? progress.get(source) ?? 1 : localBlocks;
  const handleMore = () => {
    if (source) progress?.set(source, blocks + 1);
    showMore();
  };
  const end = useMemo(() => {
    let cursor = 0;
    for (let i = 0; i < blocks && cursor < text.length; i++) cursor = blockEnd(text, cursor);
    return cursor;
  }, [text, blocks]);
  return <>
    <span className="whitespace-pre-wrap break-words [overflow-wrap:anywhere]">
      {renderSlice(0, end, match && match.end <= end ? match : undefined)}
    </span>
    {match && match.end > end && (
      <span data-transcript-excerpt="" className="block whitespace-pre-wrap break-words [overflow-wrap:anywhere]">
        {"\u2026"}{renderSlice(match.start, blockEnd(text, match.end), match)}
      </span>
    )}
    <span className="flex gap-2">
      {end < text.length && <Button size="sm" onClick={handleMore}>{t("transcriptContent.more")}</Button>}
      <Button size="sm" onClick={() => setOpen(true)}>{t("transcriptContent.open")}</Button>
    </span>
    {open && <LargeContentDialog text={text} close={() => setOpen(false)} />}
  </>;
}
