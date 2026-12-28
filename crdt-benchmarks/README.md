# Editing traces

`crdt-benchmarks` is a Hirsel driver for Linux. It launches a fresh process for
each engine and trace, checks its exit status, collects peak RSS with GNU time,
and writes a single `hirsel-perf-live/v1` document to stdout. The native worker
is the `measure` entry in `bench`. The JavaScript adapter loads one pinned
release Wasm binding per process. Yrs runs through its own `ywasm` package.

## Reproduce

Use the shared Hirsel toolchain, Node 25.2.1, npm and GNU time. Start in the
checkout. Use a scratch directory with the checkout available as `repo`,
and keep this directory as the working directory for the built programs.
Build before reserving a quiet CPU for the measurements.

```sh
export HIRSEL="$HOME/.cache/hirsel/self-host/hirsel" HIRSEL_CACHE_DIR="$HOME/.cache/hirsel"
work="$HOME/.cache/hirsel-scratch/crdt-benchmarks"
mkdir -p "$work"/{oracle,traces}
ln -sfn "$PWD" "$work/repo"
ln -sf "$(command -v node)" "$work/node"
npm ci --prefix bench/peers --ignore-scripts --no-audit --no-fund
grep -E ' (sequential_traces/(automerge-paper|seph-blog1|sveltecomponent|rustcode)|concurrent_traces/(clownschool|friendsforever))\.json\.gz$' oracle/traces.txt > "$work/oracle/traces.txt"
"$HIRSEL" run tools/fetch_traces --frozen \
  --grant 'Net=Resolve raw.githubusercontent.com;Connect 0.0.0.0/0 443-443 except non-global;Connect 2000::/3 443-443 except non-global;Tls raw.githubusercontent.com 443-443 System' \
  --grant Clock --grant Tasks --grant Stderr --dir "$work/oracle" --dir "$work/traces"
node bench/traces.mjs "$work/traces/josephg/editing-traces" "$work/traces.txt"
sha=$(git rev-parse HEAD)
digest=$(sha256sum bench/{hirsel.hdata,main.hirsel,measure.hirsel,traces.mjs,peers/bindings.mjs,peers/package-lock.json} crdt-benchmarks/{hirsel.hdata,main.hirsel} | sha256sum | cut -d' ' -f1)
cd "$work"
rev=$(head -1 "$HOME/.cache/hirsel/self-host/revision")
"$HIRSEL" build repo/bench --release --set build.root_limit=2147483648 \
  --dir . --grant Clock --grant Stdout -o fugue
"$HIRSEL" build repo/crdt-benchmarks --release --grant Exec=host -o crdt-benchmarks
./fugue plan
taskset -c "$CPU" ./crdt-benchmarks "$(hostname -s)" "$rev" "$digest" "$sha" peers 1 > crdt.json
```

Set `CPU` to an idle allowed core. The last argument is an odd sample count.
To compare kernels, build the same worker with the old kernel as `./baseline`,
then substitute the old kernel SHA for `peers` and use e.g. five samples.
The order rotates each round. The report retains individual samples and
uses per-metric medians. A ratio above one means the Hirsel measurement is
smaller. To profile one worker with repeated replay after one parse, run
`taskset -c "$CPU" "$HIRSEL" prof exec ./fugue --out trace.hprof -- measure automerge-paper 36`.

## Boundaries

* The conversion in `bench/traces.mjs` preserves the trace transactions, scalar
  offsets and expected final UTF-8. The Hirsel planner checks that offsets
  also work in the UTF-16 bindings by rejecting supplementary characters.
  These six traces pass. The planner also checks that each agent's edits form
  a causal chain and that the last transaction sees every agent's last edit.
* Each agent keeps one replica. For each transaction the planner walks the
  original parent graph using the benchmark's missing-history traversal.
  The plan replaces parent indexes with the sorted indexes of transactions
  to deliver to this agent. This realizes the same parent state as forking
  the first parent and merging the rest. No engine pays for plan generation
  or parsing in the replay timer.
* Replay includes replica creation, local edits, one commit per transaction
  where required, and all concurrent update extraction and delivery. Sequential
  replay retains no update log. Merge time is the subset spent delivering
  missing updates, including lookup and application. It has no sequential row.
  Fugue passes typed operations in memory. Loro, Automerge and Yrs pass updates
  or changes through their Wasm bindings. There is no transport or network.
* Encode and decode time one complete save and restore of the final document.
  The formats are Fugue Deflate, Loro snapshot, Automerge save and Yrs update
  V2. History retention and compression differ. Each worker compares the
  entire live and restored text with the original `endContent` outside the
  timers. A mismatch fails the run.
* RSS in KiB covers the whole worker, including runtime, input, parsing, replay,
  snapshots and validation. Wasm and native results describe those particular
  deployment paths. They cannot isolate the cost of each underlying algorithm.
