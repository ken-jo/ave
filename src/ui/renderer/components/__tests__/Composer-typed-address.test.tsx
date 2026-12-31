// @vitest-environment jsdom
import "../../../../../test/renderer/setup.js";
import { createRef, useState, type RefObject } from "react";
import { act, fireEvent, render, screen } from "@testing-library/react";
import { describe, expect, it, vi } from "vitest";
import { Composer, type ComposerHandle } from "../Composer.js";

const SITE = "http://localhost:3000";

interface Setup { conversation?: string; prefilled?: string; suggestion?: string; history?: string[] }

function Harness({ conversation = "one", prefilled = "", suggestion, history, composer, onSet }: Setup & {
  composer: RefObject<ComposerHandle | null>; onSet: (set: (text: string) => void) => void;
}) {
  const [text, setText] = useState(prefilled);
  onSet(setText);
  return (
    <Composer
      ref={composer} conversationId={conversation} text={text} onTextChange={setText} attachments={[]} onAttachmentsChange={() => undefined} allocateN={() => 1}
      saveClipboardImage={vi.fn(async () => ({ ok: false }))} onSend={vi.fn()} promptHistory={history}
      suggestedReplies={suggestion === undefined ? undefined : { text: suggestion, isDismissed: false, onAccept: vi.fn(), onDismiss: vi.fn() }}
    />
  );
}

function open(setup: Setup = {}) {
  const composer = createRef<ComposerHandle>();
  let set: (text: string) => void = () => undefined;
  const view = (conversation?: string) => <Harness {...setup} {...(conversation ? { conversation } : {})} composer={composer} onSet={(next) => { set = next; }} />;
  const { unmount, rerender } = render(view());
  const field = screen.getByRole<HTMLTextAreaElement>("textbox");
  const enter = (inputType: string) => (text: string, at = field.value.length) =>
    fireEvent.input(field, { target: { value: field.value.slice(0, at) + text + field.value.slice(at) }, inputType });
  return {
    field, unmount, paste: enter("insertFromPaste"),
    visit: (conversation: string) => rerender(view(conversation)),
    pasteOver: (selected: string, text: string) => {
      const at = field.value.indexOf(selected);
      field.setSelectionRange(at, at + selected.length);
      fireEvent.paste(field, { clipboardData: { items: [], files: [], types: ["text/plain"], getData: () => text } });
      fireEvent.input(field, { target: { value: field.value.replace(selected, text) }, inputType: "insertFromPaste" });
    }, drop: enter("insertFromDrop"), compose: enter("insertCompositionText"),
    type: (text: string) => { for (const key of text) enter("insertText")(key); },
    cut: (text: string) => fireEvent.input(field, { target: { value: field.value.replace(text, "") }, inputType: "deleteContentBackward" }),
    prefill: (text: string) => act(() => set(text)),
    addresses: () => composer.current?.typedAddresses?.(),
  };
}

