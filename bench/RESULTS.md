# §6.2 spike: results

One run of each arm, with no re-runs. The kernel measured is main at S3 (`9f453cd`).

## Machine and toolchain

- **Host:** `turbo2-sam`, AMD Ryzen 9 5950X (16 cores, 32 threads), 125 GiB, Linux 7.0.
- **Load:** the host was shared with other build lanes the whole time. The load average was
  50–70 on 32 threads, so p99 and max include scheduling noise. Medians are less affected.
- **Toolchain:** Hirsel main at `59b7cd64`, built as `//:hirsel-toolchain-base` with
  `--target-platforms //tools/buck2:release` (it reports `0.0.0-dev`). Both arms are release
  builds. v0.4.2-pre has no `rawInto` and refuses `crdt.Op` at the SDK boundary, so main was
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
descriptor in `compute.wasm` has `wireBytes: 1048576`, from the constant in Hirsel's
`crates/hirsel-cli/src/request/compute.rs:227`. The binding refuses a tuple larger than that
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

Hirsel `cbd2113e9d06eea98bcbdc820895dbcaf799c010` on turbo2-sam (AMD Ryzen 9 5950X).
Kiln RE built the release toolchain. The native arm used LLVM release code. The browser arm
used Chrome for Testing 158.0.8127.88 on shielded CPUs 16–19. The first browser attempt was
interrupted. The table uses the one completed browser run.

```sh
./.buck2/bin/buck2 build --target-platforms //tools/buck2:release //:hirsel-toolchain-base
hirsel run bench --release --locked --set build.root_limit=1073741824 \
  --dir OUT --grant Clock --grant Stdout -- d-cap
hirsel sdk ts bench --locked --target wasm32-unknown-unknown \
  --entry local/crdt_bench@1/calls/keystroke --entry local/crdt_bench@1/calls/remote --output SDK
node bench/browser.mjs SDK OUT ~/.local/share/hirsel-browser/current PROFILE --d-cap
```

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

## Encoded size against Loro

Loro 1.19.1 from crates.io, locked in `oracle/Cargo.lock`, unmodified. Both columns come from the
`loro-oracle` CI job (run 51092922594), which also checks that the two texts are equal. "State" is
`ExportMode::state_only`, which holds no history, like a `Text`. "Snapshot" adds the history.

| Trace | Kernel `Text` | Loro state | Loro snapshot |
|---|---:|---:|---:|
| sequential/automerge-paper | 800,884 | 68,500 | 308,782 |
| sequential/clownschool_flat | 274,872 | 23,250 | 73,981 |
| sequential/friendsforever_flat | 235,306 | 23,017 | 70,896 |
| sequential/json-crdt-blog-post | 176,944 | 22,037 | 73,994 |
| sequential/json-crdt-patch | 290,832 | 25,791 | 106,793 |
| sequential/rustcode | 767,882 | 36,909 | 390,936 |
| sequential/seph-blog1 | 1,080,653 | 58,462 | 417,500 |
| sequential/sveltecomponent | 345,103 | 11,110 | 128,847 |
| concurrent/clownschool | 101,032 | 20,324 | 72,048 |
| concurrent/friendsforever | 142,874 | 22,559 | 72,271 |

A `Text` is 5 to 31 times the size of Loro's state and 1.4 to 3.7 times its snapshot. It is
canonical and uncompressed, and keeps every dead run until `compact`; no trace is compacted here.

## Speed against Loro

Replay time in milliseconds, best of five rounds on 2026-12-22. "Before" and "after" are the kernel
without and with in-place index updates. All three programs were built beforehand in release mode
and ran in turn on one pinned CPU of an i9-13900. Other work shared the machine (load 17 to 20),
and the slowest round took up to four times the fastest, so read these as approximate ratios.

"Local" applies the trace's edits to one replica. "Remote" applies the resulting messages to another.

| Trace | Edits | Local before | Local after | Local Loro | Remote before | Remote after | Remote Loro |
|---|---:|---:|---:|---:|---:|---:|---:|
| sequential/automerge-paper | 259,778 | 3,106 | 2,304 | 592 | 4,611 | 2,208 | 3,510 |
| sequential/seph-blog1 | 140,876 | 2,336 | 592 | 113 | 2,121 | 782 | 1,796 |
| sequential/rustcode | 42,397 | 665 | 430 | 80 | 819 | 540 | 323 |
| sequential/friendsforever_flat | 26,078 | 198 | 137 | 41 | 186 | 136 | 477 |
| sequential/clownschool_flat | 23,182 | 126 | 138 | 47 | 134 | 108 | 432 |
| sequential/json-crdt-blog-post | 21,676 | 66 | 60 | 35 | 66 | 57 | 218 |
| sequential/sveltecomponent | 21,013 | 123 | 72 | 37 | 123 | 70 | 186 |
| sequential/json-crdt-patch | 19,237 | 89 | 71 | 22 | 84 | 58 | 96 |
| concurrent/friendsforever | 26,078 | 205 | 165 | - | 122 | 85 | 2,424 |
| concurrent/clownschool | 23,182 | 173 | 133 | - | 66 | 54 | 2,125 |

Local edits take 1.7 to 5.4 times as long as in Loro. Remote edits are faster than in Loro on
every trace except `rustcode`, where they take 1.7 times as long.

The two do different work. The kernel sends one message per edit and returns the edits to display;
Loro sends one update per transaction, and its remote time includes importing each one separately.
Loro also keeps the full history, which the kernel does not. The kernel's messages total about half
the bytes of Loro's updates (11.1 MB against 24.4 MB for `automerge-paper`).
