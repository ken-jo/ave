import { useRef, type RefObject } from "react";
import { flushSync } from "react-dom";
import { createRoot, type Root } from "react-dom/client";
import { TooltipProvider } from "../../../src/components/ui/tooltip.js";
import { applyReasoningDelta, type ChatEntry, upsertStreamingAssistant } from "../../../src/lib/chat-stream-state.js";
import { ChatTranscript } from "../../../src/ui/renderer/components/ChatTranscript.js";
import { TranscriptRenderer } from "../../../src/ui/renderer/components/TranscriptRenderer.js";
import { useTranscriptView } from "../../../src/ui/renderer/state/transcript-view.js";
import { useChatScroll } from "../../../src/ui/renderer/hooks/use-chat-scroll.js";
import { historyToEntries, type PersistedHistoryMessage } from "../../../src/ui/renderer/utils/history.js";

const nextFrame = () => new Promise<number>(resolve => requestAnimationFrame(resolve));
const ports: RefObject<HTMLDivElement | null>[] = [];
const matches: number[] = [];
const actions = {
  isEntryStarred: () => null, onFork() {}, onReturnHere() {}, onToggleStar() {}, onRetryEffort() {}, onFeedback() {},
};
const edit = { editBusy: false, onEditSave() {} };
const search = { searchOpen: false, searchMatches: matches, searchMatchSet: new Set<number>(), searchIdx: 0, searchHighlight: "" };
let payloads: { messages: PersistedHistoryMessage[] }[] = [];
let data: ChatEntry[][];
let roots: Root[];

function Column({ index, streaming }: { index: number; streaming: boolean }) {
  const chatEndRef = useRef<HTMLDivElement>(null);
  const currentSessionId = `pane${index}`;
  const entries = data[index];
  const view = useTranscriptView({ tile: currentSessionId, scope: "main", lineage: currentSessionId });
  const { scrollViewportRef } = useChatScroll({
    view, entries, currentSessionId, chatEndRef, viewMode: null, searchOpen: false, searchMatches: matches, searchIdx: 0, hidden: false,
  });
  ports[index] = scrollViewportRef;
  return (
    <TooltipProvider>
      <ChatTranscript
        scrollViewportRef={scrollViewportRef} chatEndRef={chatEndRef} streaming={streaming}
        hasApiKey hasAskQuestions={false} loadedSkills={[]} suggestedRepliesActive={false} visibleEntries={entries}
        readingColumnClass="chat-reading-column mx-auto w-full max-w-(--reading-column-max)"
        transcriptEntries={<TranscriptRenderer
          view={view} entries={entries} currentSessionId={currentSessionId} streaming={streaming} actions={actions} edit={edit} search={search}
        />}
      />
    </TooltipProvider>
  );
}

function draw(index: number, streaming: boolean) {
  roots[index].render(<Column index={index} streaming={streaming} />);
}

async function prepare(count: number) {
  const input = await (await fetch("/data")).json();
  payloads = [input];
  for (let i = 1; i < count; i++) payloads.push(structuredClone(input));
}

function viewport(i: number) {
  const view = ports[i].current;
  if (!view) throw new Error("Missing viewport");
  return view;
}

async function mount() {
  const lastTurn = payloads[0].messages.length / 4 - 1;
  const start = performance.now();
  data = payloads.map(({ messages }) => historyToEntries(messages));
  const restored = performance.now();
  payloads = [];
  if (data.length === 4) document.body.style.flexWrap = "wrap";
  roots = data.map(() => {
    const parent = document.createElement("div");
    const layout = data.length === 4 ? "height:360px;flex:0 0 640px" : "height:720px;flex:1";
    parent.style.cssText = `${layout};min-width:0;container:chat-transcript/size`;
    document.body.appendChild(parent);
    return createRoot(parent);
  });
  flushSync(() => roots.forEach((_, i) => { draw(i, false); }));
  const committed = performance.now();
  await nextFrame();
  await nextFrame();
  for (let i = 0; i < data.length; i++) {
    const view = viewport(i);
    const tail = view.querySelector("[role=log]")?.lastElementChild?.previousElementSibling;
    const rect = tail?.getBoundingClientRect();
    const bounds = view.getBoundingClientRect();
    if (!tail?.textContent?.includes(`Summary ${lastTurn}`) || !rect || rect.top >= bounds.bottom || rect.bottom <= bounds.top
      || Math.abs(view.scrollHeight - view.scrollTop - view.clientHeight) > 2) {
      throw new Error("Last answer is not visible");
    }
  }
  const paint = () => performance.getEntriesByName("first-contentful-paint")[0]?.startTime;
  for (let i = 0; i < 20 && !paint(); i++) await nextFrame();
  const fcp = paint();
  if (!fcp || fcp < start) throw new Error("Invalid first contentful paint");
  return { restoreMs: restored - start, mountMs: committed - restored, fcpMs: fcp - start, dom: document.getElementsByTagName("*").length };
}

async function scrollFrames() {
  const view = viewport(0);
  const top = view.scrollTop;
  const frameMs = [];
  await nextFrame();
  let previous = performance.now();
  for (let i = 0; i < 54; i++) {
    view.scrollTop += i < 27 ? -240 : 240;
    const position = view.scrollTop;
    await nextFrame();
    const now = performance.now();
    if (i >= 4) frameMs.push(now - previous);
    previous = now;
    if (i === 26 && top - position < 6000) throw new Error("Insufficient scroll travel");
  }
  await nextFrame();
  return frameMs;
}

async function publish(iterations: number) {
  const history = data[0];
  async function series(reduce: (entries: ChatEntry[], text: string) => ChatEntry[]) {
    data[0] = [...history, { kind: "user", text: "continue", createdAt: 1800000000000 }];
    flushSync(() => draw(0, true));
    await nextFrame();
    await nextFrame();
    const times = [];
    for (let i = -1; i < iterations; i++) {
      const start = performance.now();
      data[0] = reduce(data[0], "word ".repeat(i + 2));
      flushSync(() => draw(0, true));
      if (i >= 0) times.push(performance.now() - start);
      await nextFrame();
    }
    return times;
  }
  return { textMs: await series(upsertStreamingAssistant), reasoningMs: await series(applyReasoningDelta) };
}

export const probe = { prepare, mount, scrollFrames, publish };
Object.assign(window, { transcriptProbe: probe });
