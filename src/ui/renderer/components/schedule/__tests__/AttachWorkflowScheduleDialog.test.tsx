// @vitest-environment jsdom
import "../../../../../../test/renderer/setup.js";
import { act, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { expect, it, vi } from "vitest";
import { t } from "../../../../../i18n/runtime.js";
import { requiredValue } from "../../../../../__tests__/support/required-value.js";
import type { RoutineRecord } from "../../../../../shared/routines-types.js";
import type { AveApi } from "../../../types.js";
import { AttachWorkflowScheduleDialog } from "../AttachWorkflowScheduleDialog.js";
import { ScheduleFilesSwitch } from "../ScheduleFilesSwitch.js";

function open(writePaths: string[], scope: { kind: "project"; projectRoot: string } | { kind: "all" }, routine?: RoutineRecord) {
  const template = { id: "t1", name: "Weekly notes", currentVersion: 1, scope };
  const versions = [{ templateId: "t1", version: 1, graphHash: "hash", stages: [{ id: "s1", envelope: { writePaths } }] }];
  const attach = vi.fn().mockResolvedValue({ ok: true, value: {} });
  const api = {
    listWorkflowTemplates: vi.fn().mockResolvedValue({ ok: true, value: [template] }),
    getWorkflowTemplate: vi.fn().mockResolvedValue({ ok: true, value: { template, versions } }),
    attachWorkflowTemplateSchedule: attach,
  } as unknown as AveApi;
  render(<AttachWorkflowScheduleDialog api={api} routine={routine} onClose={vi.fn()} onAttached={vi.fn()} />);
  return attach;
}
const choose = async () => {
  await screen.findByText("Weekly notes");
  fireEvent.change(requiredValue(screen.getAllByRole("combobox")[0]), { target: { value: "t1" } });
  await screen.findByText("버전 1");
};
const submit = async () => {
  fireEvent.change(requiredValue(document.querySelector('input[type="datetime-local"]')), { target: { value: "2099-01-01T09:00" } });
  await act(async () => { fireEvent.click(screen.getByText("승인하고 연결")); });
};

it.each([true, false])("sends the files switch of a version that writes (%s)", async (on) => {
  const attach = open(["out/**"], { kind: "project", projectRoot: "/work/notes" });
  await choose();
  const toggle = screen.getByRole("switch", { name: "이 프로젝트의 파일을 고칠 수 있음" });
  expect(toggle).toBeChecked();
  if (!on) fireEvent.click(toggle);
  await submit();
  await waitFor(() => expect(attach).toHaveBeenCalledOnce());
  expect(attach.mock.calls[0]?.[0].changesProjectFiles).toBe(on ? true : undefined);
});

it.each([
  ["a version that only reads", [], { kind: "project", projectRoot: "/work/notes" }, true],
  ["a template without a project", ["out/**"], { kind: "all" }, false],
] as const)("has no switch for %s", async (_name, writePaths, scope, saysReadsOnly) => {
  const attach = open([...writePaths], scope);
  await choose();
  expect(screen.queryByRole("switch")).toBeNull();
  expect(screen.queryByText("이 버전은 파일을 읽기만 합니다.") !== null).toBe(saysReadsOnly);
  await submit();
  await waitFor(() => expect(attach).toHaveBeenCalledOnce());
  expect(attach.mock.calls[0]?.[0]).not.toHaveProperty("changesProjectFiles");
});

it.each([[undefined, false], [true, true]] as const)("starts from the answer an existing schedule has (%s)", async (changesProjectFiles, on) => {
  open(["out/**"], { kind: "project", projectRoot: "/work/notes" }, { id: "daily", ...(changesProjectFiles ? { changesProjectFiles } : {}) } as RoutineRecord);
  await choose();
  expect(screen.getByRole("switch").getAttribute("aria-checked")).toBe(String(on));
});

it.each([["darwin", "scheduleFiles.hintWithBuilds"], ["linux", "scheduleFiles.hintWithBuilds"], ["win32", "scheduleFiles.hint"]] as const)("says at the switch what runs may do on %s", (platform, text) => {
  vi.stubGlobal("avePlatform", { platform });
  try {
    render(<ScheduleFilesSwitch project="Notes" checked onChange={vi.fn()} />);
    expect(screen.getByText(t(text, { project: "Notes" }))).toBeVisible();
  } finally { vi.unstubAllGlobals(); }
});
