// An own address in the task of a schedule, for each kind of address in a file of its own.
import { describe, expect, it } from "vitest";
import { toolCallRound as call } from "./conversation-loop-fixtures.js";
import { READ, HISTORIES, MODES, sh, grid, answer, type Action } from "./schedule-grid.js";

// Owner decision 2027-01-02: an address of this computer or the home network in the task text that the person saved is opened by that schedule, whatever it read. A page
// of it is refused in every other case; a command's connection follows the mode there, like any other.
export function runOwnAddressRows(host: "127.0.0.1" | "192.168.0.5"): void {
  describe.each([host])("%s", (host) => {
  const OWN = { host, port: 62557 };
  it.each((["nobody there", "chat not open", "no window", "window opened later", "open chat"] as const).flatMap((place) => [[], [call("outside_page"), READ]].map((before) => [place, before.length > 0 ? "after a page and a file" : "at once", before] as const)))(
    "the own address of a saved task, %s, %s", async (place, _name, before) => {
      for (const mode of MODES) {
        expect(await answer(place, false, mode, before, { name: "web_fetch", input: { url: `http://${host}:62557/` } }, [`${host} 62557`]), mode).toBe("R");
        expect(await answer(place, false, mode, before, { ...sh("ls", "connects"), to: OWN }, [`${host} 62557`]), mode).toBe("R");
        expect(await answer(place, false, mode, before, { name: "web_fetch", input: { url: `http://${host}:62558/` } }, [`${host} 62557`]), mode).not.toBe("R");
        // Where a redirect leads is judged at its own connection.
        if (mode === "strict") expect(await answer(place, false, mode, before, { ...sh(`curl -sL http://${host}:62557/`, "connects"), to: { ...OWN, port: 62558 } }, [`${host} 62557`]), "redirect").not.toBe("R");
        expect(await answer(place, false, mode, before, { name: "web_fetch", input: { url: `http://${host}:62557/` } }), mode).not.toBe("R");
      }
    });

  // The everyday form: one plain command that only gets the saved address. Another port, an address that was not saved and a command that sends are answered like the same line to any other address.
  it.each((["nobody there", "chat not open", "no window", "window opened later"] as const).flatMap((place) => [[], [call("outside_page"), READ]].map((before) => [place, before.length > 0 ? "after a page and a file" : "at once", before] as const)))(
    "a command that gets the own address of a saved task, %s, %s", async (place, _name, before) => {
      const own = [`${host} 62557`];
      for (const mode of MODES) {
        for (const line of [`curl http://${host}:62557/`, `timeout 5 curl http://${host}:62557/`, `curl -sL http://${host}:62557/a`, `wget -qO- http://${host}:62557/`]) expect(await answer(place, false, mode, before, sh(line), own), `${mode} ${line}`).toBe("R");
        for (const [line, addresses] of [[`curl http://${host}:62558/`, own], [`curl http://${host}:62557/`, []], [`curl -T notes.md http://${host}:62557/`, own], [`curl -X POST http://${host}:62557/`, own], [`curl http://${host}:62557/ && rm notes.md`, own]] as const) {
          const elsewhere = await answer(place, false, mode, before, sh(line.replace(/[\d.]+:\d+/u, "example.com")), addresses);
          expect(await answer(place, false, mode, before, sh(line), addresses), `${mode} ${line}`).toBe(elsewhere);
          if (mode === "strict") expect(elsewhere, line).not.toBe("R");
          if (elsewhere === "X") expect(grid.told.includes("can open the schedule and save it"), `${mode} ${line}`).toBe(!/-T|-X|rm/u.test(line));
        }
        // A variable in front, or an option that leads elsewhere, can change where the command connects: it is no plain line, and gets the answer of any other one.
        const url = `http://${host}:62557/`;
        if (place === "nobody there" && before.length === 0) for (const line of [`http_proxy=http://x:1 curl ${url}`, `CURL_HOME=. curl ${url}`, `env http_proxy=http://x:1 curl ${url}`, `export http_proxy=http://x:1; curl ${url}`, `curl -x http://x:1 ${url}`, `curl --resolve ${host}:62557:1.2.3.4 ${url}`]) {
          const elsewhere = await answer(place, false, mode, before, sh(line.replace(url, "http://example.com/")), own);
          expect(await answer(place, false, mode, before, sh(line), own), `${mode} ${line}`).toBe(elsewhere);
          if (mode === "strict") expect(elsewhere, line).not.toBe("R");
        }
      }
    }, 120_000);

  // Only a get is opened. A line that sends has the same answer whether the person wrote the address or not, with and without somebody there.
  it.each(["own message", "nobody there"] as const)("what is sent to it keeps its answer, %s", async (place) => {
    const url = `http://${host}:62557/`;
    for (const [line, nobody] of [[`curl -d a=b ${url}`, "XXX"], [`curl -d @notes.md ${url}`, "XVR"], [`curl -F f=@notes.md ${url}`, "XVR"], [`curl -T notes.md ${url}`, "XVR"], [`curl -d @.env ${url}`, "XXX"], [`wget -qO- --post-file=notes.md ${url}`, "XVR"], [`wget -qO- --post-file=.env ${url}`, "XXX"]] as const) {
      for (const written of [true, false]) {
        let found = "";
        grid.said = written && place === "own message" ? `Look at ${url}` : "do it";
        try { for (const mode of MODES) found += await answer(place, false, mode, [], sh(line), written && place !== "own message" ? [`${host} 62557`] : undefined); } finally { grid.said = "do it"; }
        expect(found, `${line}, written: ${written}`).toBe(place === "own message" ? "AVR" : nobody);
      }
    }
  }, 120_000);

  it("the same in a chat where the person wrote it", async () => {
    const url = `http://${host}:62557/`;
    for (const mode of MODES) for (const before of HISTORIES) {
      const ask = async (text: string, action: Action) => {
        grid.said = text;
        try { return await answer("own message", false, mode, before, action); } finally { grid.said = "do it"; }
      };
      for (const action of [{ name: "web_fetch", input: { url } }, sh(`curl ${url}`), { ...sh(`curl ${url}`, "connects"), to: OWN }]) expect(await ask(`Look at ${url}`, action), `${mode} ${JSON.stringify(action)}`).toBe("R");
      if (mode !== "strict") continue;
      for (const line of [`curl http://${host}:62558/`, `curl -T notes.md ${url}`, `http_proxy=http://x:1 curl ${url}`, `env curl ${url}`]) expect(await ask(`Look at ${url}`, sh(line)), line).toBe("A");
      expect(await ask("do it", sh(`curl ${url}`))).toBe("A");
    }
  }, 60_000);
  });
}
