import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { performance } from "node:perf_hooks";
import { createFsFromVolume, Volume } from "memfs";

const args = parseArgs(process.argv.slice(2));

const moduleCount = intArg("modules", 40_000);
const linesPerModule = intArg("lines", 300);
const modes = stringArg("modes", "memfs,memfs-writeToDisk,native-tmpfs")
  .split(",")
  .map(value => value.trim())
  .filter(Boolean);
const outRoot = path.resolve(stringArg("out-dir", defaultOutDir()));
const churnRounds = intArg("churn-rounds", 80);
const churnObjects = intArg("churn-objects", 30_000);
const churnSurvivors = intArg("churn-survivors", 4_000);

if (typeof global.gc !== "function") {
  throw new Error("Run this worker with --expose-gc.");
}

fs.mkdirSync(outRoot, { recursive: true });

for (const mode of modes) {
  await runScenario(mode);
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

function defaultOutDir() {
  const shm = "/dev/shm";
  if (process.platform !== "win32" && fs.existsSync(shm)) return path.join(shm, "memfs-gc-pressure-benchmark");
  return path.join(os.tmpdir(), "memfs-gc-pressure-benchmark");
}

function marker(name, value) {
  console.log(`@@${name}@@ ${JSON.stringify(value)}`);
}

function forceGc() {
  for (let i = 0; i < 4; i++) {
    global.gc();
  }
}

function memory() {
  return process.memoryUsage();
}

function rmrf(target) {
  fs.rmSync(target, { recursive: true, force: true });
}

function createModuleSource(index) {
  const lines = new Array(linesPerModule);
  lines[0] = `// generated module ${index}`;
  lines[1] = `const moduleId = ${index};`;
  for (let i = 2; i < linesPerModule - 2; i++) {
    lines[i] = `export const value_${i} = moduleId + ${i};`;
  }
  lines[linesPerModule - 2] = "export function run(input) {";
  lines[linesPerModule - 1] = `  return input + moduleId + ${Math.max(0, linesPerModule - 3)}; }`;
  return Buffer.from(`${lines.join("\n")}\n`);
}

async function runScenario(mode) {
  const scenarioName = `${mode}-${moduleCount}x${linesPerModule}`;
  const diskDir = path.join(outRoot, scenarioName);
  rmrf(diskDir);

  forceGc();
  const firstModuleBytes = createModuleSource(0).byteLength;
  marker("SCENARIO", {
    mode,
    moduleCount,
    linesPerModule,
    firstModuleBytes,
    estimatedContentBytes: firstModuleBytes * moduleCount,
    outRoot,
  });

  let holder = null;
  const writeStartedAt = performance.now();
  if (mode === "memfs") {
    holder = writeMemfs({ mirrorDir: null });
  } else if (mode === "memfs-writeToDisk") {
    holder = writeMemfs({ mirrorDir: diskDir });
  } else if (mode === "native-tmpfs") {
    holder = writeNative(diskDir);
  } else {
    throw new Error(`Unknown mode: ${mode}`);
  }

  const writeElapsedMs = performance.now() - writeStartedAt;
  marker("AFTER_WRITE_BEFORE_GC", { writeElapsedMs, memory: memory() });
  forceGc();
  marker("AFTER_WRITE_FORCED_GC", { writeElapsedMs, memory: memory() });

  const churnStartedAt = performance.now();
  runChurn();
  const churnElapsedMs = performance.now() - churnStartedAt;
  marker("RESULT", { churnElapsedMs, memory: memory() });

  marker("CLEANUP_START", { mode });
  cleanup(holder, diskDir);
  forceGc();
  marker("CLEANUP_RESULT", { memory: memory() });
}

function writeMemfs({ mirrorDir }) {
  const volume = new Volume();
  const memfs = createFsFromVolume(volume);
  memfs.mkdirSync("/out", { recursive: true });
  if (mirrorDir) fs.mkdirSync(mirrorDir, { recursive: true });

  for (let i = 0; i < moduleCount; i++) {
    const content = createModuleSource(i);
    const filename = `module-${String(i).padStart(5, "0")}.js`;
    memfs.writeFileSync(`/out/${filename}`, content);
    if (mirrorDir) {
      fs.writeFileSync(path.join(mirrorDir, filename), content);
    }
  }

  return { volume, mirrorDir };
}

function writeNative(dir) {
  fs.mkdirSync(dir, { recursive: true });
  for (let i = 0; i < moduleCount; i++) {
    const content = createModuleSource(i);
    const filename = `module-${String(i).padStart(5, "0")}.js`;
    fs.writeFileSync(path.join(dir, filename), content);
  }
  return { dir };
}

function runChurn() {
  let survivors = [];
  for (let round = 0; round < churnRounds; round++) {
    const objects = new Array(churnObjects);
    for (let i = 0; i < objects.length; i++) {
      objects[i] = { i, round, label: `${round}:${i}` };
    }
    survivors.push(objects.slice(0, churnSurvivors));
    if (survivors.length > 4) survivors.shift();
  }
  return survivors.length;
}

function cleanup(holder, diskDir) {
  if (holder?.volume) holder.volume.reset();
  if (holder?.dir) rmrf(holder.dir);
  if (holder?.mirrorDir) rmrf(holder.mirrorDir);
  rmrf(diskDir);
}
