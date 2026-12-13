import "../../../../../test/renderer/setup.js";
import { act, renderHook } from "@testing-library/react";
import { describe, expect, it } from "vitest";
import { makeMockAveApi } from "../../../../../test/renderer/mock-ave-api.js";
import type { AveApi } from "../../types.js";
import { suggestedRepliesStore, useSuggestedReplies } from "../use-suggested-replies.js";

function setup() {
  const api = makeMockAveApi().api as unknown as AveApi;
  const store = suggestedRepliesStore(api);
  const { result } = renderHook(() => useSuggestedReplies(api));
  return { store, result };
}

describe("useSuggestedReplies", () => {
  it("only displays a reply from the current completed stream", () => {
    const { store, result } = setup();
    act(() => store.publish(1, "Too early"));
    expect(result.current.text).toBeNull();
    act(() => {
      store.complete(2);
      store.publish(1, "Old answer");
    });
    expect(result.current.text).toBeNull();
    act(() => store.publish(2, "Follow-up"));
    expect(result.current.text).toBe("Follow-up");
    act(() => result.current.onAccept());
    act(() => store.publish(2, "Duplicate after acceptance"));
    expect(result.current.text).toBeNull();
  });

  it("keeps a dismissal for the completed turn and clears it for the next", () => {
    const { store, result } = setup();
    act(() => {
      store.complete(1);
      store.publish(1, "First");
    });
    act(() => result.current.onDismiss());
    act(() => store.publish(1, "Duplicate"));
    expect(result.current).toMatchObject({ text: "First", isDismissed: true });
    act(() => {
      store.complete(2);
      store.publish(2, "Second");
    });
    expect(result.current).toMatchObject({ text: "Second", isDismissed: false });
  });

  it.each([" /clear", " /help example", " !ls", " $FOO=bar", " ", null, 42])("clears the reply on %j", reply => {
    const { store, result } = setup();
    act(() => {
      store.complete(1);
      store.publish(1, "Follow-up");
    });
    expect(result.current.text).toBe("Follow-up");
    act(() => store.publish(1, reply));
    expect(result.current.text).toBeNull();
  });

  it.each(["Show more", "$24", "Use $NAME later"])("preserves %j", reply => {
    const { store, result } = setup();
    act(() => {
      store.complete(1);
      store.publish(1, reply);
    });
    expect(result.current.text).toBe(reply);
  });
});