describe("the addresses that a composer reports as typed", () => {
  it("reports one typed key by key, also with other text around it", () => {
    const composer = open();
    composer.paste("a log line ");
    composer.type(`use ${SITE}`);
    composer.compose("에서");
    expect(composer.addresses()).toEqual(["localhost 3000"]);
  });

  it.each<[string, (composer: ReturnType<typeof open>) => void, Parameters<typeof open>[0]?]>([
    ["a suggestion taken with Tab", ({ field }) => { fireEvent.keyDown(field, { key: "Tab" }); expect(field.value).toContain(SITE); }, { suggestion: `open ${SITE} now` }],
    ["a prefilled draft", ({ type }) => type(" please"), { prefilled: `Fix the memory "${SITE}"` }],
    ["a draft that the app put in place of the user's", ({ type, prefill }) => { type("open "); prefill(`Fix the memory "${SITE}"`); }],
    ["a paste with more in it", ({ paste }) => { paste(`the server runs at ${SITE}`); }],
    ["a paste of two addresses", ({ paste }) => { paste(`${SITE}\n${SITE}1`); }],
    ["a paste of an address with a word on it", ({ paste }) => { paste(`${SITE}에서`); }],
    ["a pasted host and port that is no whole address", ({ type, paste }) => { type("http://"); paste("//localhost:3000"); }],
    ["a pasted address that typing makes another one", ({ type, paste }) => { paste(SITE); type("1"); }],
    ["a pasted address that typing puts into another one", ({ type, paste }) => { type("https://example.com/?next="); paste(SITE); }],
    ["a pasted address that a deletion makes another one", ({ paste, cut }) => { paste(`${SITE}1`); cut("1"); }],
    ["two pastes that make one address", ({ paste }) => { paste("http://localhost"); paste(":3000"); }],
    ["a pasted address in a quoted line", ({ type, paste }) => { type("> "); paste(SITE); }],
    ["a dropped address", ({ drop }) => { drop(SITE); }],
    ["a pasted port", ({ type, paste }) => { type("http://localhost:"); paste("3000"); }],
    ["a typed port behind a pasted host", ({ type, paste }) => { paste("http://localhost"); type(":3000"); }],
    ["typed parts around a paste", ({ type, paste }) => { type("http://localhost:30"); paste("0"); type("0"); }],
    ["text pasted over a longer typed address", ({ type, pasteOver }) => { type("open localhost:40031"); pasteOver("localhost:40031", "at localhost:4003"); }],
    ["a message recalled from another conversation", ({ field }) => { fireEvent.keyDown(field, { key: "ArrowUp" }); expect(field.value).toBe("see http://localhost:4000"); },
      { history: ["see http://localhost:4000"] }],
  ])("does not report %s", (_name, act, options) => {
    const composer = open(options);
    act(composer);
    expect(composer.addresses()).toEqual([]);
  });

  it.each<[string, (composer: ReturnType<typeof open>) => void, string[]]>([
    ["alone", ({ paste }) => { paste(SITE); }, ["localhost 3000"]],
    ["with blanks and line ends around it", ({ paste }) => { paste(`\n ${SITE}/book?day=1 \n`); }, ["localhost 3000"]],
    ["without a scheme", ({ paste }) => { paste("127.0.0.1:8080"); }, ["127.0.0.1 8080"]],
    ["without a port", ({ paste }) => { paste("http://localhost/"); }, ["localhost 80"]],
    ["between typed words", ({ type, paste, compose }) => { type("open "); paste(SITE); compose("에서"); type(" please"); }, ["localhost 3000"]],
    ["behind a typed scheme that keeps it the same", ({ type, paste }) => { type("http://"); paste("localhost:3000"); }, ["localhost 3000"]],
    ["over a longer typed one", ({ type, pasteOver }) => { type("open localhost:40031"); pasteOver("localhost:40031", "localhost:4003"); }, ["localhost 4003"]],
    ["beside a typed one", ({ type, paste }) => { type("http://localhost:1 "); paste(SITE); }, ["localhost 1", "localhost 3000"]],
  ])("reports an address that was pasted %s", (_name, act, reported) => {
    const composer = open();
    act(composer);
    expect(composer.addresses()).toEqual(reported);
  });

  it("knows a pasted address that comes back whole, in its conversation alone", () => {
    const composer = open();
    composer.paste("http://localhost:7000");
    composer.prefill("");
    composer.prefill("http://localhost:7000");
    expect(composer.addresses()).toEqual(["localhost 7000"]);
    composer.unmount();
    expect(open({ conversation: "two", prefilled: "http://localhost:7000" }).addresses()).toEqual([]);
  });

  it("reports what was typed after a paste was deleted from it", () => {
    const composer = open();
    composer.type("http://localhost:");
    composer.paste("99");
    composer.type("3000");
    expect(composer.addresses()).toEqual([]);
    composer.cut("99");
    expect(composer.addresses()).toEqual(["localhost 3000"]);
  });

  it("still knows a typed draft that comes back whole after a refused send or a visit elsewhere", () => {
    const composer = open();
    composer.type("see http://localhost:5000");
    composer.prefill("");
    composer.type("x");
    composer.prefill("see http://localhost:5000");
    expect(composer.addresses()).toEqual(["localhost 5000"]);
    composer.unmount();
    expect(open({ prefilled: "see http://localhost:5000" }).addresses()).toEqual(["localhost 5000"]);
  });

  it("does not know in another conversation what was typed in this one", () => {
    const composer = open();
    composer.type("see http://localhost:6000");
    composer.visit("two");
    composer.prefill("");
    composer.prefill("see http://localhost:6000");
    expect(composer.addresses()).toEqual([]);
    composer.visit("one");
    expect(composer.addresses()).toEqual(["localhost 6000"]);
    composer.unmount();
    expect(open({ conversation: "two", prefilled: "see http://localhost:6000" }).addresses()).toEqual([]);
  });
});
