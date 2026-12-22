import { expect, test } from "@playwright/test";
import { launchReviewApp, openUserBrowserTab, reviewPage, startReviewSite, typeAddress, type ReviewSite } from "./browser-review-fixture.js";
import { teardownSeededElectron, type SeededElectronContext } from "./seeded-electron.js";

let context: SeededElectronContext;
let site: ReviewSite;

test.beforeAll(async () => {
  site = await startReviewSite((_request, response, url) => {
    if (url.pathname !== "/local") return false;
    reviewPage(response, "<h1>Local</h1>", "Local");
    return true;
  });
  context = await launchReviewApp();
});
test.afterAll(async () => {
  await teardownSeededElectron(context);
  site.server.close();
});

// The control for the block in launchElectron: this machine answers and every other host fails, from Node, Chromium and a page.
test("the app under test reaches this machine and no other host", async () => {
  const { app, page } = context;
  const reach = (url: string) => app.evaluate(async ({ net, session }, target) => {
    const outcome = async (request: Promise<unknown>) => {
      try { await request; return "reached"; } catch (error) { return String((error as Error).cause ?? error); }
    };
    return {
      node: await outcome(fetch(target)),
      chromium: await outcome(net.fetch(target)),
      partition: await outcome(session.fromPartition("network-block").fetch(target)),
    };
  }, url);

  expect(await reach(`${site.base}/local`)).toEqual({ node: "reached", chromium: "reached", partition: "reached" });
  for (const host of ["example.com", "192.0.2.1"]) {
    const outcome = await reach(`http://${host}/`);
    expect(outcome.node).toContain(`External network is blocked in e2e: ${host}.`);
    expect(outcome.chromium).toContain("ERR_NAME_NOT_RESOLVED");
    expect(outcome.partition).toContain("ERR_NAME_NOT_RESOLVED");
  }

  await openUserBrowserTab(page);
  await typeAddress(page, "http://example.com/");
  await expect(page.getByTestId("browser-load-error")).toContainText("ERR_NAME_NOT_RESOLVED");
  await typeAddress(page, `${site.base}/local`);
  await expect(page.getByTestId("browser-load-error")).toHaveCount(0);
});
