import "./bare-program-lookup.js";
import { workerData } from "node:worker_threads";
import type { WindowsBootPathFactsWorkerData } from "../shared/windows-paths/protocol.js";
import { serveWindowsBootPathFacts } from "./windows-paths/path-facts-worker.js";

serveWindowsBootPathFacts(workerData as WindowsBootPathFactsWorkerData);
