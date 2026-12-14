import "./bare-program-lookup.js";
import { workerData } from "node:worker_threads";
import type { WindowsBootPathFactsWorkerData } from "../shared/windows-boot-path-facts.js";
import { serveWindowsBootPathFacts } from "./windows-boot-path-facts-worker.js";

serveWindowsBootPathFacts(workerData as WindowsBootPathFactsWorkerData);
