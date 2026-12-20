// The core protocol's public surface, for main and the core to import.
// The package imports nothing from outside this directory.
//
// What the decoder checks: the JSON-RPC envelope, the frame cap, raw line
// breaks, and that each method belongs to the sender's direction and kind.
// What it does not check: per-method params and results, including the
// required `deadlineMs`. Those are checked against the generated schema
// (schemas/core-protocol/1) by the dispatch layer that the generated
// forwarders in main add; until then the TypeScript method table is the only
// guard, and nothing outside tests sends frames.
export * from "./errors.js";
export * from "./framing.js";
export * from "./handshake.js";
export * from "./json.js";
export * from "./loopback-transport.js";
export type * from "./messages.js";
export * from "./methods.js";
export * from "./transport.js";
export * from "./version.js";
