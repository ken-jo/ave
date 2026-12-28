import "./bare-program-lookup.js";
import { createHash } from "node:crypto";
import { parentPort, workerData } from "node:worker_threads";

const port = parentPort;
if (!port) throw new Error("Transcript digest requires a parent port");
const size = workerData as number;
const hash = createHash("sha256");
let position = 0;

port.on("message", ({ offset, bytes }: { offset: number; bytes: Uint8Array }) => {
  if (offset !== position || position + bytes.length > size) throw new Error("Transcript digest offset changed");
  if (bytes.length) {
    hash.update(bytes);
    position += bytes.length;
    // Only acknowledge after the shared view is no longer in use.
    port.postMessage(position);
  } else {
    if (position !== size) throw new Error("Incomplete transcript digest");
    port.postMessage(hash.digest("hex"));
    port.close();
  }
});
