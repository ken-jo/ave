import { app, session } from "electron";
import { DesktopProxy } from "./desktop-proxy.js";
import { environmentSessionProxy } from "./desktop-environment-proxy.js";

let proxy: DesktopProxy | undefined;

/** The one hook for all sessions. First called while the main process loads, so no session exists yet. */
export function desktopProxy(): DesktopProxy {
  if (proxy) return proxy;
  const created = new DesktopProxy(() => session.defaultSession, () => environmentSessionProxy(process.env)?.config);
  app.on("session-created", (added) => created.addSession(added));
  app.on("login", (event, _contents, details, auth, respond) => {
    if (created.answer(auth, !details.firstAuthAttempt, respond)) event.preventDefault();
  });
  proxy = created;
  return created;
}
