// @vitest-environment jsdom
import "../../../../../test/renderer/setup.js";
import { render, screen } from "@testing-library/react";
import { describe, expect, it } from "vitest";
import { TruncatedText } from "../TruncatedText.js";

describe("TruncatedText", () => {
  it("ends long text in an ellipsis with the whole text as its tooltip, and never scrolls", () => {
    const text = "A long announcement title that does not fit its row and used to scroll sideways forever";
    const { container } = render(<TruncatedText text={text} className="font-medium" data-testid="line" />);
    const line = screen.getByTestId("line");
    expect(line).toHaveClass("truncate", "font-medium");
    expect(line).toHaveAttribute("title", text);
    expect(line).toHaveTextContent(text);
    // One copy of the text, no moving track.
    expect(container.textContent).toBe(text);
    expect(container.querySelector("[class*='marquee']")).toBeNull();
  });
});
