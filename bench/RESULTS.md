# §6.2 spike: results

One run of each arm, with no re-runs, recorded on 2026-12-01. The kernel measured is main at S3 (`9f453cd`).
"Encoded bytes" in the document, trace and size-cap tables use the derived codec of that commit, which
`save` has since replaced.

## Machine and toolchain

- **Host:** `turbo2-sam`, AMD Ryzen 9 5950X (16 cores, 32 threads), 125 GiB, Linux 7.0.
- **Load:** the host was shared with other build lanes the whole time. The load average was
  50–70 on 32 threads, so p99 and max include scheduling noise. Medians are less affected.
- **Toolchain:** a release build of Hirsel main at `59b7cd64` (it reports `0.0.0-dev`). Both
  arms are release builds. v0.4.2-pre has no `rawInto` and refuses `crdt.Op` at the SDK boundary, so main was
  needed for the browser arm. Main needs two changes to the bench:
  - `min_hirsel: "0.4.4"` in each `hirsel.hdata`;
  - the sink forms of `std.file.read_string` and `std.hex.decode`.

  The bench was run from a scratch copy that has both changes. The committed bench targets
  v0.4.2-pre, which CI pins.
- **Browser:** Chrome for Testing 158.0.8127.88, headless. The page is cross-origin isolated, so
  `performance.now()` has 5 µs resolution.
- **Node:** v25.2.1, used by the driver and for the floor probes.

## Commands

```sh
node bench/traces.mjs /tmp/ref-editing-traces OUT/traces.txt   # josephg/editing-traces
hirsel run bench --release --set build.root_limit=1073741824 --dir OUT --grant Clock --grant Stdout
hirsel sdk ts bench --target wasm32-unknown-unknown --entry local/crdt_bench@1/calls/keystroke \
  --entry local/crdt_bench@1/calls/remote --entry local/crdt_bench@1/calls/pass --output SDK
node bench/browser.mjs SDK OUT ~/.local/share/hirsel-browser/current
```

## Documents

| Doc | Scalars | Runs `R` | `text` bytes | Encoded bytes | Build |
|---|---|---|---|---|---|
| D-blocks (block 0 of 20,000) | 100 | 18 | 118 | 1,170 | 0.64 s for all 20,000 |
| D-one | 2,000,000 | 100,271 | 2,117,227 | 7,751,239 | 22.9 s |
| D-wide | 2,000,000 | 11 | 5,748,986 | 5,749,646 | 0.04 s |

D-one's encoded size is 7.75 MB, against a target of `B + 5.7 MB` = 7.82 MB and under 8 MB, so
it **passes**.

D-wide's runs are unsettled, because `compact` comes in S5. Every run is multibyte, so the scan
inside a run costs the same as on settled runs.

## Table

Times are median / p99. **Bold** marks a miss against the §6.2 target.

- **Whole call:** writing the arguments after the `Text` in place, plus `rawInto`.
- **In-guest:** `hc_run`, timed by wrapping `WebAssembly.Instance`.
- **Native:** the kernel call alone (`insert` + `to16`, or `apply`), timed with `host.mono_ns`.

| Doc | Call | Position | Native | Target | Browser whole | Browser in-guest | Target |
|---|---|---|---|---|---|---|---|
| D-blocks | keystroke | random | 2.5 / 3.5 µs | 5 µs | **195 / 650 µs** | 190 / 640 µs | 0.1 ms whole |
| D-blocks | apply | random | 1.9 / 2.5 µs | 5 µs | **130 / 430 µs** | 125 / 415 µs | 0.1 ms whole |
| D-blocks | keystroke | typing | 4.7 / **16.3 µs** | 5 µs | **205 / 400 µs** | 195 / 380 µs | 0.1 ms whole |
| D-blocks | apply | typing | 3.3 / **10.9 µs** | 5 µs | **130 / 335 µs** | 125 / 295 µs | 0.1 ms whole |
| D-one | keystroke | random | **2.05 / 7.75 ms** | 0.5 ms | refused: `WireLimit` | refused | 8 ms whole, 1 ms in-guest |
| D-one | apply | random | **1.49 / 4.50 ms** | 0.5 ms | refused | refused | |
| D-one | keystroke | typing | 0.34 / **1.01 ms** | 0.5 ms | refused | refused | |
| D-one | apply | typing | **0.93 / 2.61 ms** | 0.5 ms | refused | refused | |
| D-wide | keystroke | random | **1.07 / 3.95 ms** | 0.5 ms | refused | refused | 1 ms in-guest |
| D-wide | apply | random | **1.33 / 5.21 ms** | 0.5 ms | refused | refused | |
| D-wide | keystroke | typing | 64 / 82 µs | 0.5 ms | refused | refused | |
| D-wide | apply | typing | 37 / 51 µs | 0.5 ms | refused | refused | |
| D-one | guest heap peak | | | | not measured: refused | | none |

**The browser arm cannot carry D-one or D-wide.** The compute ABI's wire limit is 1 MiB: the
descriptor in `compute.wasm` has `wireBytes: 1048576`, a constant in Hirsel at that
commit. The binding refuses a tuple larger than that
before it reaches the guest. D-one (7.75 MB) and D-wide (5.75 MB) are refused on the first
call, and the run stopped there. No `Text` over 1 MiB encoded crosses a compute call, and
neither does its result. One real trace below, `seph-blog1`, is already over that size at
57k scalars.

## Profiles

### D-blocks browser: wasm32 lowering, not the ABI floor

The probes ran in Node v25, which uses the same V8, on block 0 of D-blocks, 3,000 calls each.
Times are medians, in-guest.

| Call | In-guest median |
|---|---|
| `pass(take t) -> t` (decode, then encode, with no kernel work) | 13 µs |
| keystroke on an empty `Text` (32 bytes) | 60–70 µs |
| keystroke on block 0 | 155 µs |
| the same keystroke, native | 2.5 µs |

The `bytes` limit (2^16 to 2^31) and the `steps` limit (2^20 to 2^40) do not change the
medians.

So the ABI's per-call floor is about 13 µs, inside the 0.1 ms target. The rest is the kernel's
own code on wasm32, about 60× its native time. A V8 CPU profile of the keystroke loop puts 22%
of self time in one 87-byte function, wasm function 24. It is a bounded `memory.copy` helper
with an 8 MiB size check, and it is called from the kernel's list operations. A further 9% is
in function 6, 632 bytes with loops, which looks like the allocator.

### D-one native: three O(R) passes per edit

`perf record` ran on a release build of the bench that builds D-one and runs 2,000 samples of
each random cell. Everything is inlined into one body, so the loops below are identified by
their strides.

| Share of samples | Where |
|---|---|
| 52.6% | `memmove`: the tail splices of `runs`, `text` and `index` in `put_insert`, `kill` and `replace`; this also includes the untimed per-sample `clone` |
| ~22% | `rebuild_sums`: a 40-byte stride (`run_at`), with `r % 64` tested. It runs from the edit's block to the end of `runs` |
| ~17% | the ordinal renumber in `replace`: a 16-byte stride, reading and writing the word at +12. It runs over every `index` record whenever the run count changes |

