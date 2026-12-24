import { describe, expect, it } from "vitest";
import { answerNoise, noiseDecrypt, noiseEncrypt, noiseKeyPair, startNoise } from "../noise.js";

const hex = (text: string) => Buffer.from(text, "hex");
const pair = (text: string) => noiseKeyPair(hex(text));

/** Published test vectors of an independent implementation: the same prologue, ephemeral keys and payloads for both patterns. */
const PROLOGUE = "John Galt";
const PSK = hex("54686973206973206d7920417573747269616e20706572737065637469766521");
const INITIATOR_EPHEMERAL = "893e28b9dc6ca8d611ab664754b8ceb7bac5117349a4439a6b0569da977c464a";
const RESPONDER_EPHEMERAL = "bbdb4cdbd309f1a1f2e1456967fe288cadd6f712d65dc7b7793d5e63da6b375b";
const INITIATOR_STATIC = "e61ef9919cde45dd5f82166404bd08e38bceb5dfdfded0a34c8df7ed542214d1";
const RESPONDER_STATIC = "4a3acbfdb163dec651dfa3194dece676d437029c62a408b4c5ea9114246e4893";
const FIRST = hex("4c756477696720766f6e204d69736573");
const SECOND = hex("4d757272617920526f746862617264");
const LATER = ["462e20412e20486179656b", "4361726c204d656e676572", "4a65616e2d426170746973746520536179", "457567656e2042f6686d20766f6e2042617765726b"].map(hex);

describe.each([
  {
    pattern: "NNpsk0" as const,
    initiator: { psk: PSK },
    responder: { psk: PSK },
    first: "ca35def5ae56cec33dc2036731ab14896bc4c75dbb07a61f879f8e3afa4c79447c37a89fc17813788d30df2d59501d6066f5f8aecc3406bbd9829f2d24a531b1",
    second: "95ebc60d2b1fa672c1f46a8aa265ef51bfe38e7ccb39ec5be34069f1448088432f29d79368ef9de4e1ae7a362fb05bf0ad668e026bf5714554497b3a720461",
    later: [
      "7c01e898a6201f36aecee532e29cd0b7f8ffa29d3366ad0dce39a6",
      "a9ff535aace3db6a1da1a7fb00fe2de2622bb373abad9fb42c00e0",
      "6cfc49a3e65472edc2d0152abe5ce950170a8a47c959f30bd48b5f0aacf29adbfd",
      "9bc86e6d974ed21ba04604a94aa68de21677eb409ead070c0cd569b069ee19ba142aa4c1a9",
    ],
  },
  {
    pattern: "IK" as const,
    initiator: { own: pair(INITIATOR_STATIC), responderKey: pair(RESPONDER_STATIC).publicKey },
    responder: { own: pair(RESPONDER_STATIC) },
    first: "ca35def5ae56cec33dc2036731ab14896bc4c75dbb07a61f879f8e3afa4c79444e417bc55c7a8166c993356c1be41ef67818a292426f301556c7f26b21d25ddb097153891a9a956cff47b83e63ad8d701c1342c209cff1ca5ecd43402762ac249e3bd3a4c0a145fe07cb5dae28ea13a3",
    second: "95ebc60d2b1fa672c1f46a8aa265ef51bfe38e7ccb39ec5be34069f144808843af2ccf9972e22afc67aeafcd25162f7f98c363b7762e3e4cb7d272e39f27a5",
    later: [
      "66acfc92e3197de166809e6d4d5d003dcc819a84bc3522ca53c9d9",
      "71f89aa6533a6de70b0826864dd75f60806ee40170c16290189eb3",
      "4795a3423550c8bf00386bd496a3e2c76c10669d2a75ab8f79b5094c5412a25705",
      "aa0bb39097555c918e40be82abc2b909eb79d9eb87adb07e268fc37323a6cf904fd01fb391",
    ],
  },
])("Noise $pattern", ({ pattern, initiator, responder, first, second, later }) => {
  const start = () => startNoise(pattern, { ...initiator, prologue: PROLOGUE, _ephemeralForTest: pair(INITIATOR_EPHEMERAL) }, FIRST);
  const receive = (message: Buffer) => answerNoise(pattern, { ...responder, prologue: PROLOGUE, _ephemeralForTest: pair(RESPONDER_EPHEMERAL) }, message);

  it("gives the published handshake and transport messages, and reads them", () => {
    const started = start();
    expect(started.message.toString("hex")).toBe(first);
    const received = receive(started.message);
    expect(received.payload).toEqual(FIRST);
    const answered = received.answer(SECOND);
    expect(answered.message.toString("hex")).toBe(second);
    const finished = started.finish(answered.message);
    expect(finished.payload).toEqual(SECOND);
    // The initiator sends the first transport message, then they alternate.
    for (const [index, ciphertext] of later.entries()) {
      const [from, to] = index % 2 === 0 ? [finished.transport, answered.transport] : [answered.transport, finished.transport];
      const payload = LATER[index] ?? Buffer.alloc(0);
      const n = Math.floor(index / 2);
      expect(noiseEncrypt(from.send, n, payload).toString("hex")).toBe(ciphertext);
      expect(noiseDecrypt(to.receive, n, hex(ciphertext))).toEqual(payload);
    }
  });

  it("refuses either handshake message with any one byte changed", () => {
    const { message } = start();
    const answer = receive(message).answer(SECOND).message;
    const changed = (bytes: Buffer, at: number) => Buffer.from(bytes.map((byte, index) => index === at ? byte ^ 1 : byte));
    for (let at = 0; at < message.length; at++) expect(() => receive(changed(message, at)), `byte ${at}`).toThrow();
    for (let at = 0; at < answer.length; at++) expect(() => start().finish(changed(answer, at)), `byte ${at}`).toThrow();
    expect(() => receive(message.subarray(0, 40))).toThrow();
  });

  it("refuses another prologue and a public key that gives no secret", () => {
    const { message } = start();
    expect(() => answerNoise(pattern, { ...responder, prologue: "other" }, message)).toThrow();
    expect(() => start().finish(Buffer.alloc(63))).toThrow();
  });
});

it("takes the nonce from the counter and refuses what is no counter", () => {
  const key = Buffer.alloc(32, 7);
  const sealed = noiseEncrypt(key, 3, Buffer.from("x"));
  expect(() => noiseDecrypt(key, 2, sealed)).toThrow();
  for (const n of [-1, 1.5, 2 ** 53]) expect(() => noiseEncrypt(key, n, Buffer.from("x"))).toThrow();
});
