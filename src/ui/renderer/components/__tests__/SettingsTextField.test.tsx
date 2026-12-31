/** Preserve a draft across unchanged broadcasts, but let a changed committed value replace it. */
import "../../../../../test/renderer/setup.js";
import { useEffect, useState } from "react";
import { describe, it, expect, vi } from "vitest";
import { fireEvent, render, waitFor } from "@testing-library/react";
import { SettingsTextField } from "../SettingsTextField.js";

function renderField(props: Partial<React.ComponentProps<typeof SettingsTextField>> = {}) {
  const onCommit = props.onCommit ?? vi.fn();
  const utils = render(
    <SettingsTextField
      id="field"
      label="Field"
      value="stored"
      onCommit={onCommit}
      {...props}
    />,
  );
  return { ...utils, onCommit };
}

function LoadedField({ loading, onCommit }: { loading: Promise<string>; onCommit: (next: string) => void }) {
  const [value, setValue] = useState<string | null>(null);
  useEffect(() => { void loading.then(setValue); }, [loading]);
  return value === null ? null : <SettingsTextField id="field" label="Field" value={value} onCommit={onCommit} />;
}

describe("SettingsTextField", () => {
  it("starts on the committed value with Save disabled", async () => {
    const { findByTestId } = renderField();
    expect(((await findByTestId("field")) as HTMLInputElement).value).toBe("stored");
    expect(((await findByTestId("field-save")) as HTMLButtonElement).disabled).toBe(true);
  });

  it("keeps an edit made as soon as the field shows a new committed value", async () => {
    let load!: (value: string) => void;
    const loading = new Promise<string>((resolve) => { load = resolve; });
    const onCommit = vi.fn();
    const { getByTestId, queryByTestId } = render(<LoadedField loading={loading} onCommit={onCommit} />);
    const shown = new Promise<void>((resolve) => {
      const observer = new MutationObserver(() => { if (queryByTestId("field")) { observer.disconnect(); resolve(); } });
      observer.observe(document.body, { childList: true, subtree: true });
    });
    load("stored");
    await shown;
    fireEvent.change(getByTestId("field"), { target: { value: "" } });
    fireEvent.click(getByTestId("field-save"));
    expect(onCommit).toHaveBeenCalledWith("");
  });

  it("commits the trimmed draft", async () => {
    const { findByTestId, onCommit } = renderField();
    fireEvent.change(await findByTestId("field"), { target: { value: "  next  " } });
    fireEvent.click(await findByTestId("field-save"));
    expect(onCommit).toHaveBeenCalledWith("next");
  });

  it("commits on Enter as well as on Save", async () => {
    const { findByTestId, onCommit } = renderField();
    const input = await findByTestId("field");
    fireEvent.change(input, { target: { value: "typed" } });
    fireEvent.keyDown(input, { key: "Enter" });
    expect(onCommit).toHaveBeenCalledWith("typed");
  });

  it("does not commit a draft that normalizes back to the stored value", async () => {
    const { findByTestId, onCommit } = renderField();
    const input = (await findByTestId("field")) as HTMLInputElement;
    fireEvent.change(input, { target: { value: " stored " } });
    fireEvent.click(await findByTestId("field-save"));
    expect(onCommit).not.toHaveBeenCalled();
    await waitFor(() => expect(input.value).toBe("stored"));
  });

  it("applies the field's own normalize rule before comparing and committing", async () => {
    const { findByTestId, onCommit } = renderField({
      value: "fallback",
      normalize: (raw) => raw.trim() || "fallback",
    });
    const input = (await findByTestId("field")) as HTMLInputElement;
    // Clearing means "use the default". Save stays reachable so the field can snap back to showing what the app is running on,
    // and commits nothing because the default is already the stored value.
    fireEvent.change(input, { target: { value: "" } });
    expect(((await findByTestId("field-save")) as HTMLButtonElement).disabled).toBe(false);
    fireEvent.click(await findByTestId("field-save"));
    expect(onCommit).not.toHaveBeenCalled();
    await waitFor(() => expect(input.value).toBe("fallback"));
  });

  it("keeps an in-progress edit when a re-render does not move the stored value", async () => {
    const onCommit = vi.fn();
    const { findByTestId, rerender } = render(
      <SettingsTextField id="field" label="Field" value="stored" onCommit={onCommit} />,
    );
    const input = (await findByTestId("field")) as HTMLInputElement;
    fireEvent.change(input, { target: { value: "half-typed" } });
    rerender(
      <SettingsTextField id="field" label="Field" value="stored" onCommit={onCommit} disabled={false} />,
    );
    expect(input.value).toBe("half-typed");
  });

  it("follows the stored value when it moves underneath the draft", async () => {
    const onCommit = vi.fn();
    const { findByTestId, rerender } = render(
      <SettingsTextField id="field" label="Field" value="stored" onCommit={onCommit} />,
    );
    const input = (await findByTestId("field")) as HTMLInputElement;
    fireEvent.change(input, { target: { value: "half-typed" } });
    rerender(
      <SettingsTextField id="field" label="Field" value="elsewhere" onCommit={onCommit} />,
    );
    await waitFor(() => expect(input.value).toBe("elsewhere"));
  });

  it("disables the input and Save together", async () => {
    const { findByTestId } = renderField({ disabled: true });
    expect(((await findByTestId("field")) as HTMLInputElement).disabled).toBe(true);
    expect(((await findByTestId("field-save")) as HTMLButtonElement).disabled).toBe(true);
  });

  it("renders a multi-line box whose Enter adds a line and whose Save commits every line", async () => {
    const { findByTestId, onCommit } = renderField({ multiline: true, value: "a", normalize: (raw) => raw });
    const box = await findByTestId("field");
    expect(box.tagName).toBe("TEXTAREA");
    fireEvent.change(box, { target: { value: "a\nb" } });
    fireEvent.keyDown(box, { key: "Enter" });
    expect(onCommit).not.toHaveBeenCalled();
    fireEvent.click(await findByTestId("field-save"));
    expect(onCommit).toHaveBeenCalledWith("a\nb");
  });
});
