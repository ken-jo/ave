import { isOfflineHolderConfinementActive } from "../../permissions/asrt-sandbox.js";
import { MemoryMapHostError } from "./errors.js";

// Local inference requires a proven offline container route.
export function assertLocalEmbeddingRuntime(): void {
  if (!isOfflineHolderConfinementActive()) throw new MemoryMapHostError("local-runtime-unavailable");
}
