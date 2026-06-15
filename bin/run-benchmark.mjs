import fs from "node:fs";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const root = path.resolve(__dirname, "..");
const args = parseArgs(process.argv.slice(2));

const modules = intArg("modules", 40_000);
const lines = intArg("lines", 300);
const modes = stringArg("modes", "memfs,memfs-writeToDisk,native-tmpfs");
const maxOldSpaceSize = intArg("max-old-space-size", 4096);
const outDir = stringArg("out-dir", "/dev/shm/memfs-gc-pressure-benchmark");
const churnRounds = intArg("churn-rounds", 80);
const churnObjects = intArg("churn-objects", 30_000);
const churnSurvivors = intArg("churn-survivors", 4_000);
const resultsDir = stringArg("results-dir", path.join(root, "results"));

fs.mkdirSync(resultsDir, { recursive: true });

const worker = path.join(__dirname, "scenario-worker.mjs");
const workerArgs = [
  `--modules=${modules}`,
  `--lines=${lines}`,
  `--modes=${modes}`,
  `--out-dir=${outDir}`,
  `--churn-rounds=${churnRounds}`,
  `--churn-objects=${churnObjects}`,
  `--churn-survivors=${churnSurvivors}`,
];

const startedAt = new Date();
const result = spawnSync(
  process.execPath,
  [
    `--max-old-space-size=${maxOldSpaceSize}`,
    "--trace-gc-nvp",
    "--expose-gc",
    worker,
    ...workerArgs,
  ],
  {
    cwd: root,
    encoding: "utf8",
    maxBuffer: 512 * 1024 * 1024,
  },
);

const trace = `${result.stdout ?? ""}${result.stderr ?? ""}`;
const parsed = parseTrace(trace);
const finishedAt = new Date();
const report = {
  startedAt: startedAt.toISOString(),
  finishedAt: finishedAt.toISOString(),
  elapsedMs: finishedAt.getTime() - startedAt.getTime(),
  node: process.version,
  command: {
    modules,
    lines,
    modes,
    maxOldSpaceSize,
    outDir,
    churnRounds,
    churnObjects,
    churnSurvivors,
  },
  exitCode: result.status,
  signal: result.signal,
  scenarios: parsed,
};

const stamp = startedAt.toISOString().replace(/[:.]/g, "-");
const jsonPath = path.join(resultsDir, `${stamp}.json`);
const tracePath = path.join(resultsDir, `${stamp}.trace.log`);
fs.writeFileSync(jsonPath, `${JSON.stringify(report, null, 2)}\n`);
fs.writeFileSync(tracePath, trace);

printSummary(report, jsonPath, tracePath);

if (result.status !== 0) {
  process.exitCode = result.status ?? 1;
}

function parseArgs(argv) {
  const parsed = new Map();
  for (const arg of argv) {
    if (!arg.startsWith("--")) continue;
    const index = arg.indexOf("=");
    if (index === -1) {
      parsed.set(arg.slice(2), "true");
    } else {
      parsed.set(arg.slice(2, index), arg.slice(index + 1));
    }
  }
  return parsed;
}

function intArg(name, fallback) {
  const value = args.get(name);
  if (value == null) return fallback;
  const number = Number(value);
  if (!Number.isFinite(number) || number < 0) {
    throw new Error(`Invalid --${name}: ${value}`);
  }
  return Math.floor(number);
}

function stringArg(name, fallback) {
  return args.get(name) ?? fallback;
}

