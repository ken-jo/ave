import { testSurface } from "../../__tests__/support/approval-surface.js";
import { afterEach, expect, it, onTestFinished, vi } from "vitest";
import { makeMockWebContents } from "../../__tests__/test-helpers.js";
import { withoutTestApprovalCardPresenters } from "../../__tests__/vitest-approval-presentation.js";
import { turnExtensionPolicyContext } from "../../shared/turn-extension-policy.js";
import { closeNativeDialogs, desktopApprovalCardPresenters, pickNativeFiles, pickNativeSavePath, showNativeError, showNativeMessage } from "../../main/desktop-approval-presentation.js";
import { presentRequiredApproval, requireApprovalCardPresenters, UnattendedApprovalPresentationError } from "../approval-presentation.js";
import { _resetForTest } from "../../boot/dev-flags.js";

const native = vi.hoisted(() => ({
  showOpenDialog: vi.fn(async () => ({ canceled: false, filePaths: ["/fixture/input"] })),
  showSaveDialog: vi.fn(async () => ({ canceled: false, filePath: "/fixture/output" })),
  showMessageBox: vi.fn(async () => ({ response: 1, checkboxChecked: false })),
  showErrorBox: vi.fn(),
}));
vi.mock("electron", () => ({ dialog: { ...native } }));

afterEach(() => {
  vi.clearAllMocks();
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
  _resetForTest();
});

it("throws a typed refusal before invoking required presentation in the shared core", () => {
  const present = vi.fn(() => "presented");
  expect(() => turnExtensionPolicyContext.run({ unattendedStage: true, allowExternalHooks: false }, () =>
    presentRequiredApproval(present),
  )).toThrow(new UnattendedApprovalPresentationError("unattended-approval-denied"));
  expect(present).not.toHaveBeenCalled();
  expect(presentRequiredApproval(present)).toBe("presented");
});

it("requires a desktop host for attended approval cards", async () => {
  await withoutTestApprovalCardPresenters(async () => {
    expect(requireApprovalCardPresenters).toThrow("Approval cards require a desktop host");
  });
});

it("throws before sending a required question card in an unattended turn", () => {
  const surface = makeMockWebContents();
  expect(() => turnExtensionPolicyContext.run({ unattendedStage: true, allowExternalHooks: false }, () => {
    desktopApprovalCardPresenters.presentQuestionCard(testSurface(surface), {
      id: "question", sessionId: "stage", questions: [{ question: "Continue?", choices: ["Yes", "No"] }], createdAt: Date.now(),
    });
  })).toThrow("unattended-approval-denied");
  expect(surface.send).not.toHaveBeenCalled();
});

it("refuses native open, save, confirmation and error presentations in an unattended turn", async () => {
  vi.stubEnv("AVE_BACKGROUND_WINDOWS", undefined);
  await turnExtensionPolicyContext.run({ unattendedStage: true, allowExternalHooks: false }, async () => {
    await expect(pickNativeFiles({})).resolves.toEqual({ canceled: true, filePaths: [] });
    await expect(pickNativeSavePath({})).resolves.toEqual({ canceled: true, filePath: "" });
    await expect(showNativeMessage({ message: "Continue?" })).resolves.toBeUndefined();
    await showNativeError("Error", "Details");
  });
  for (const presenter of Object.values(native)) expect(presenter).not.toHaveBeenCalled();

  await expect(pickNativeFiles({})).resolves.toEqual({ canceled: false, filePaths: ["/fixture/input"] });
  await expect(pickNativeSavePath({})).resolves.toEqual({ canceled: false, filePath: "/fixture/output" });
  await expect(showNativeMessage({ message: "Continue?" })).resolves.toMatchObject({ response: 1 });
  await showNativeError("Error", "Details");
  for (const presenter of Object.values(native)) expect(presenter).toHaveBeenCalledOnce();
});

it("closes native dialogs unanswered in background mode, until a test answers one itself", async () => {
  const { dialog } = await import("electron");
  onTestFinished(() => { Object.assign(dialog, native); });
  const info = vi.spyOn(console, "info").mockImplementation(() => {});
  await closeNativeDialogs();
  const parent = {} as import("electron").BaseWindow;
  await expect(pickNativeFiles(parent, {})).resolves.toEqual({ canceled: true, filePaths: [] });
  await expect(pickNativeSavePath(parent, {})).resolves.toEqual({ canceled: true, filePath: "" });
  await expect(showNativeMessage({ type: "question", message: "Trust project?", cancelId: 0 })).resolves.toEqual({ response: -1, checkboxChecked: false });
  expect(info).toHaveBeenCalledWith("Native message dialog skipped in background window mode");
  for (const presenter of Object.values(native)) expect(presenter).not.toHaveBeenCalled();
  dialog.showOpenDialog = async () => ({ canceled: false, filePaths: ["/fixture/picked"] });
  await expect(pickNativeFiles(parent, {})).resolves.toEqual({ canceled: false, filePaths: ["/fixture/picked"] });
});
