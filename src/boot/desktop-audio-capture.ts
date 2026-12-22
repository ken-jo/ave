import type { AudioCaptureDevice, AudioCaptureEnd, AudioCaptureFrame, AudioCaptureHandle, AudioCaptureRequest } from "../plugins/public-contract.js";
import type { WireAudioCaptureEvent } from "../plugins/isolation/host-api-wire.js";
import type { AudioCaptureService } from "../main/audio-capture.js";
import type { JsonValue } from "../core-protocol/json.js";
import { loopbackNotice } from "../core-protocol/loopback-method.js";
import { desktopCalls, wireObject } from "./desktop-loopback.js";

export function desktopAudioCapture(service: () => AudioCaptureService) {
  const deadlineMs = Number.MAX_SAFE_INTEGER;
  const list = desktopCalls.request("core", "ui/audioCapture.list", async () =>
    await service().listInputDevices() as unknown as JsonValue);
  return {
    list: (signal: AbortSignal) => list({ deadlineMs }, signal) as unknown as Promise<readonly AudioCaptureDevice[]>,
    async start(options: AudioCaptureRequest, signal: AbortSignal): Promise<AudioCaptureHandle> {
      const frames = new Set<(frame: AudioCaptureFrame) => void>();
      const ends = new Set<(end: AudioCaptureEnd) => void>();
      let ended: AudioCaptureEnd | undefined;
      const notify = loopbackNotice("main", "ui/audioCapture.event", ({ event }) => {
        const received = event as unknown as WireAudioCaptureEvent;
        if (received.kind === "frame") {
          const frame = { seq: received.seq, pcm: new Uint8Array(Buffer.from(received.pcm, "base64")), peak: received.peak };
          for (const listener of frames) { try { listener(frame); } catch { /* Keep delivering to other listeners. */ } }
        } else {
          ended = { reason: received.reason as AudioCaptureEnd["reason"], ...(received.detail === undefined ? {} : { detail: received.detail }) };
          for (const listener of ends) { try { listener(ended); } catch { /* Keep delivering to other listeners. */ } }
          frames.clear();
          ends.clear();
        }
      });
      let native: AudioCaptureHandle | undefined;
      const stop = desktopCalls.request("core", "ui/audioCapture.stop", async () => {
        await native?.stop();
        return null;
      });
      const start = desktopCalls.request("core", "ui/audioCapture.start", async ({ options }, active) => {
        const capture = await service().start(options as unknown as AudioCaptureRequest, active);
        if (active.aborted) {
          await capture.stop();
          active.throwIfAborted();
        }
        native = capture;
        const cancel = () => { void capture.stop().catch(() => {}); };
        active.addEventListener("abort", cancel, { once: true });
        capture.onFrame(frame => notify({ event: { ...frame, kind: "frame", pcm: Buffer.from(frame.pcm).toString("base64") } }));
        capture.onEnd(end => {
          active.removeEventListener("abort", cancel);
          native = undefined;
          notify({ event: wireObject({ ...end, kind: "end" }) });
        });
        return { captureId: capture.captureId, opened: capture.opened };
      });
      const capture = await start({ deadlineMs, options: wireObject(options) }, signal);
      return {
        ...capture, stop: async () => { if (!ended) await stop({ deadlineMs }); },
        onFrame: listener => { if (!ended) frames.add(listener); return () => { frames.delete(listener); }; },
        onEnd: listener => {
          if (ended) listener(ended);
          else ends.add(listener);
          return () => { ends.delete(listener); };
        },
      };
    },
  };
}
