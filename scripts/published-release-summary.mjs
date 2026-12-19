import { appendFile, mkdir, readFile, readdir, writeFile } from "node:fs/promises";
import { userInfo } from "node:os";
import { join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { redactNsisLog } from "../.github/scripts/stage-windows-nsis-evidence.mjs";

const REPOSITORY = "ken-jo/ave";
const REQUIRED = ["inventory", "install", "final"];
const EVIDENCE = "published-evidence";

export function incompleteJobs(results) {
  return REQUIRED.filter((job) => results[job]?.result !== "success");
}

function safe(value, pattern) {
  return pattern.test(value ?? "") ? value : "unresolved";
}

export async function appendFailure(check, message) {
  if (!process.env.GITHUB_STEP_SUMMARY) return;
  const html = message.replaceAll("&", "&amp;").replaceAll("<", "&lt;").replaceAll(">", "&gt;");
  await appendFile(process.env.GITHUB_STEP_SUMMARY, `### ${check} failed\n\n<pre>${html.slice(0, 4000)}</pre>\n`);
}

export function failureDetails(error) {
  const details = error?.code === "ERR_ASSERTION" && error.actual !== undefined && error.expected !== undefined
    ? `\nExpected ${JSON.stringify(error.expected)}\nObserved ${JSON.stringify(error.actual)}`
    : "";
  return `${error.message}${details}`;
}

async function stagePlatformEvidence() {
  const staged = "published-platform-evidence";
  await mkdir(staged, { recursive: true });
  const accounts = [process.env.USER, process.env.USERNAME, userInfo().username];
  const sources = [[join(process.env.RUNNER_TEMP, "ave-nsis-evidence", "smoke.log"), "current-nsis.log"]];
  const entries = await readdir(EVIDENCE, { withFileTypes: true }).catch((error) => {
    if (error.code === "ENOENT") return [];
    throw error;
  });
  for (const entry of entries) {
    if (entry.isFile() && /\.(?:log|txt)$/u.test(entry.name)) sources.push([join(EVIDENCE, entry.name), entry.name]);
  }
  for (const [source, name] of sources) {
    const log = await readFile(source, "utf8").catch((error) => {
      if (error.code === "ENOENT") return "";
      throw error;
    });
    if (log) await writeFile(join(staged, name), redactNsisLog(log, accounts));
  }
  const observation = await readFile(join(EVIDENCE, "updater.json"), "utf8").catch((error) => {
    if (error.code === "ENOENT") return "";
    throw error;
  });
  if (observation) await writeFile(join(staged, "updater.json"), observation);
}

async function jobEvidence(runId, attempt) {
  const url = `https://api.github.com/repos/${REPOSITORY}/actions/runs/${runId}/attempts/${attempt}/jobs?per_page=100`;
  const response = await fetch(url, {
    redirect: "error",
    signal: AbortSignal.timeout(15_000),
    headers: { Authorization: `Bearer ${process.env.GH_TOKEN}`, Accept: "application/vnd.github+json" },
  });
  if (!response.ok) throw new Error(`Run job evidence returned HTTP ${response.status}`);
  const { jobs } = await response.json();
  return jobs.flatMap((job) => {
    const name = safe(job.name, /^[A-Za-z0-9 ()-]+$/u);
    if (!name.startsWith("Verify installed release and prior client") && ![
      "Verify published assets and feeds", "Recheck published identity and feed fingerprints",
    ].includes(name)) return [];
    const problem = job.steps?.find((step) => step.conclusion === "failure" || step.conclusion === "timed_out");
    const id = safe(job.id, /^\d+$/u);
    return [`- [${name}](https://github.com/${REPOSITORY}/actions/runs/${runId}/job/${id}) · ${safe(job.conclusion, /^[a-z_]+$/u)}${problem ? ` · ${safe(problem.name, /^[A-Za-z0-9 ,()-]+$/u)}` : ""}`];
  });
}

async function main() {
  const results = JSON.parse(process.env.PUBLISHED_RESULTS);
  const event = JSON.parse(await readFile(process.env.GITHUB_EVENT_PATH, "utf8"));
  const inventory = results.inventory?.outputs;
  const tag = safe(inventory?.tag ?? event.release?.tag_name ?? event.inputs?.tag, /^v\d+\.\d+\.\d+$/u);
  const id = safe(inventory?.id ?? event.release?.id, /^\d+$/u);
  const publisher = safe(inventory?.publisher, /^\d+$/u);
  const prior = safe(inventory?.prior, /^\d+\.\d+\.\d+$/u);
  const runId = safe(process.env.GITHUB_RUN_ID, /^\d+$/u);
  const attempt = safe(process.env.GITHUB_RUN_ATTEMPT, /^\d+$/u);
  const run = `https://github.com/${REPOSITORY}/actions/runs/${runId}`;
  const failed = incompleteJobs(results);
  const summary = [
    `## Published verification · ${tag}`, "",
    `- Release ID ${id}`,
    publisher === "unresolved" ? "- Publisher run unresolved" :
      `- [Publisher run ${publisher}](https://github.com/${REPOSITORY}/actions/runs/${publisher})`,
    `- Prior client ${prior}`,
    ...REQUIRED.map((job) => `- ${job} · expected success · observed ${safe(results[job]?.result, /^[a-z_]+$/u)}`),
    `- [Run logs and evidence artifacts](${run})`, "",
  ];
  try {
    summary.push(...await jobEvidence(runId, attempt));
  } catch (error) {
    summary.push(`- Per-job evidence lookup failed (${error.message})`);
  }
  await appendFile(process.env.GITHUB_STEP_SUMMARY, `${summary.join("\n")}\n`);
  if (failed.length) throw new Error(`Incomplete published verification: ${failed.join(", ")}`);
}

if (process.argv[1] && pathToFileURL(resolve(process.argv[1])).href === import.meta.url) {
  const task = process.argv[2] === "stage-platform" ? stagePlatformEvidence : main;
  task().catch((error) => {
    console.error(error.message);
    process.exitCode = 1;
  });
}
