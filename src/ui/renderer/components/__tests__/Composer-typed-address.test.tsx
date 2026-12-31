// @vitest-environment jsdom
import "../../../../../test/renderer/setup.js";
import { createRef, useState, type RefObject } from "react";
import { act, fireEvent, render, screen } from "@testing-library/react";
import { describe, expect, it, vi } from "vitest";
import { Composer, type ComposerHandle } from "../Composer.js";

const SITE = "http://localhost:3000";

interface Setup { prefilled?: string; suggestion?: string; history?: string[] }

function Harness({ prefilled = "", suggestion, history, composer, onSet }: Setup & {
  composer: RefObject<ComposerHandle | null>; onSet: (set: (text: string) => void) => void;
}) {
  const [text, setText] = useState(prefilled);
  onSet(setText);
  return (
    <Composer
      ref={composer} text={text} onTextChange={setText} attachments={[]} onAttachmentsChange={() => undefined} allocateN={() => 1}
      saveClipboardImage={vi.fn(async () => ({ ok: false }))} onSend={vi.fn()} promptHistory={history}
      suggestedReplies={suggestion === undefined ? undefined : { text: suggestion, isDismissed: false, onAccept: vi.fn(), onDismiss: vi.fn() }}
    />
  );
}

function open(setup: Setup = {}) {
  const composer = createRef<ComposerHandle>();
  let set: (text: string) => void = () => undefined;
  const { unmount } = render(<Harness {...setup} composer={composer} onSet={(next) => { set = next; }} />);
  const field = screen.getByRole<HTMLTextAreaElement>("textbox");
  const enter = (inputType: string) => (text: string, at = field.value.length) =>
    fireEvent.input(field, { target: { value: field.value.slice(0, at) + text + field.value.slice(at) }, inputType });
  return {
    field, unmount, paste: enter("insertFromPaste"), drop: enter("insertFromDrop"), compose: enter("insertCompositionText"),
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
    ["a pasted address", ({ paste }) => { paste(SITE); }],
    ["a paste with more in it", ({ paste }) => { paste(`the server runs at ${SITE}`); }],
    ["a dropped address", ({ drop }) => { drop(SITE); }],
    ["a pasted port", ({ type, paste }) => { type("http://localhost:"); paste("3000"); }],
    ["a typed port behind a pasted host", ({ type, paste }) => { paste("http://localhost"); type(":3000"); }],
    ["a typed scheme before a pasted host", ({ type, paste }) => { type("http://"); paste("localhost:3000"); }],
    ["typed parts around a paste", ({ type, paste }) => { type("http://localhost:30"); paste("0"); type("0"); }],
    ["a message recalled from another conversation", ({ field }) => { fireEvent.keyDown(field, { key: "ArrowUp" }); expect(field.value).toBe("see http://localhost:4000"); },
      { history: ["see http://localhost:4000"] }],
  ])("does not report %s", (_name, act, options) => {
    const composer = open(options);
    act(composer);
    expect(composer.addresses()).toEqual([]);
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
});
