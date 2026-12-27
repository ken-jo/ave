import { generateKeyPairSync } from "node:crypto";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, expect, it, vi } from "vitest";
import { noRetirementEvidence } from "../../model-wire-gate.js";
import { VercelUnifiedProvider } from "../adapter.js";

let folder: string | undefined;
afterEach(async () => {
  vi.unstubAllEnvs();
  if (folder) await rm(folder, { recursive: true, force: true });
});

it("asks for the Vertex access token through the provider transport", async () => {
  folder = await mkdtemp(join(tmpdir(), "ave-vertex-token-"));
  const keyFile = join(folder, "account.json");
  const { privateKey } = generateKeyPairSync("rsa", { modulusLength: 2048 });
  await writeFile(keyFile, JSON.stringify({
    type: "service_account", project_id: "fixture", client_email: "fixture@example.test",
    private_key: privateKey.export({ type: "pkcs8", format: "pem" }),
  }));
  vi.stubEnv("GOOGLE_APPLICATION_CREDENTIALS", keyFile);
  const seen: Array<{ host: string; authorization: string | null }> = [];
  const transport: typeof fetch = async (input, init) => {
    const url = new URL(input instanceof Request ? input.url : input);
    seen.push({ host: url.hostname, authorization: new Headers(init?.headers).get("authorization") });
    return url.hostname.endsWith("aiplatform.googleapis.com")
      ? new Response("{}", { status: 400, headers: { "content-type": "application/json" } })
      : Response.json({ access_token: "fixture-token", expires_in: 3600, token_type: "Bearer" });
  };
  const provider = new VercelUnifiedProvider("vertex-ai", "", undefined, transport, {
    vertexProject: "fixture", getRetiredModelId: noRetirementEvidence,
  });

  for await (const _event of provider.streamTurn({ model: "gemini-3-flash", systemPrompt: "", messages: [{ role: "user", content: "hi" }], tools: [] })) { /* drain */ }

  expect(seen).toEqual([
    { host: "oauth2.googleapis.com", authorization: null },
    { host: expect.stringMatching(/aiplatform\.googleapis\.com$/u), authorization: "Bearer fixture-token" },
  ]);
});
