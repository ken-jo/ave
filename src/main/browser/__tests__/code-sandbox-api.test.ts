import { expect, it, vi } from "vitest";
import { runCodeInChild } from "../browser-code-sandbox-process.js";

it("rejects an unknown namespace or method before starting a sandbox run", async () => {
  const onConfinement = vi.fn();
  const dispatch = vi.fn();
  const options = { code: "return await browser.tabs({})", onConfinement, dispatch };
  // @ts-expect-error Exercise runtime validation of a namespace outside the closed set.
  await expect(runCodeInChild({ ...options, namespace: "unknown", methods: ["tabs"] }))
    .rejects.toMatchObject({ code: "sandbox-protocol", message: "Invalid code sandbox API" });
  // @ts-expect-error Inherited names are not methods, even alongside a valid method.
  await expect(runCodeInChild({ ...options, namespace: "browser", methods: ["tabs", "toString"] }))
    .rejects.toMatchObject({ code: "sandbox-protocol", message: "Invalid code sandbox API" });
  expect(onConfinement).not.toHaveBeenCalled();
  expect(dispatch).not.toHaveBeenCalled();
});
