// @vitest-environment jsdom
import "../../../../../test/renderer/setup.js";
import { fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { makeMockAveApi, makeMockAveNamespace } from "../../../../../test/renderer/mock-ave-api.js";
import { DEFAULT_SETTINGS } from "../../../../data/settings-defaults.js";
import { t } from "../../../../i18n/runtime.js";
import type { LocalModelsApi, LocalModelStatus, OfferedModel } from "../../../../shared/local-models.js";
import type { AppSettings, AveApi } from "../../types.js";
import type { UnifiedModelOption } from "../../utils/model-options.js";
import type { Orchestrator } from "../../hooks/use-orchestrator.js";
import { LocalModelsSection } from "../LocalModelsSection.js";
import { ModelPickerList } from "../ModelPickerList.js";

const getApi = vi.hoisted(() => vi.fn<() => AveApi>());
vi.mock("../../api-client.js", () => ({ getApi }));

const GIB = 1024 ** 3;
const model = (repo: string, change: Partial<OfferedModel> = {}): OfferedModel =>
  ({ repo, name: `hf.co/${repo}:latest`, licence: "apache-2.0", downloads: 1, gated: false, safeguardsRemoved: false, bytes: 2 * GIB, ...change });
const JUDGE = model("maker/judge");
const optionOf = ({ name }: OfferedModel): UnifiedModelOption => ({
  value: `api:ollama::${name}`, providerId: "api:ollama", providerLabel: "Ollama", vendorLabel: "Ollama", modelId: name, kinds: ["decision"],
});

/** Main's side of the local server, as far as the window can tell. */
function host(change: Partial<LocalModelStatus> = {}, models: OfferedModel[] = [JUDGE]) {
  let status: LocalModelStatus = {
    server: "running", installed: [], owned: [], download: null, memoryBytes: 16 * GIB, disk: { path: "/models", freeBytes: 100 * GIB }, ...change,
  };
  const answer = async () => ({ ok: true as const, status });
  const localModels = {
    status: vi.fn(answer),
    offers: vi.fn<LocalModelsApi["offers"]>(async () => ({ ok: true, models, fetchedAt: "2026-12-24T03:00:00.000Z" })),
    download: vi.fn<LocalModelsApi["download"]>(async (repo, job) => {
      status = { ...status, download: { repo, name: `hf.co/${repo}:latest`, job, bytes: 2 * GIB, safeguardsRemoved: false, doneBytes: GIB, state: "running" } };
      return await answer();
    }),
    cancel: vi.fn(answer),
    remove: vi.fn<LocalModelsApi["remove"]>(async (name) => {
      status = { ...status, owned: status.owned.filter((owned) => owned.name !== name) };
      return await answer();
    }),
  };
  const api = makeMockAveApi().api as unknown as AveApi;
  Object.assign(api, {
    localModels, openExternalUrl: vi.fn(async () => ({ ok: true })), listLlmModels: vi.fn(async () => ({ ok: true, models: [] })),
  });
  getApi.mockReturnValue(api);
  return { api, localModels, finish: (fits: boolean) => {
    const { download } = status;
    if (!download) throw new Error("nothing is being downloaded");
    status = { ...status, installed: [download.name], download: { ...download, doneBytes: download.bytes, state: "done", fits } };
  } };
}

function renderPicker(options: UnifiedModelOption[] = []) {
  const onPick = vi.fn();
  const list = (shown: UnifiedModelOption[]) => <ModelPickerList options={shown} tabs={[]} value="" onPick={onPick} job="decision" />;
  const view = render(list(options));
  return { onPick, update: (shown: UnifiedModelOption[]) => view.rerender(list(shown)) };
}
const openModel = async (repo = JUDGE.repo) => {
  fireEvent.click(await screen.findByTestId("offered-models-load"));
  fireEvent.click(await screen.findByRole("button", { name: t("localModels.lookAt", { model: repo }) }));
  return await screen.findByTestId("local-model-panel");
};

beforeEach(() => { window.ave = makeMockAveNamespace().ns as unknown as Window["ave"]; });

describe("models to download, in the model list", () => {
  it("asks for the list only when the person opens it, and says where it is from and when", async () => {
    const { localModels } = host();
    renderPicker();
    const load = await screen.findByTestId("offered-models-load");
    expect(localModels.offers).not.toHaveBeenCalled();
    fireEvent.click(load);
    expect(await screen.findByText(JUDGE.repo)).toBeTruthy();
    expect(localModels.offers).toHaveBeenCalledExactlyOnceWith("decision", false);
    expect(screen.getByTestId("offered-models")).toHaveTextContent(/2\.0 GB · apache-2\.0.*Hugging Face.*2026/su);
  });

  it("downloads after the facts were shown, then picks the model once the list has it", async () => {
    const { localModels, finish, api } = host();
    const { onPick, update } = renderPicker();
    const panel = await openModel();
    for (const fact of ["maker", "2.0 GB", "apache-2.0", "/models", "huggingface.co/maker/judge"]) expect(panel).toHaveTextContent(fact);
    expect(localModels.download).not.toHaveBeenCalled();
    fireEvent.click(within(panel).getByTestId("local-model-download"));
    expect(await within(panel).findByRole("progressbar")).toHaveAttribute("value", String(GIB));
    expect(localModels.download).toHaveBeenCalledExactlyOnceWith(JUDGE.repo, "decision");
    finish(true);
    await within(panel).findByText(t("localModels.done"), {}, { timeout: 3_000 });
    // An effect asks for the list, after the text is on the page.
    await waitFor(() => { expect(api.listLlmModels).toHaveBeenCalledWith({ vendor: "ollama" }); });
    expect(onPick).not.toHaveBeenCalled();
    update([optionOf(JUDGE)]);
    update([optionOf(JUDGE)]);
    expect(onPick).toHaveBeenCalledExactlyOnceWith(optionOf(JUDGE).value);
  });

  it("does not pick a model that cannot do the job, and offers to delete it", async () => {
    const { localModels, finish } = host({}, [model("maker/not-a-judge")]);
    const { onPick, update } = renderPicker();
    const panel = await openModel("maker/not-a-judge");
    fireEvent.click(within(panel).getByTestId("local-model-download"));
    await within(panel).findByRole("progressbar");
    finish(false);
    await within(panel).findByText(t("localModels.cannot"), {}, { timeout: 3_000 });
    update([optionOf(model("maker/not-a-judge"))]);
    expect(onPick).not.toHaveBeenCalled();
    fireEvent.click(within(panel).getByRole("button", { name: t("common.delete") }));
    await waitFor(() => { expect(localModels.remove).toHaveBeenCalledWith("hf.co/maker/not-a-judge:latest"); });
  });

  it.each([
    ["too large for the memory", { memoryBytes: GIB }, {}, "localModels.memoryTooLarge", true],
    ["larger than the space left", { disk: { path: "/models", freeBytes: GIB } }, {}, "localModels.spaceShort", false],
  ] as const)("warns of a model %s", async (_name, status, change, text, off) => {
    host(status, [{ ...JUDGE, ...change }]);
    renderPicker();
    const panel = await openModel();
    expect(panel).toHaveTextContent(t(text, { memory: "1.0 GB", path: "/models", free: "1.0 GB" }));
    expect(within(panel).getByTestId("local-model-download").hasAttribute("disabled")).toBe(off);
  });

  it("leads to the page of a model whose publisher has to approve", async () => {
    const { api } = host({}, [{ ...JUDGE, gated: true, bytes: null }]);
    renderPicker();
    const panel = await openModel();
    expect(within(panel).queryByTestId("local-model-download")).toBeNull();
    fireEvent.click(within(panel).getByRole("button", { name: t("localModels.openPage") }));
    expect(api.openExternalUrl).toHaveBeenCalledWith("https://huggingface.co/maker/judge");
  });

  it("shows the install guide while the server does not answer, and asks nobody for a list", async () => {
    const { api, localModels } = host({ server: "not-running" });
    renderPicker();
    fireEvent.click(await screen.findByRole("button", { name: t("localModels.installGuide") }));
    expect(api.openExternalUrl).toHaveBeenCalledWith(expect.stringMatching(/^https:\/\/docs\.ollama\.com\/(macos|windows|linux)$/u));
    expect(screen.queryByTestId("offered-models-load")).toBeNull();
    expect(localModels.offers).not.toHaveBeenCalled();
  });

  it("marks a model whose safeguards were removed, before and after the download, and no other", async () => {
    const open = model("maker/judge-uncensored", { safeguardsRemoved: true });
    host({ installed: [open.name] }, [JUDGE, model("maker/tagged", { safeguardsRemoved: true })]);
    renderPicker([optionOf(open), optionOf(model("maker/other")), { ...optionOf(open), value: "api:openai::x", providerId: "api:openai" }]);
    fireEvent.click(await screen.findByTestId("offered-models-load"));
    const tagged = await screen.findByText("maker/tagged");
    const marks = screen.getAllByTestId("safeguards-removed");
    expect(marks).toHaveLength(2);
    expect(marks[0]?.closest("[data-model-row]")).toHaveTextContent(open.name);
    expect(tagged.closest("li")).toContainElement(marks[1] ?? null);
    expect(marks[1]).toHaveAttribute("title", t("localModels.unguardedDetail"));
    expect(marks[1]).toHaveTextContent(t("localModels.unguardedDetail"));
    // It asks nothing more: the same button leads to the same facts, which say it in words.
    fireEvent.click(screen.getByRole("button", { name: t("localModels.lookAt", { model: "maker/tagged" }) }));
    const panel = await screen.findByTestId("local-model-panel");
    expect(panel).toHaveTextContent(t("localModels.unguardedDetail"));
    expect(within(panel).getByTestId("local-model-download")).toBeEnabled();
  });

  it("marks a downloaded model that only its tags gave away, from the record of the download", async () => {
    const tagged = model("maker/plain-name");
    host({ installed: [tagged.name], owned: [{ name: tagged.name, job: "decision", bytes: GIB, safeguardsRemoved: true }] });
    renderPicker([optionOf(tagged), optionOf(model("maker/other"))]);
    const mark = await screen.findByTestId("safeguards-removed");
    expect(mark.closest("[data-model-row]")).toHaveTextContent(tagged.name);
  });

  it("stays out of the list for chat", () => {
    host();
    render(<ModelPickerList options={[optionOf(JUDGE)]} tabs={[{ id: "api:ollama", label: "Ollama" }]} value="" onPick={vi.fn()} job="chat" />);
    expect(screen.queryByTestId("offered-models")).toBeNull();
  });
});

describe("the downloaded models in the settings", () => {
  it("names what uses a model before it is deleted", async () => {
    const { api, localModels } = host({ owned: [{ name: JUDGE.name, job: "decision", bytes: 2 * GIB, safeguardsRemoved: false }], installed: [JUDGE.name] });
    const settings = structuredClone(DEFAULT_SETTINGS) as unknown as AppSettings;
    const ref = { vendor: "ollama" as const, model: JUDGE.name };
    settings.llm.compactionModelSelection = ref;
    settings.llm.fallbackChain = [{ provider: "ollama", model: JUDGE.name }];
    const judge = await window.ave.permission.judgeGet();
    if (!judge.ok) throw new Error(judge.error);
    window.ave.permission.judgeGet = async () => ({ ...judge, settings: { ...judge.settings, model: ref, chain: [{ id: "one", provider: "builtin-llm", model: ref }] } });
    const orchestrator = { settings: {}, judges: [], filterJudge: ref } as unknown as Orchestrator;
    render(<LocalModelsSection api={api} settings={settings} orchestrator={orchestrator} />);
    fireEvent.click(await screen.findByRole("button", { name: t("localModels.removeModel", { model: JUDGE.name }) }));
    const question = await screen.findByRole("alert");
    for (const use of ["agentSetup.compaction", "llmTab.fallbackTitle", "permissionJudge.reviewerModel", "permissionJudge.chainSetting", "safetyFilter.title"]) {
      expect(question).toHaveTextContent(t(use));
    }
    expect(localModels.remove).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole("button", { name: t("localModels.removeNow") }));
    expect(await screen.findByText(t("localModels.none"))).toBeTruthy();
    expect(localModels.remove).toHaveBeenCalledWith(JUDGE.name);
  });

  it("mark one whose name says that its safeguards were removed", async () => {
    const open = "hf.co/maker/judge-abliterated:latest";
    const { api } = host({ owned: [JUDGE.name, open].map((name) => ({ name, job: "decision", bytes: GIB, safeguardsRemoved: name === open })) });
    render(<LocalModelsSection api={api} settings={null} orchestrator={null} />);
    const mark = await screen.findByTestId("safeguards-removed");
    expect(mark.closest("[data-local-model]")).toHaveAttribute("data-local-model", open);
  });

  it("lists models for each job, chat among them", async () => {
    const { api, localModels } = host();
    render(<LocalModelsSection api={api} settings={null} orchestrator={null} />);
    fireEvent.click(await screen.findByTestId("local-models-open"));
    await waitFor(() => { expect(localModels.offers).toHaveBeenLastCalledWith("embedding", false); });
    fireEvent.click(screen.getByRole("radio", { name: t("modelPicker.kindChat") }));
    await waitFor(() => { expect(localModels.offers).toHaveBeenLastCalledWith("chat", false); });
  });
});