function parseTrace(trace) {
  const scenarios = [];
  let current = null;
  let phase = "setup";

  for (const line of trace.split(/\n/)) {
    if (line.startsWith("@@SCENARIO@@")) {
      current = {
        ...JSON.parse(line.slice("@@SCENARIO@@ ".length)),
        phases: {
          setup: emptyGcStats(),
          churn: emptyGcStats(),
          cleanup: emptyGcStats(),
        },
      };
      scenarios.push(current);
      phase = "setup";
      continue;
    }

    if (!current) continue;

    if (line.startsWith("@@AFTER_WRITE_BEFORE_GC@@")) {
      current.afterWriteBeforeGc = JSON.parse(line.slice("@@AFTER_WRITE_BEFORE_GC@@ ".length));
      continue;
    }
    if (line.startsWith("@@AFTER_WRITE_FORCED_GC@@")) {
      current.afterWriteForcedGc = JSON.parse(line.slice("@@AFTER_WRITE_FORCED_GC@@ ".length));
      phase = "churn";
      continue;
    }
    if (line.startsWith("@@RESULT@@")) {
      current.result = JSON.parse(line.slice("@@RESULT@@ ".length));
      continue;
    }
    if (line.startsWith("@@CLEANUP_START@@")) {
      phase = "cleanup";
      continue;
    }
    if (line.startsWith("@@CLEANUP_RESULT@@")) {
      current.cleanup = JSON.parse(line.slice("@@CLEANUP_RESULT@@ ".length));
      current = null;
      phase = "setup";
      continue;
    }

    const gc = line.match(/pause=([0-9.]+).*?gc=([a-z]+)/);
    if (gc) {
      addGc(current.phases[phase], gc[2], Number(gc[1]));
    }
  }

  return scenarios.map(scenario => ({
    ...scenario,
    phases: Object.fromEntries(
      Object.entries(scenario.phases).map(([name, stats]) => [name, finalizeGcStats(stats)]),
    ),
  }));
}

function emptyGcStats() {
  return {
    total: { count: 0, pauseMs: 0, maxPauseMs: 0 },
    byKind: {},
  };
}

function addGc(stats, kind, pauseMs) {
  add(stats.total, pauseMs);
  stats.byKind[kind] ??= { count: 0, pauseMs: 0, maxPauseMs: 0 };
  add(stats.byKind[kind], pauseMs);
}

function add(bucket, pauseMs) {
  bucket.count++;
  bucket.pauseMs += pauseMs;
  bucket.maxPauseMs = Math.max(bucket.maxPauseMs, pauseMs);
}

function finalizeGcStats(stats) {
  return {
    total: roundStats(stats.total),
    byKind: Object.fromEntries(
      Object.entries(stats.byKind).map(([kind, bucket]) => [kind, roundStats(bucket)]),
    ),
  };
}

function roundStats(bucket) {
  return {
    count: bucket.count,
    pauseMs: round(bucket.pauseMs),
    maxPauseMs: round(bucket.maxPauseMs),
  };
}

function printSummary(report, jsonPath, tracePath) {
  console.log(`# memfs GC pressure benchmark`);
  console.log(`node=${report.node} modules=${modules} lines=${lines} modes=${modes}`);
  console.log(`json=${path.relative(root, jsonPath)}`);
  console.log(`trace=${path.relative(root, tracePath)}`);
  console.log("");

  const rows = report.scenarios.map(scenario => {
    const setup = scenario.phases.setup.total.pauseMs;
    const churn = scenario.phases.churn.total.pauseMs;
    const cleanup = scenario.phases.cleanup.total.pauseMs;
    const afterWrite = scenario.afterWriteForcedGc.memory;
    const resultMemory = scenario.result.memory;
    return {
      mode: scenario.mode,
      contentMB: mb(scenario.estimatedContentBytes),
      writeMs: round(scenario.afterWriteForcedGc.writeElapsedMs),
      setupGcMs: setup,
      churnGcMs: churn,
      cleanupGcMs: cleanup,
      totalGcMs: round(setup + churn + cleanup),
      afterWriteHeapMB: mb(afterWrite.heapUsed),
      afterWriteExternalMB: mb(afterWrite.external),
      afterWriteArrayBuffersMB: mb(afterWrite.arrayBuffers),
      churnMs: round(scenario.result.churnElapsedMs),
      afterChurnHeapMB: mb(resultMemory.heapUsed),
    };
  });

  console.table(rows);
}

function mb(bytes) {
  return round(bytes / 1024 / 1024);
}

function round(value) {
  return Math.round(value * 10) / 10;
}