Each of the three is linear in `R` (or in bytes after the edit). D-wide's random misses are the
scan inside a run (`walk` over up to 1.4 MB of one run's UTF-8), plus the `text` splice.

## Law-3 traces: `R` and encoded bytes per live scalar

All 10 traces replay to their `endContent`. The concurrent ones follow the fork-and-merge recipe
of `concurrent_traces/README.md`.

| Trace | Txns | Live scalars | `R` | `R` / scalar | Encoded bytes | Bytes / scalar | `endContent` |
|---|---|---|---|---|---|---|---|
| sequential/automerge-paper | 259,778 | 104,852 | 12,387 | 0.118 | 800,884 | 7.64 | equal |
| sequential/clownschool_flat | 23,136 | 21,148 | 4,515 | 0.213 | 274,872 | 13.00 | equal |
| sequential/friendsforever_flat | 26,078 | 21,362 | 3,807 | 0.178 | 235,306 | 11.02 | equal |
| sequential/json-crdt-blog-post | 21,411 | 31,510 | 2,587 | 0.082 | 176,944 | 5.62 | equal |
| sequential/json-crdt-patch | 18,639 | 49,302 | 4,297 | 0.087 | 290,832 | 5.90 | equal |
| sequential/rustcode | 36,981 | 65,218 | 12,505 | 0.192 | 767,882 | 11.77 | equal |
| sequential/seph-blog1 | 137,154 | 56,769 | 18,222 | 0.321 | 1,080,653 | 19.04 | equal |
| sequential/sveltecomponent | 18,335 | 18,451 | 5,813 | 0.315 | 345,103 | 18.70 | equal |
| concurrent/clownschool | 23,136 | 21,148 | 1,421 | 0.067 | 101,032 | 4.78 | equal |
| concurrent/friendsforever | 26,078 | 21,362 | 2,162 | 0.101 | 142,874 | 6.69 | equal |

`R` per live scalar ranges from 0.07 to 0.32, and encoded bytes per live scalar from 4.8 to 19.
Dead runs count toward both, because no trace is compacted. D-one assumes 0.05, which is lower
than every real trace.

## Decision rule

- **Rule 1 fires.** Every D-blocks browser cell misses the 0.1 ms whole-call target, and native
  D-blocks typing misses 5 µs at p99. The profile above goes to the core orchestrator. The
  kernel does not change for this rule. The cause is not the per-call floor that rule 1 names
  (13 µs) but the wasm32 lowering of the kernel's code.
- **Rule 2 is not applied, and the kernel is unchanged.** Native D-one and D-wide random miss by
  4× to 15×, so in-guest would miss too. But in-guest D-one and D-wide cannot be measured at
  all, because of the 1 MiB wire limit. And the chunked layout rule 2 prescribes does not fit
  the spec as written:
  1. **Fixed-size chunks against the canonical encoding.** §4.2 makes the encoding canonical,
     and `converge` compares replicas byte for byte. With fixed-size chunks, chunk boundaries
     either depend on edit history, which breaks canonicity, or are repacked to fixed
     positions, which moves O(n) again.
  2. **A wrong target.** Chunking `runs` and `text` leaves the `index` ordinal renumber (~17%)
     linear in `R`.
  3. **D-one is out of reach.** With a 1 MiB cap on what crosses a call, D-one is not a
     reachable block in the browser at all. At the traces' density, the cap allows a block of
     about 55k to 220k live scalars, so `R` is about 18k. The O(R) costs above shrink about 5×
     at that size.

  Whether to chunk, and how, depends on the block cap, which is Q1 and the core's ABI. That is
  a design call for the spec owner.

## S2b capacity run

Hirsel `cbd2113e9d06eea98bcbdc820895dbcaf799c010` on turbo2-sam (AMD Ryzen 9 5950X), recorded on 2026-12-02.
The toolchain was a release build. The native arm used LLVM release code. The browser arm
used Chrome for Testing 158.0.8127.88 on shielded CPUs 16–19. The first browser attempt was
interrupted. The table uses the one completed browser run.

```sh
hirsel run bench --release --locked --set build.root_limit=1073741824 \
  --dir OUT --grant Clock --grant Stdout -- d-cap
hirsel sdk ts bench --locked --target wasm32-unknown-unknown \
  --entry local/crdt_bench@1/calls/keystroke --entry local/crdt_bench@1/calls/remote --output SDK
node bench/browser.mjs SDK OUT ~/.local/share/hirsel-browser/current PROFILE --d-cap
```

Those are the arguments of that commit. `browser.mjs` now takes a document and a sample count in place
of `PROFILE --d-cap`, and its SDK also needs `--entry local/crdt_bench@1/calls/length`.

The two random-index fixtures each encode to 327,552 bytes. The ASCII fixture has
5,000 runs and 46,572 scalars. The wide fixture has four settled runs and 109,096 scalars.
The typing fixtures start at 317,552 and 307,552 bytes, respectively, and use the reserved
space for 10,000 consecutive keystrokes.

Each cell reports median / p99 in milliseconds over 10,000 samples. The p99 targets are
0.5 ms native, 1 ms inside the guest, and 2 ms for the whole browser call.

| Document | Call | Position | Native | Browser guest | Browser whole |
|---|---|---|---:|---:|---:|
| D-cap-ascii | keystroke | random | 0.024 / 0.094 | 0.535 / 0.740 | 0.820 / 1.030 |
| D-cap-ascii | keystroke | typing | 0.008 / 0.019 | 0.450 / 0.770 | 0.730 / 1.055 |
| D-cap-ascii | apply | random | 0.016 / 0.076 | 0.525 / 0.715 | 0.805 / 1.010 |
| D-cap-ascii | apply | typing | 0.006 / 0.008 | 0.130 / 0.180 | 0.405 / 0.455 |
| D-cap-wide | keystroke | random | 0.041 / 0.078 | **1.025 / 1.985** | **1.310 / 2.275** |
| D-cap-wide | keystroke | typing | 0.009 / 0.021 | 0.405 / 0.725 | 0.675 / 1.000 |
| D-cap-wide | apply | random | 0.034 / 0.126 | **1.025 / 1.985** | **1.305 / 2.275** |
| D-cap-wide | apply | typing | 0.005 / 0.010 | 0.085 / 0.165 | 0.350 / 0.430 |

| Document | Native peak encoded bytes | Browser peak encoded bytes | Guest heap upper bound (bytes) |
|---|---:|---:|---:|
| D-cap-ascii | 327,665 | 327,665 | 983,040 |
| D-cap-wide | 327,666 | 327,666 | 983,040 |

Both fixtures stayed below 327,680 encoded bytes on both arms. Guest heap bounds come
from byte-budget bisection on one random keystroke per fixture, to within 4 KiB.
Wide random edits missed both browser latency targets, marked in bold above.

The seeded edit law matched the full recomputation on Cranelift, LLVM, and wasm32.
Cranelift and LLVM each passed all 35 laws. Wasm32 also matched all 256 native parity
traces byte for byte.

## Saved size against Loro

Bytes, with Loro 1.19.1 from crates.io, locked in `oracle/Cargo.lock`, unmodified. The kernel columns
are what `oracle/kernel` prints and the Loro columns what the `loro-oracle` CI job prints, which also
checks that the two texts are equal. "Before" is the derived codec that `save` replaced. "Plain" and
"Deflate" are the two `Pack`s of one text. "Compacted" is Deflate after `compact`. The last column is
Deflate over Loro's state.

| Trace | Before | Plain | Deflate | Compacted | Loro state | Loro snapshot | Ratio |
|---|---:|---:|---:|---:|---:|---:|---:|
| sequential/automerge-paper | 800,884 | 141,140 | 51,406 | 42,338 | 68,500 | 308,782 | 0.75 |
| sequential/seph-blog1 | 1,080,653 | 111,355 | 57,255 | 36,402 | 58,462 | 417,500 | 0.98 |
| sequential/rustcode | 767,882 | 103,768 | 41,614 | 23,197 | 36,909 | 390,936 | 1.13 |
| sequential/friendsforever_flat | 235,306 | 32,988 | 16,198 | 14,045 | 23,017 | 70,896 | 0.70 |
| sequential/clownschool_flat | 274,872 | 34,798 | 15,692 | 13,735 | 23,250 | 73,981 | 0.67 |
| sequential/json-crdt-blog-post | 176,944 | 38,582 | 15,065 | 13,463 | 22,037 | 73,994 | 0.68 |
| sequential/sveltecomponent | 345,103 | 35,874 | 16,781 | 6,993 | 11,110 | 128,847 | 1.51 |
| sequential/json-crdt-patch | 290,832 | 61,352 | 17,399 | 14,223 | 25,791 | 106,793 | 0.67 |
| concurrent/friendsforever | 142,874 | 29,121 | 13,198 | 12,073 | 22,559 | 72,271 | 0.59 |
| concurrent/clownschool | 101,032 | 26,069 | 11,432 | 10,574 | 20,324 | 72,048 | 0.56 |

"State" is `ExportMode::state_only`, "Snapshot" adds the history. A document opened from
Loro's state refuses an edit whose author had not yet seen that state ("dependencies … not included
in the shallow history"); the same job checks this with an insert made beside a deletion.
A kernel save holds no history either, but it keeps the ID and place of every deleted range, so it
merges such an edit. `compact` drops those ranges, which makes "Compacted" the closer match to
Loro's state: it takes only edits made after the compaction.

Before, runs took 56 to 67% of the bytes, the ID index 21 to 27% and the text 5 to 21%. The index
and the sums are now derived on load, and runs are columns of varints that leave out what the
neighbouring run implies.

### Time to save and load

Milliseconds on 2026-12-22. "Before" is the kernel at `57595c0`; both write the same saves. Each run
takes the best of 9 rounds, and a time here is the best of 4 runs. The ratio is the median of 4 paired
ratios with their range, in old, new, new, old order. Release builds, CPUs 0, 2, 8 and 10 of a shared
server (load 90 to 180), so trust the ratios more than the times.

| Trace | Load before | Load | Ratio | Load and first edit | Deflate save before | Save | Ratio | Plain save before | Save | Ratio |
|---|---:|---:|---:|---:|---:|---:|---:|---:|---:|---:|
| sequential/automerge-paper | 6.63 | 2.43 | 0.37 (0.20–0.90) | 3.04 | 12.8 | 8.07 | 0.52 (0.34–0.65) | 6.51 | 1.52 | 0.21 (0.13–0.28) |
| sequential/seph-blog1 | 10.2 | 4.22 | 0.41 (0.28–0.49) | 4.38 | 16.2 | 8.43 | 0.49 (0.36–0.57) | 10.3 | 2.55 | 0.22 (0.18–0.25) |
| sequential/rustcode | 11.3 | 2.10 | 0.21 (0.17–0.29) | 2.22 | 22.3 | 11.8 | 0.54 (0.53–0.67) | 11.6 | 1.29 | 0.13 (0.08–0.15) |
| sequential/friendsforever_flat | 1.91 | 0.74 | 0.42 (0.30–0.43) | 0.68 | 3.60 | 2.10 | 0.42 (0.32–0.60) | 1.64 | 0.40 | 0.24 (0.19–0.26) |
| sequential/clownschool_flat | 3.98 | 0.69 | 0.15 (0.12–0.23) | 0.89 | 4.29 | 2.03 | 0.37 (0.33–0.55) | 2.18 | 0.33 | 0.22 (0.15–0.24) |
| sequential/json-crdt-blog-post | 0.88 | 0.46 | 0.46 (0.37–0.52) | 0.46 | 2.90 | 1.45 | 0.24 (0.21–0.65) | 0.93 | 0.21 | 0.21 (0.18–0.33) |
| sequential/sveltecomponent | 2.61 | 1.05 | 0.40 (0.37–0.45) | 1.10 | 4.47 | 2.08 | 0.31 (0.24–0.50) | 2.77 | 0.64 | 0.19 (0.11–0.25) |
| sequential/json-crdt-patch | 2.30 | 0.98 | 0.41 (0.40–0.44) | 0.93 | 7.57 | 2.68 | 0.58 (0.23–0.79) | 1.87 | 0.46 | 0.24 (0.21–0.29) |
| concurrent/friendsforever | 1.07 | 0.62 | 0.57 (0.53–0.61) | 0.58 | 3.64 | 1.70 | 0.31 (0.29–0.47) | 1.05 | 0.25 | 0.25 (0.23–0.25) |
| concurrent/clownschool | 0.60 | 0.46 | 0.55 (0.53–0.77) | 0.42 | 1.70 | 1.41 | 0.71 (0.68–0.84) | 0.48 | 0.16 | 0.24 (0.23–0.34) |
| scattered, 100,000 places | 151 | 76.7 | 0.45 (0.43–0.68) | 75.5 | 295 | 158 | 0.51 (0.48–0.68) | 185 | 39.7 | 0.23 (0.18–0.35) |
| visits, 10,000 places | 67.9 | 37.9 | 0.55 (0.37–0.57) | 35.9 | 126 | 95.0 | 0.66 (0.61–0.75) | 65.0 | 17.5 | 0.27 (0.19–0.31) |

`load` decodes and checks everything, so a first edit after it costs no more. Loro postpones that
work: importing a state without history keeps each container's bytes, reading the text decodes only
the string at their front, and the first edit decodes the runs. Loading therefore compares fairly
with Loro only up to the first edit, which `speed` now times on both sides. Loro also keeps the bytes
of a text that has not changed, so `speed` edits before each save.

Beside Loro 1.19.1, in its own Rust build, on the same server (load 30 to 90): milliseconds, each the
best of 3 runs, and the median of 3 paired ratios with their range. Loro saves its state without
history. "Generated" are the oracle's own long traces, with as long a text as those above and fewer
edits.

| Trace | Load | Loro | Load and first edit | Loro | Now / Loro | Deflate save | Loro | Now / Loro | Plain save / Loro |
|---|---:|---:|---:|---:|---:|---:|---:|---:|---:|
| sequential/automerge-paper | 2.84 | 0.09 | 2.77 | 10.2 | 0.23 (0.11–0.29) | 7.43 | 14.3 | 0.39 (0.18–0.54) | 0.09 (0.04–0.12) |
| sequential/seph-blog1 | 2.76 | 0.07 | 2.68 | 4.96 | 0.78 (0.54–0.81) | 5.68 | 8.74 | 0.84 (0.65–0.89) | 0.25 (0.19–0.28) |
| sequential/rustcode | 1.68 | 0.04 | 1.62 | 0.57 | 2.82 (1.87–2.95) | 4.30 | 0.99 | 4.34 (2.68–4.53) | 1.07 (0.65–1.13) |
| sequential/friendsforever_flat | 0.70 | 0.06 | 0.71 | 2.32 | 0.30 (0.30–0.34) | 1.86 | 3.69 | 0.52 (0.49–0.57) | 0.11 (0.10–0.12) |
| sequential/clownschool_flat | 0.88 | 0.05 | 0.88 | 2.07 | 0.36 (0.35–0.43) | 2.18 | 2.62 | 0.65 (0.61–0.83) | 0.14 (0.14–0.18) |
| sequential/json-crdt-blog-post | 0.40 | 0.04 | 0.40 | 1.44 | 0.35 (0.28–0.44) | 1.21 | 1.52 | 0.78 (0.77–1.21) | 0.12 (0.11–0.19) |
| sequential/sveltecomponent | 1.12 | 0.02 | 1.10 | 0.26 | 4.22 (4.10–4.31) | 2.18 | 0.38 | 5.57 (5.06–5.71) | 1.69 (1.52–1.71) |
| sequential/json-crdt-patch | 0.86 | 0.05 | 0.84 | 1.40 | 0.65 (0.60–0.65) | 2.41 | 2.08 | 1.17 (1.16–1.18) | 0.22 (0.22–0.22) |
| concurrent/friendsforever | 0.36 | 0.04 | 0.35 | 2.15 | 0.16 (0.14–0.26) | 1.04 | 2.69 | 0.37 (0.30–0.57) | 0.05 (0.04–0.08) |
| concurrent/clownschool | 0.29 | 0.05 | 0.28 | 2.21 | 0.11 (0.10–0.19) | 0.92 | 3.36 | 0.23 (0.13–0.27) | 0.03 (0.01–0.03) |
| generated/scattered | 2.88 | 0.12 | 3.07 | 1.99 | 1.54 (1.30–1.63) | 8.07 | 2.58 | 2.90 (2.19–3.73) | 0.50 (0.38–0.75) |
| generated/visits | 2.10 | 0.12 | 2.03 | 2.38 | 0.91 (0.85–0.92) | 6.82 | 3.37 | 2.02 (1.90–3.77) | 0.26 (0.13–0.26) |

Loro's state has no deleted text, while a save keeps every tombstone until `compact`. The recorded
traces where Loro is ahead, `rustcode` and `sveltecomponent`, are the two whose saves `compact` shrinks
most (table above).

In a Deflate save, compression is most of what is left. The tables above are from saves at level 6. A
save then searched less: level 5 for the tokens and the text, 3 for the number columns and 6 for the
marks, all through one encoder. The tokens and the text are at level 3 since ("Where a save spends its time"). `Plain` saves are byte for byte what they were. `load` lost most of its
loops over single bytes, in the numbers and at the end of each run's text.

Against the kernel at `ce1d927`, thousands of instructions a call, which other work on the server does
not disturb as it does times. "Native" is a release build. "Wasm" is `bench/editor` in Node 25.2.1 with
V8's optimizing compiler alone (`--no-liftoff`); its baseline compiler alone gives ratios within 0.05
of these.

| Trace | Load native | Now | Ratio | Load Wasm | Now | Ratio | Save native | Now | Ratio | Save Wasm | Now | Ratio | Deflate bytes | Now |
|---|---:|---:|---:|---:|---:|---:|---:|---:|---:|---:|---:|---:|---:|---:|
| sequential/automerge-paper | 21,040 | 18,998 | 0.90 | 38,672 | 30,521 | 0.79 | 52,206 | 44,136 | 0.85 | 88,705 | 74,594 | 0.84 | 50,479 | 50,585 |
| sequential/rustcode | 19,754 | 18,170 | 0.92 | 37,186 | 28,663 | 0.77 | 43,738 | 36,798 | 0.84 | 73,262 | 59,951 | 0.82 | 40,973 | 41,135 |
| sequential/sveltecomponent | 9,320 | 8,665 | 0.93 | 16,979 | 14,957 | 0.88 | 17,304 | 14,700 | 0.85 | 28,966 | 23,055 | 0.80 | 16,563 | 16,447 |
| generated/scattered | 27,524 | 24,644 | 0.90 | 53,105 | 37,914 | 0.71 | 55,781 | 43,532 | 0.78 | 93,239 | 67,767 | 0.73 | 43,721 | 44,601 |

In Chrome, paired as in the next section, a page's first load falls in three of the five traces and its sixth
in four; the save is conclusive only in `rustcode`. Ratios to the kernel at `ce1d927`. "Load" is the median
of 9 in a page that has replayed the trace; the first and sixth are a fresh page's:

| Trace | Open | First load | Sixth load | Load | Save | Edits | Key |
|---|---:|---:|---:|---:|---:|---:|---:|
| sequential/automerge-paper | 0.94 (0.89–1.00) | 0.89 (0.80–0.95) | 0.89 (0.82–0.95) | 0.92 (0.76–1.02) | 0.86 (0.77–1.01) | 1.01 (0.92–1.06) | 1.10 (1.02–1.28) |
| sequential/seph-blog1 | 0.91 (0.83–0.99) | 0.85 (0.77–0.94) | 0.76 (0.67–0.86) | 0.92 (0.85–1.02) | 0.88 (0.78–1.03) | 1.04 (0.93–1.21) | 1.02 (0.96–1.09) |
| sequential/rustcode | 1.00 (0.93–1.04) | 0.86 (0.81–0.97) | 0.95 (0.85–1.07) | 0.85 (0.78–1.14) | 0.75 (0.65–0.84) | 1.10 (1.04–1.17) | 0.80 (0.64–0.97) |
| sequential/json-crdt-patch | 1.00 (0.95–1.08) | 0.94 (0.87–1.01) | 0.82 (0.58–0.91) | 0.75 (0.61–0.95) | 0.80 (0.56–1.08) | 1.02 (0.85–1.22) | 0.93 (0.80–1.36) |
| sequential/sveltecomponent | 0.98 (0.93–1.07) | 0.94 (0.87–1.02) | 0.83 (0.73–0.87) | 0.87 (0.65–0.95) | 0.95 (0.87–1.17) | 0.98 (0.91–1.06) | 0.93 (0.72–1.23) |

Edits and keys were not meant to change, and do the same work. In Node the edits of `rustcode` take 4.810
billion instructions at `ce1d927` and 4.817 now, those of `automerge-paper` 13.943 and 13.935, and a key in
`automerge-paper` 102 thousand in both. In 40 more pairs in Chrome the edits of `rustcode` are at 0.99
(0.96–1.01). The keys follow nine rounds of loads, which make V8 discard optimized code of the generated
JavaScript that every call shares. The first 2000 keys then take 102 thousand instructions each instead of
56, in every build, and their time varies. Over three windows, 74 pairs, they are at 1.07 (1.02–1.19), and
at 1.03 (0.93–1.10) with the reserve below, which does not touch them. The next two batches of 2000 keys, in
32 pairs, are at 0.97 (0.81–1.16) and 0.95 (0.76–1.08), so no slowdown shows once that code is optimized again.

A load now also reserves the inflated bytes before it decodes them, never more than 1032 for each byte
that arrived. The buffer no longer grows and copies its way up, which costs most while a page's code is
new. The first load falls in four of the five traces, by 21% to 30%. One later load, the second or the
third, is slower in three. The time with the reserve over the time without, for the loads of a fresh page in
order:

| Trace | Open | First load | Second | Third | Fourth | Fifth | Sixth |
|---|---:|---:|---:|---:|---:|---:|---:|
| sequential/automerge-paper | 0.90 (0.83–0.98) | 0.79 (0.74–0.87) | 1.16 (0.92–1.32) | 1.06 (1.02–1.16) | 0.97 (0.91–1.04) | 0.87 (0.78–0.94) | 1.01 (0.92–1.13) |
| sequential/seph-blog1 | 0.92 (0.86–1.02) | 0.88 (0.78–1.02) | 1.35 (1.15–1.57) | 1.07 (0.98–1.25) | 0.91 (0.85–1.04) | 1.00 (0.86–1.19) | 0.86 (0.84–0.96) |
| sequential/rustcode | 0.86 (0.81–0.89) | 0.75 (0.71–0.85) | 0.97 (0.83–1.24) | 1.28 (1.13–1.39) | 1.01 (0.92–1.16) | 0.98 (0.92–1.07) | 0.93 (0.80–1.04) |
| sequential/json-crdt-patch | 0.87 (0.79–0.91) | 0.70 (0.66–0.78) | 1.10 (0.90–1.36) | 0.99 (0.84–1.32) | 1.06 (0.93–1.27) | 0.94 (0.83–1.02) | 0.87 (0.79–0.93) |
| sequential/sveltecomponent | 0.91 (0.85–0.98) | 0.75 (0.68–0.90) | 1.05 (0.84–1.22) | 1.01 (0.92–1.19) | 0.99 (0.91–1.17) | 0.93 (0.82–0.99) | 0.86 (0.64–0.92) |

The slower load is V8 optimizing later, not more work or memory, which stays at 1024 pages. In Node one large
function gets its optimized code in the second load without the reserve, and in the fourth or fifth with it.
With `--wasm-tiering-budget=1000000` both builds get it in the same load, and the second and third loads are
then faster with the reserve in all three traces tried. The time a page has spent loading, summed from its
first load to any later one, has a median ratio of 0.70 to 0.97 in every trace, so the reserve stays.

### Where a save spends its time

A Deflate save of `rustcode` took 33.4 million instructions natively. Deflate took 21.4 of them and the
kernel's own loops, which are all of a Plain save, 12.0. In cycles the search for matches alone was 51%, and
56% in `automerge-paper`. In Wasm the same save takes 1.8 times the instructions, spread in much the same way.

The tokens and the text now go through level 3, which takes the first match it finds, where level 5 also
tries the next byte. Level 1 saves almost nothing more and adds 2 to 7% to the bytes. The run that a later
origin names is found from a list of IDs and no longer from the run records, which takes 1 to 4% off a
Plain save. Plain saves are byte for byte what they were, and each kernel loads the other's saves.

Thousands of instructions a save, counted as above, and Deflate bytes beside Loro's state without history:

| Trace | Native before | Now | Ratio | Wasm before | Now | Ratio | Bytes before | Now | Loro | Now / Loro |
|---|---:|---:|---:|---:|---:|---:|---:|---:|---:|---:|
| sequential/automerge-paper | 40,168 | 32,868 | 0.82 | 78,546 | 59,908 | 0.76 | 50,585 | 52,540 | 64,958 | 0.81 |
| sequential/seph-blog1 | 44,882 | 38,239 | 0.85 | 79,626 | 67,092 | 0.84 | 56,063 | 57,041 | 52,721 | 1.08 |
| sequential/rustcode | 33,439 | 28,473 | 0.85 | 61,558 | 50,412 | 0.82 | 41,135 | 42,288 | 36,836 | 1.15 |
| sequential/json-crdt-patch | 14,892 | 11,927 | 0.80 | 28,066 | 23,216 | 0.83 | 17,086 | 17,716 | 22,608 | 0.78 |
| sequential/sveltecomponent | 13,363 | 11,546 | 0.86 | 24,304 | 18,759 | 0.77 | 16,447 | 16,687 | 10,785 | 1.55 |
| generated/scattered | 39,569 | 35,687 | 0.90 | 70,795 | 61,223 | 0.86 | 44,601 | 45,823 | | |

In Chrome, 26 pairs a trace in two windows on two shared i9-13900 servers (load 33 to 77), the time now over
the time before is 0.88 (0.85–0.94) over all 130 pairs. By trace only `seph-blog1` is conclusive. The first
12 pairs of each trace are from a build without the list of IDs. A load of the larger saves is at 0.99
(0.94–1.05), and takes up to 2% more instructions natively.

| Trace | Save now, ms | Before | Loro | Now / before | Now / Loro | Before / Loro |
|---|---:|---:|---:|---:|---:|---:|
| sequential/automerge-paper | 9.89 | 10.30 | 5.85 | 0.89 (0.84–1.04) | 1.58 (1.32–2.01) | 1.62 (1.47–1.82) |
| sequential/seph-blog1 | 9.19 | 10.82 | 4.98 | 0.87 (0.84–0.95) | 1.90 (1.71–2.03) | 2.13 (1.93–2.30) |
| sequential/rustcode | 8.87 | 9.54 | 4.71 | 0.88 (0.77–1.22) | 2.11 (1.66–2.58) | 2.13 (1.74–2.63) |
| sequential/json-crdt-patch | 4.86 | 6.06 | 2.69 | 0.79 (0.60–1.01) | 1.83 (1.43–2.44) | 2.78 (2.07–3.18) |
| sequential/sveltecomponent | 4.53 | 4.09 | 0.91 | 0.94 (0.71–1.29) | 4.77 (3.83–6.35) | 4.46 (3.74–5.38) |

These are the median of the first 9 saves after a replay, when V8 has not optimized all the code. In Node
both libraries need 5 to 10 saves to settle.

The kernel's own loops were then two fifths of a native save, about 930 instructions a run in `rustcode`. They
now take about 550. One pass forward and one back build all the number columns. An origin is looked for by
its ID among the last few entries of a trail, and by position only when it is not there. Runs are copied a
stretch at a time. Every save is byte for byte what it was: 67,680 saves of random edits by three replicas are
equal, and each kernel loads the other's files. Thousands of instructions a save, in Wasm the median of
three interleaved counts of 60 saves after 40 others:

| Trace | Plain, now / before | Deflate before | Now | Ratio | Wasm before | Now | Ratio |
|---|---:|---:|---:|---:|---:|---:|---:|
| sequential/automerge-paper | 0.63 | 32,651 | 28,271 | 0.87 | 61,533 | 53,337 | 0.87 |
| sequential/seph-blog1 | 0.61 | 37,940 | 31,319 | 0.83 | 67,758 | 55,328 | 0.82 |
| sequential/rustcode | 0.61 | 28,265 | 23,621 | 0.84 | 51,109 | 42,451 | 0.83 |
| sequential/json-crdt-patch | 0.64 | 11,833 | 10,299 | 0.87 | 23,149 | 20,302 | 0.88 |
| sequential/sveltecomponent | 0.60 | 11,475 | 9,322 | 0.81 | 20,734 | 16,632 | 0.80 |
| generated/scattered | 0.60 | 35,406 | 29,013 | 0.82 | 61,747 | 50,168 | 0.81 |

CPU time of the calling thread in Node 25.2.1, for the median of the first 9 saves of a loaded document. 30
interleaved pairs a trace on a shared i9-13900 (load 30 to 35):

| Trace | Save now, ms | Before | Now / before |
|---|---:|---:|---:|
| sequential/automerge-paper | 6.7 | 7.4 | 0.91 (0.89–0.93) |
| sequential/seph-blog1 | 7.0 | 8.2 | 0.86 (0.83–0.87) |
| sequential/rustcode | 5.4 | 6.3 | 0.87 (0.84–0.91) |
| sequential/json-crdt-patch | 3.0 | 3.3 | 0.89 (0.86–0.93) |
| sequential/sveltecomponent | 2.4 | 2.9 | 0.86 (0.78–0.91) |

Over all 150 pairs that is 0.88 (0.86–0.89). The first 9 loads are at 1.01 (1.00–1.02), though `load` does the
same work, and settled loads at 1.00. Elapsed time in Chrome did not resolve the gain: 0.96 (0.88–1.03) over
119 pairs on two servers under load 24 to 90, and no trace but `seph-blog1`, 0.88 (0.79–0.99), is conclusive.
There a save takes 1.5 to 1.9 times as long as Loro's, and 3.5 (2.3–5.0) times in `sveltecomponent`.

`sveltecomponent` is the worst trace because 5,363 of its 5,813 runs are deleted. A save keeps the ID and place
of each, about 10.4 of its 16.7 KB, so that an author who had not seen the deletions can still send edits.
Loro's state without history drops them and refuses such edits. After `compact`, which drops them here too:

| Trace | Save, thousands of instructions | After `compact` | Bytes | After `compact` | Loro |
|---|---:|---:|---:|---:|---:|
| sequential/automerge-paper | 28,239 | 19,539 | 52,540 | 43,770 | 64,958 |
| sequential/seph-blog1 | 31,276 | 16,800 | 57,041 | 36,704 | 52,721 |
| sequential/rustcode | 23,580 | 12,100 | 42,288 | 24,161 | 36,836 |
| sequential/json-crdt-patch | 10,299 | 7,426 | 17,716 | 14,675 | 22,608 |
| sequential/sveltecomponent | 9,276 | 3,551 | 16,687 | 7,106 | 10,785 |

Deflate is now most of what is left of a save. No smaller layout came for free. The number columns gain nothing
from matches: with zlib, Huffman codes alone make `lengths` 3 to 19% smaller than level 3 in all six texts, and
`counters` the same size to 5% larger. `lengths` therefore goes through `std.flate.huffman_only()`: over the six
texts 37,892 bytes became 35,301, for 70% fewer instructions on that column. The tables above are from before. Text at level 4 is 1.8% smaller in `rustcode`, for 29% more time on the text.

A native save was still held up by branches it could not guess: which of several short ways leads to the next
run, how many bytes a number takes, and which entry of a trail is the origin. Those choices are now made by
arithmetic, and a resumed run's right origin is looked for first among the runs that were resumed around it. The
runs of a leaf are read from a copy of that leaf's list. Every save is byte for byte what it was: 321,165 plain
saves and as many deflated, of random edits, epochs, dropped operations and text by many authors with splits, joins
and compactions, are equal. Plain saves on a P-core of a shared i9-13900, medians of 11 interleaved rounds:

| Trace | Cycles, now / before | Instructions | Branch misses, thousands, before | Now |
|---|---:|---:|---:|---:|
| sequential/automerge-paper | 0.82 | 1.00 | 23.7 | 11.6 |
| sequential/seph-blog1 | 0.79 | 1.01 | 40.3 | 18.3 |
| sequential/rustcode | 0.84 | 1.02 | 22.0 | 10.7 |
| sequential/json-crdt-patch | 0.83 | 1.00 | 6.1 | 2.2 |
| sequential/sveltecomponent | 0.83 | 1.01 | 8.4 | 2.9 |

In Wasm nothing is gained: over 300 interleaved pairs a trace in Node 25.2.1, settled saves are at 0.99 to 1.03
and the first 9 at 0.97 to 1.05. About 30% of a plain save there is its CRC-32, which the compiler computes a byte
at a time.

What was left was the rare cases. A long hop, a trail that must grow and a number over 14 bits each sat inside
the loop over the runs, and a call there makes the compiler keep every value of the loop in memory. Each of
the three passes over the runs is now a loop without calls that does only the common case and stops at the first
run that needs more; the pass handles that run and starts the loop again. A trail begins with 64 places, and the
absent origin is an entry of it, so neither an empty trail nor an absent origin needs a branch. Every save is byte
for byte what it was, in these traces and in every save the laws make. Plain saves on a P-core of a shared
i9-13900, medians of 7 interleaved pairs:

| Trace | Cycles, now / before | Instructions | Branch misses, thousands, before | Now |
|---|---:|---:|---:|---:|
| sequential/automerge-paper | 0.82 | 0.91 | 15.3 | 5.8 |
| sequential/seph-blog1 | 0.78 | 0.91 | 26.8 | 7.9 |
| sequential/rustcode | 0.82 | 0.92 | 16.2 | 6.5 |
| sequential/sveltecomponent | 0.84 | 0.91 | 4.0 | 0.8 |

Wasm gains nothing here either: 0.99 to 1.03 in Node 25.2.1, over 300 interleaved pairs of 4 saves a trace.

### Where a load spends its time

A native load of `rustcode` took 16.0 million instructions, about 1,280 a run. Reading the columns into run
records took half of them, the index of IDs a quarter, and Inflate and the leaves the rest. Four changes,
each measured on top of the one before, leave the saved form and every answer as they were:

- The two trails hold the IDs that a later origin may name, as those of a save do. An origin was put together
  again from the run records, and the second trail kept a list of positions that a stack does not need.
- Two halves of a word are packed by a shift. A product and a sum are checked for overflow, and a
  shift is not. In Wasm this is just under 1% of a load.
- The sort by ID looks up each bucket once, and the pages of the index are filled without computing the place
  of each record anew.
- The pass that reads a run writes its record into the leaf, and the pass backwards adds the right origin there.
  The records used to go to a list of their own first, 40 bytes a run, which was read again and copied. A leaf
  is part of no text until every column, origin and ID has been checked.

Thousands of instructions a load. Wasm is Node 25.2.1 with the optimizing compiler alone, the median of three
interleaved counts of 60 loads after 40 others, which are within 0.5% of each other. The files are from an
older version, at level 6:

| Trace | Native before | Now | Ratio | Wasm before | Now | Ratio |
|---|---:|---:|---:|---:|---:|---:|
| sequential/automerge-paper | 16,692 | 14,352 | 0.86 | 29,799 | 26,530 | 0.89 |
| sequential/seph-blog1 | 22,645 | 19,197 | 0.85 | 38,659 | 33,857 | 0.88 |
| sequential/rustcode | 16,037 | 13,665 | 0.85 | 28,384 | 25,113 | 0.88 |
| sequential/json-crdt-patch | 6,136 | 5,316 | 0.87 | 12,044 | 10,866 | 0.90 |
| sequential/sveltecomponent | 7,540 | 6,427 | 0.85 | 13,832 | 12,316 | 0.89 |
| generated/scattered | 21,706 | 18,408 | 0.85 | 37,462 | 32,758 | 0.87 |

CPU time of the calling thread in Node, now over before, 20 interleaved pairs a trace on a shared i9-13900.
"First" is the median of the first 9 loads, "settled" the mean of loads 41 to 60:

| Trace | First loads | Settled loads |
|---|---:|---:|
| sequential/automerge-paper | 0.92 (0.90–0.97) | 0.90 (0.83–0.94) |
| sequential/seph-blog1 | 0.89 (0.87–0.91) | 0.88 (0.87–0.91) |
| sequential/rustcode | 0.92 (0.90–0.93) | 0.89 (0.85–0.92) |
| sequential/json-crdt-patch | 0.94 (0.88–1.00) | 0.92 (0.88–0.96) |
| sequential/sveltecomponent | 0.91 (0.86–0.94) | 0.90 (0.83–0.98) |
| All 100 pairs | 0.92 (0.90–0.92) | 0.90 (0.88–0.91) |

Saves in the same runs are at 1.00 (0.99–1.02). Both kernels gave the same verdict, and the same text, on
548,792 damaged saves under a right checksum. The browser module is 1.4% smaller. `compact`, `split` and `join`
take within 1% of the instructions that they took before the last of the four.

Placing each record of the index by the count of lower IDs, from a set of bits, needs no sort but took 5 to 8%
more native instructions a load than the sort did: it passes over the records three times, and a native build
counts bits in about a dozen instructions.

## Browser size against Loro

`bench/editor` (`local/crdt_editor`) puts the kernel behind a Hirsel compute machine: insert, erase,
receive, read, and a Deflate save. `bench/editor.mjs` runs it beside the web build of the npm package
`loro-crdt` 1.19.1, whose integrity value is
`sha512-i0CO94+fJEbmdsl2FrJQXmH/5MzvsTmzH8nrHK6BU0IZSZlbnFaWQ7nzZPKAGxUW3avTzxCVN8w1MJ6lrtIkmQ==`.

```
hirsel sdk ts bench/editor --target wasm32-unknown-unknown -o SDK_DIR
node bench/editor.mjs SDK_DIR[,SDK_DIR...] LORO_DIR TRACES_DIR CHROME_DIR 8 40 [TRACE...]
```

| Bytes | Wasm | gzip | brotli | JavaScript | gzip | brotli |
|---|---:|---:|---:|---:|---:|---:|
| Hirsel | 459,816 | 145,032 | 104,034 | 32,710 | 10,398 | 9,346 |
| Loro | 4,201,224 | 1,413,644 | 980,455 | 348,097 | 47,665 | 37,378 |

Loro's build holds its whole library, with lists, maps, trees and history; the kernel's holds one text.

The script also times start-up, edits, save and load. Milliseconds, or microseconds a key, on
2026-12-22 in Chrome for Testing 158.0.8127.88 on two i9-13900 servers that other work shared (load 48 to
160). Every run is a new browser and ends with the trace's text. Each server ran 8 rounds of the page that
edits and 40 of the page that only opens a save. A round runs every build once, every second round in reverse
order, so the builds compared, the two older kernels among them, share the same minutes. Each trace kept to
two physical cores. Times are medians, and a ratio is the median of the 16 or 80 paired ratios with its 95%
interval by the sign test. An interval that spans 1 is inconclusive.

"Start" runs from fetching the code to the first edit read back. "Edits" replays the trace, "Key" is one
insert at a random place in the finished text, and "Save" is Deflate here and state without history in
Loro. "Load, edit" ends after the first edit, which is where the two are comparable (see "Time to save
and load"). These loads are the median of 9 in a page that has replayed the trace.

The first table is a later run on the same day, after "Cost of a key in the browser" below: 12 rounds of each
trace on one of the two servers (load 24 to 50). The other two tables are from before it. In the later run
saves and loads in a page that has replayed the trace are at 0.84 to 1.10 of the older kernel's, and every
interval spans 1.

| Trace | Start | Loro | Ratio | Edits | Loro | Ratio | Key, µs | Loro | Ratio |
|---|---:|---:|---:|---:|---:|---:|---:|---:|---:|
| sequential/automerge-paper | 42.3 | 75.9 | 0.54 (0.39–0.77) | 1019 | 1058 | 0.94 (0.90–1.00) | 7.26 | 5.77 | 1.18 (1.09–1.32) |
| sequential/seph-blog1 | 44.1 | 99.4 | 0.51 (0.36–0.62) | 772 | 730 | 1.08 (1.01–1.16) | 8.52 | 5.88 | 1.53 (0.79–1.68) |
| sequential/rustcode | 33.5 | 69.4 | 0.45 (0.38–0.64) | 274 | 290 | 0.97 (0.82–1.04) | 8.43 | 5.45 | 1.59 (1.34–1.72) |
| sequential/json-crdt-patch | 33.1 | 61.8 | 0.55 (0.43–0.71) | 136 | 148 | 0.97 (0.66–1.15) | 8.16 | 5.66 | 1.44 (0.93–2.20) |
| sequential/sveltecomponent | 35.0 | 71.7 | 0.53 (0.37–0.69) | 146 | 190 | 0.82 (0.71–1.17) | 9.21 | 6.63 | 1.46 (1.00–2.16) |

| Trace | Save | Loro | Ratio | Load, read | Loro | Ratio | Load, edit | Loro | Ratio |
|---|---:|---:|---:|---:|---:|---:|---:|---:|---:|
| sequential/automerge-paper | 11.4 | 4.76 | 2.28 (2.00–2.62) | 5.32 | 0.88 | 6.93 (4.71–8.67) | 5.62 | 3.10 | 1.21 (1.14–1.46) |
| sequential/seph-blog1 | 12.1 | 5.05 | 2.25 (2.02–2.85) | 7.04 | 0.71 | 10.85 (7.36–12.71) | 6.43 | 3.28 | 1.62 (1.37–1.80) |
| sequential/rustcode | 9.53 | 5.16 | 2.32 (1.89–2.98) | 4.87 | 0.79 | 6.75 (4.70–8.81) | 5.13 | 1.89 | 2.97 (2.24–3.99) |
| sequential/json-crdt-patch | 7.70 | 5.98 | 1.51 (1.24–1.93) | 2.30 | 0.65 | 3.44 (3.16–4.09) | 2.24 | 1.91 | 1.11 (1.04–1.39) |
| sequential/sveltecomponent | 6.83 | 1.11 | 6.01 (4.58–6.72) | 2.37 | 0.53 | 4.61 (4.14–6.13) | 2.27 | 0.87 | 2.65 (2.53–2.78) |

A page that opens a saved text pays for the first load, with its code still cold. "Open" runs from fetching
the code to the text read, and "First load" is the load alone.

| Trace | Open | Loro | Ratio | First load | Loro | Ratio | First load, edit | Loro | Ratio |
|---|---:|---:|---:|---:|---:|---:|---:|---:|---:|
| sequential/automerge-paper | 62.9 | 82.0 | 0.77 (0.72–0.84) | 28.2 | 17.0 | 1.70 (1.59–1.81) | 34.2 | 31.0 | 1.09 (1.04–1.21) |
| sequential/seph-blog1 | 74.7 | 83.7 | 0.84 (0.80–0.90) | 37.4 | 16.4 | 2.34 (2.15–2.73) | 42.6 | 33.2 | 1.40 (1.22–1.53) |
| sequential/rustcode | 85.0 | 108 | 0.80 (0.74–0.87) | 37.8 | 17.2 | 1.97 (1.67–2.15) | 45.6 | 32.2 | 1.30 (1.19–1.40) |
| sequential/json-crdt-patch | 73.4 | 102 | 0.71 (0.68–0.77) | 29.2 | 17.3 | 1.54 (1.44–1.68) | 37.0 | 32.5 | 1.07 (1.01–1.16) |
| sequential/sveltecomponent | 77.3 | 102 | 0.72 (0.67–0.79) | 28.8 | 16.0 | 1.54 (1.29–1.77) | 37.1 | 23.7 | 1.33 (1.17–1.59) |

Hirsel starts in about half the time and opens a saved text sooner, because its code is a tenth of the size.
Once both are running, a replayed trace takes about as long as in Loro. One key takes 1.2 to 1.6 times as long, and
Loro saves and loads faster.

### Cost of a key in the browser

One insert at a random place in the finished `automerge-paper`, in thousands of user instructions, Node 25.2.1
on an i9-13900: 8000 keys after 4000 to warm up, and the first 2000 keys after nine rounds of loads and saves.
"Typed" is `machine.step`, "encoded" is `machine.rawInto.step`, and "exports" calls the module with no
generated JavaScript. Loro takes about 31.

| Kernel | Typed | Encoded | Exports | Typed, after loads | Encoded, after loads | Exports, after loads |
|---|---:|---:|---:|---:|---:|---:|
| Before | 55, twice 73–75 | 45 | 40.2 | 100–127 | 72–74 | 49 |
| Now | 45.7 | 35.8 | 30.9 | 101–123 | 59–68 | 40 |

Of the 40.2 before, 5.8 were the compiler's count of steps, a call made 404 times a key. The kernel changed in
three ways. The Fenwick tree now covers blocks of 16 leaves over a plain list of weights, so a divided leaf no
longer rebuilds a tree entry per leaf. Records go into a leaf without a temporary list. Two fields that lie
side by side are read as one word. Natively a key falls from 12.4 to 8.8 thousand instructions in
`automerge-paper` and from 11.6 to 8.3 in `rustcode`.

The page of `bench/editor.mjs` now makes its edits with encoded calls. It gets the operations as bytes, which is
what it sends to other sites, and most of what the typed call loses after a load is gone. The time now over the
time before, 12 pairs in Chrome:

| Trace | Edits, kernel | Edits, kernel and calls | Key, kernel | Key, kernel and calls |
|---|---:|---:|---:|---:|
| sequential/automerge-paper | 0.88 (0.82–0.99) | 0.61 (0.55–0.67) | 0.74 (0.67–0.89) | 0.53 (0.42–0.70) |
| sequential/seph-blog1 | 0.94 (0.85–1.01) | 0.62 (0.55–0.68) | 0.79 (0.64–1.00) | 0.63 (0.41–0.68) |
| sequential/rustcode | 0.98 (0.89–1.31) | 0.66 (0.57–0.74) | 1.00 (0.76–1.49) | 0.59 (0.43–0.92) |
| sequential/json-crdt-patch | 0.84 (0.78–0.99) | 0.64 (0.56–0.82) | 0.75 (0.68–1.13) | 0.65 (0.52–0.89) |
| sequential/sveltecomponent | 0.95 (0.77–1.11) | 0.71 (0.56–0.96) | 0.93 (0.71–1.24) | 0.79 (0.67–0.99) |

"Kernel" compares two builds that both use encoded calls. "Kernel and calls" compares with the older build and
typed calls, which is what the tables measured before.

## Leaves of `String`

Leaves used to hold `Bytes`, and every read checked their UTF-8 again. They now hold `String`, so a read only
copies. Scalars and UTF-16 units are counted a word at a time. User cycles on 2026-12-29 for the 259,000-edit
trace of `hirsellang`'s `crdt-fugue-text-replay` (a mixed-width document of 97,913 bytes) and its 64,000 remote
edits: medians of 11 paired ratios in rotated order, each run pinned to a performance core of an i9-13900 that
other work shared.

| Work | Now / before | Now / y-crdt 0.28.2 |
|---|---:|---:|
| 259,000 local edits | 1.02 | 0.015 |
| 64,000 remote edits | 1.03 | 0.52 |
| 256 reads of the whole text | 0.033 | 0.13 |
| 128 saves (`Plain`) | 0.98 | 1.34 |
| 32 loads | 0.72 | 0.30 |

An edit inside a leaf's text now moves the text after it twice, through `held`, which is the cost in the first
two rows.

## Speed against Loro

Replay time in milliseconds on 2026-12-22, and the time over Loro's. "Before" is the kernel that kept
its runs, text, index and sums in whole columns; "now" keeps them in leaves. Release builds, run in
alternating pairs on one CPU per trace (0, 2, 8 and 10, four physical cores) of an i9-13900 that other
work shared (load 80 to 113). Times are medians of 4 or 5 rounds, "before" of 3. The ratio is the median of
the paired ratios with their range; it is steadier than the times.

"Local" applies the trace's edits to one replica. "Remote" applies the resulting messages to another.

| Trace | Edits | Local before | Local now | Local Loro | Now / Loro | Remote before | Remote now | Remote Loro | Now / Loro |
|---|---:|---:|---:|---:|---:|---:|---:|---:|---:|
| sequential/automerge-paper | 259,778 | 5,926 | 545 | 1,364 | 0.43 [0.23–0.56] | 5,842 | 1,373 | 14,223 | 0.11 [0.07–0.16] |
| sequential/seph-blog1 | 140,876 | 1,815 | 177 | 326 | 0.50 [0.36–0.77] | 1,637 | 285 | 3,131 | 0.13 [0.09–0.15] |
| sequential/rustcode | 42,397 | 1,894 | 177 | 281 | 0.55 [0.50–0.63] | 1,697 | 386 | 1,096 | 0.26 [0.25–0.36] |
| sequential/friendsforever_flat | 26,078 | 203 | 27 | 49 | 0.55 [0.25–0.71] | 246 | 75 | 654 | 0.14 [0.07–0.25] |
| sequential/clownschool_flat | 23,182 | 287 | 56 | 117 | 0.49 [0.29–0.54] | 291 | 136 | 952 | 0.15 [0.09–0.15] |
| sequential/json-crdt-blog-post | 21,676 | 289 | 53 | 108 | 0.47 [0.43–0.65] | 279 | 121 | 729 | 0.16 [0.09–0.18] |
| sequential/sveltecomponent | 21,013 | 705 | 80 | 124 | 0.68 [0.52–1.13] | 675 | 180 | 669 | 0.27 [0.20–0.50] |
| sequential/json-crdt-patch | 19,237 | 449 | 53 | 106 | 0.42 [0.34–0.54] | 399 | 108 | 452 | 0.22 [0.15–0.24] |
| concurrent/friendsforever | 26,078 | 342 | 71 | - | - | 123 | 51 | 5,570 | 0.01 [0.01–0.02] |
| concurrent/clownschool | 23,182 | 356 | 88 | - | - | 131 | 39 | 1,940 | 0.02 [0.01–0.02] |
| scattered, 100,000 places | 100,100 | 93,552 | 459 | 539 | 0.99 [0.57–1.27] | 99,107 | 654 | 1,690 | 0.41 [0.24–0.52] |
| visits, 10,000 places | 120,790 | 16,950 | 309 | 312 | 0.86 [0.63–1.01] | 18,478 | 627 | 2,913 | 0.23 [0.15–0.26] |

The last two traces edit all over a text that starts with 100,000 scalars (README, "loro-oracle",
which uses shorter ones of the same shape). "Before" is one run there. The peak memory of the whole
replay is 183 MB against 181 for `automerge-paper`, 43 against 39 for `rustcode` and 18 against 17
for `json-crdt-patch`.

The two do different work. The kernel sends one message per edit and returns the edits to display;
Loro sends one update per transaction, and its remote time includes importing each one separately.
Loro also keeps the full history, which the kernel does not. The kernel's messages total about half
the bytes of Loro's updates (11.1 MB against 24.4 MB for `automerge-paper`).
