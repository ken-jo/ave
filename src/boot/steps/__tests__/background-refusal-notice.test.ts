import { expect, it, vi } from "vitest";
import { backgroundEffectSubject } from "../../../plugins/plugin-background-effects.js";
import type { PluginManifest, PluginRegistryTrust } from "../../../plugins/types.js";
import { backgroundRefusalNotice } from "../background-refusal-notice.js";

const subjectOf = (id: string, capabilities: string[], pinned = true) => backgroundEffectSubject(
  { id, name: id, version: "1.0.0", entry: "plugin.mjs", description: id, tools: [], capabilities } as unknown as PluginManifest,
  (pinned ? { installSource: "user", origin: { sourceId: "example-source", sourceOrigin: "custom", packagePath: `plugins/${id}` } } : { installSource: "user" }) as PluginRegistryTrust,
);

it("says once per declared scope what was stopped, and names the extension whose settings allow it", async () => {
  const deliver = vi.fn(() => ({ accepted: true }));
  const refused = backgroundRefusalNotice(() => ({ deliver }));
  const subject = subjectOf("sample", ["background:call-llm"]);
  refused({ pluginName: "Sample", methodPath: "callLlm", subject });
  refused({ pluginName: "Sample", methodPath: "callLlm", subject });
  await vi.waitFor(() => expect(deliver).toHaveBeenCalledTimes(1));
  expect(deliver).toHaveBeenCalledWith({
    kind: "system", title: "'Sample'의 작업을 멈췄습니다",
    body: "AI 모델 사용: 아직 허용하지 않았습니다. 익스텐션 설정에서 허용할 수 있습니다.", contextRef: { pluginId: "sample" },
  });
  refused({ pluginName: "Sample", methodPath: "spawnWorker", subject: subjectOf("sample", ["background:call-llm", "background:spawn-worker"]) });
  await vi.waitFor(() => expect(deliver).toHaveBeenCalledTimes(2));
});

it("asks for a reinstall when no pinned source lets anybody allow it", async () => {
  const deliver = vi.fn(() => ({ accepted: true }));
  backgroundRefusalNotice(() => ({ deliver }))({ pluginName: "Sample", methodPath: "callLlm", subject: subjectOf("sample", ["background:call-llm"], false) });
  await vi.waitFor(() => expect(deliver).toHaveBeenCalledWith(expect.objectContaining({ body: expect.stringContaining("마켓플레이스에서 다시 설치") })));
});
