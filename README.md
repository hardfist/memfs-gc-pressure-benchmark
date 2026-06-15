# memfs GC Pressure Benchmark

This repository measures how much V8 GC pressure is caused by retaining many
module-sized files in `memfs`.

The target scenario is 40,000 generated modules with roughly 300 lines each.
The benchmark compares three output strategies:

- `memfs`: write generated modules only to `memfs`
- `memfs-writeToDisk`: write to `memfs` and mirror each file to the native filesystem
- `native-tmpfs`: write only to the native filesystem, ideally a tmpfs path such as `/dev/shm`

This models the important `webpack-dev-middleware` distinction: enabling
`writeToDisk` still keeps the in-memory filesystem copy alive; it only adds a
native filesystem mirror.

## Requirements

- Node.js 20 or newer
- Linux with `/dev/shm` for the cleanest tmpfs comparison, or any writable temp directory

Install dependencies:

```bash
npm install
```

Run a small smoke test:

```bash
npm run bench:quick
```

Run the target 40k x 300-line benchmark:

```bash
npm run bench:target
```

The target run writes hundreds of MB of generated module content and can take a
while. By default output files are written under `/dev/shm/memfs-gc-pressure-benchmark`.

A checked-in target run from June 15, 2026 is available in
[`docs/target-result-2026-06-15.md`](docs/target-result-2026-06-15.md).

## Custom Runs

```bash
node bin/run-benchmark.mjs \
  --modules=40000 \
  --lines=300 \
  --modes=memfs,memfs-writeToDisk,native-tmpfs \
  --out-dir=/dev/shm/memfs-gc-pressure-benchmark \
  --max-old-space-size=4096
```

Useful options:

- `--modules=40000`: number of generated module files
- `--lines=300`: lines per generated module
- `--modes=...`: comma-separated subset of benchmark modes
- `--out-dir=...`: native filesystem output root
- `--max-old-space-size=4096`: old-space limit for the traced child process
- `--churn-rounds=80`: amount of allocation churn after outputs are retained

## Output

Each run writes:

- `results/<timestamp>.json`: parsed benchmark report
- `results/<timestamp>.trace.log`: raw `--trace-gc-nvp` output

The summary table includes:

- generated content size
- write time
- GC pause time during setup, churn, and cleanup, in milliseconds
- retained `heapUsed`, `external`, and `arrayBuffers` after forced GC

V8 GC kinds in the JSON report use the names from `--trace-gc-nvp`:

- `s`: Scavenge, minor GC
- `mc`: Mark-Compact, major GC

## Interpreting Results

If `memfs-writeToDisk` has memory and GC numbers close to `memfs`, that means
the disk mirror did not reduce V8-retained data. This is expected: the memfs file
tree and buffers are still live.

If `native-tmpfs` has much lower `heapUsed`, `external`, and `arrayBuffers`, the
generated content has moved out of the JavaScript heap and Buffer backing stores
tracked by V8. The operating system still stores the bytes, but they are no
longer part of the Node.js isolate's live object graph.
