// @vitest-environment jsdom
import "../../../../../test/renderer/setup.js";
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, describe, expect, it } from "vitest";
import { SettingsPageHeader, SettingsSection } from "../PageShell.js";

afterEach(cleanup);

describe("settings help popovers", () => {
  it("opens a page description from the title-adjacent help button", async () => {
    render(
      <SettingsPageHeader
        title="Model"
        description="Choose the model provider, API key, and fallback chain."
      />,
    );

    expect(screen.queryByText("Choose the model provider, API key, and fallback chain.")).toBeNull();
    fireEvent.click(screen.getByTestId("settings-page-help"));

    await waitFor(() => {
      expect(screen.getByText("Choose the model provider, API key, and fallback chain.")).toBeTruthy();
    });
  });

  it("opens a section description from the title-adjacent help button", async () => {
    render(
      <SettingsSection
        title="Provider configuration"
        description="Configure the active provider and model."
      >
        <div>Section contents</div>
      </SettingsSection>,
    );

    expect(screen.queryByText("Configure the active provider and model.")).toBeNull();
    fireEvent.click(screen.getByTestId("settings-section-help"));

    await waitFor(() => {
      expect(screen.getByText("Configure the active provider and model.")).toBeTruthy();
    });
  });
});

describe("settings section header in a narrow pane", () => {
  it("wraps its actions under the title at the width of a pane opened from the model menu", () => {
    render(
      <div style={{ width: 280 }}>
        <SettingsSection title="공급자 설정" actions={<button type="button">마켓플레이스에서 더 보기</button>}>
          <p>body</p>
        </SettingsSection>
      </div>,
    );
    const header = screen.getByTestId("settings-section-header");
    expect(header.className).toContain("flex-wrap");
    const title = screen.getByText("공급자 설정");
    // A truncating title is what collapsed to its first character beside the action.
    expect(title.className).not.toContain("truncate");
    expect(title.parentElement?.parentElement?.className).toContain("flex-[1_1_10rem]");
  });
});
