import { bindAveHomeAuthority } from "../shared/ave-home-authority.js";
import { AuthWindowEndedError, type OAuthLoginEndReason, type OpenOAuthLogin } from "../main/oauth-login.js";
import type { DeviceCodePresentation, DeviceCodePrompt } from "../auth/oauth-device-code.js";
import { loopbackNotice } from "../core-protocol/loopback-method.js";
import { desktopCalls, wireObject } from "./desktop-loopback.js";

export function desktopDeviceCode(native: DeviceCodePresentation): DeviceCodePresentation {
  const available = desktopCalls.request("core", "ui/deviceCode.available", () => native.available());
  return {
    available: () => available({ deadlineMs: Number.MAX_SAFE_INTEGER }),
    show(prompt, controller, admit) {
      const dismissed = new AbortController();
      const signal = AbortSignal.any([controller.signal, dismissed.signal]);
      return new Promise<() => void>((resolve, reject) => {
        let delivered = false;
        const notify = loopbackNotice("main", "ui/deviceCode.ready", () => {
          if (signal.aborted) return;
          delivered = true;
          resolve(() => dismissed.abort());
        });
        const show = desktopCalls.request("core", "ui/deviceCode.show", async ({ options }, active, check) => {
          const local = new AbortController();
          const cancel = () => local.abort(active.reason);
          active.addEventListener("abort", cancel, { once: true });
          let dismiss: (() => void) | undefined;
          try {
            dismiss = await native.show(options as unknown as DeviceCodePrompt, local, undefined, check);
            local.signal.throwIfAborted();
            notify({});
            await new Promise<void>(resolve => {
              local.signal.addEventListener("abort", () => resolve(), { once: true });
            });
            return null;
          } finally {
            active.removeEventListener("abort", cancel);
            dismiss?.();
          }
        });
        void show({ deadlineMs: prompt.expiresAt - Date.now(), options: wireObject(prompt) }, signal, () => {
          signal.throwIfAborted();
          try { admit?.(); } catch (error) { controller.abort(error); throw error; }
        }).then(() => {
          if (!signal.aborted) controller.abort();
          if (!delivered) reject(controller.signal.reason);
        }, error => {
          if (delivered && !signal.aborted) controller.abort(error);
          reject(error);
        });
      });
    },
  };
}

export function desktopOAuthLogin(native: OpenOAuthLogin): OpenOAuthLogin {
  const open = desktopCalls.request("core", "ui/oauth.open", async ({ deadlineMs, url, configPath }, signal, check) => {
    await check();
    signal.throwIfAborted();
    const admit = configPath ? bindAveHomeAuthority(configPath) : undefined;
    let end: OAuthLoginEndReason | null = null;
    const completion = new Promise<void>(resolve => signal.addEventListener("abort", () => resolve(), { once: true }));
    try {
      await native(url, {
        completion, timeoutMs: deadlineMs, onCancel: reason => { end = reason ?? "failed"; },
        admitPresentation: () => { signal.throwIfAborted(); admit?.(); },
      });
    } catch (error) {
      return error instanceof AuthWindowEndedError ? error.reason : end ?? "failed";
    }
    return end;
  });
  return async (url, options) => {
    const completion = new AbortController();
    void options.completion.then(() => completion.abort(), () => completion.abort());
    try {
      const end = await open({
        deadlineMs: options.timeoutMs, url,
        ...(options.presentationConfigPath && { configPath: options.presentationConfigPath }),
      }, completion.signal, options.admitPresentation ?? (() => {}));
      if (end) throw new AuthWindowEndedError(end, "OAuth presentation ended");
    } catch (error) {
      if (completion.signal.aborted) return;
      options.onCancel(error instanceof AuthWindowEndedError ? error.reason : "failed");
      throw error;
    }
  };
}
