# hirsel.ai/crdt

A text CRDT kernel for Hirsel. It implements Fugue and stores a document as flat little-endian
columns. Every Unicode scalar has a stable ID. A deleted scalar stays as a tombstone with no
content, so the value you edit is also the snapshot and the stored row: loading one is a copy,
with no replay and no parse.

This is slice S1: the sequence. It has inserts, deletes, reads, ID lookups and UTF-16
conversion. Marks, anchors and epoch operations come in later slices. Their types and refusals
are already declared where S1 has to carry them: `EditError.Stamp`, `ApplyError.Ahead` and the
`marks` column.

```
packages/crdt/            the package hirsel.ai/crdt@1, module `crdt`
packages/crdt/tests/      local/crdt_laws: the model, the trace generator, `converge`, the
                          `replay` export (parity/) and the parity vector printer (main)
tools/parity.mjs          runs the parity law against the wasm32 build
```

## Order: Fugue, and its direction

The kernel implements **Fugue**, not FugueMax. Fugue is Algorithm 1 in Weidner and Kleppmann,
"The Art of the Fugue" (arXiv 2305.00583).

The elements form a tree under a root, which stands for the start of the text. Take an element
with left origin `L` and right origin `R`:

- When `R` exists and is a descendant of `L`, the element is a **left child of `R`**. Every
  element descends from the root, and the root is `L` when there is no left origin.
- Otherwise the element is a **right child of `L`**.

The text is the depth-first traversal of this tree: a node's left children, then the node, then
its right children. The children on each side are in ascending `(site, counter)`.

**Direction.** Several concurrent elements can share one left origin. Among them, the element
whose right parent lies **further right comes first**; an element with no right parent counts as
the end of the text. Elements with the same right parent are in **ascending `site`**. An
element's right parent is its right origin, but only when the right origin is unsettled and has
the same left origin; otherwise the element has none.

The kernel never builds the tree. It places a remote insert with a scan over the elements between
the insert's origins, using right parents (DESIGN §2.1). The `converge` law checks the kernel
against a separate model that builds the tree from Algorithm 1 (`packages/crdt/tests/model.hirsel`).
That model shares no code with the kernel.

The law also runs the paper's worked executions as fixed cases. Each expected text was derived
by hand:

| Case | Text |
|---|---|
| Figure 4: `g` is a right child of `a`, and `h` is a left child of `g` | `ahgbc` |
| Figures 2 and 5: two shopping lists stay apart, site 1's lines first | `Shopping\nFruit:\n· apples\n· bananas\nBakery:\n· bread\n· cake\n` |
| Figure 6: `X` typed by site 1 between `A` and `C` | `AXBC` |
| Figure 7: then `Y` typed by site 2 between `A` and `B` | `AXYBC` |
| Figure 7 with `X` typed by site 3 | `AYXBC` (FugueMax gives `AXYBC`) |

## API

Module `crdt` of the package `hirsel.ai/crdt@1`. The functions follow std's rules for output
buffers:

- A result that is a run of values is appended to the caller's `mut out`.
- A returned `Error` leaves `out` at the length it had on entry, and leaves the subject unchanged.
- Each operation has one form; there are no `_into` twins.

Indexes and counts are in Unicode scalars, unless the name says `16` (UTF-16 code units).

### Types

```hirsel
pub type Id: codec + send { site: u32, counter: u32 }
pub type IdSpan: codec + send { id: Id, count: u32 }
pub type Insert: codec + send { epoch: u64, id: Id, left: Option[Id], right: Option[Id], text: String }
pub type Delete: codec + send { epoch: u64, spans: List[IdSpan] }
pub type Op: codec + send = Insert(Insert) | Delete(Delete)
pub opaque type Text: codec + send
pub type Author { site: u32, counter: u32 }
pub type Edit: codec + send =
    Inserted(at: u64, at16: u64, text: String)
  | Deleted(at: u64, at16: u64, count: u64, count16: u64)
pub type Presence = Live(u64) | Dead(u64) | Absent
pub type EditError = Range | Counter | Stamp | Surrogate
pub type ApplyError = Stale(u64) | Missing(Id) | Ahead(u32) | Malformed
```

- **IDs.** An insert of `n` scalars uses the IDs `id.counter … id.counter + n - 1`. The scalars
  after the first have the previous scalar as left origin and the insert's `right` as right
  origin.
- **Reserved site.** Site `0xFFFF_FFFF` is reserved, so no ID may use it.
- **`Op`.** The encoding of `Op` from its derived codec is the wire form.
- **Not produced in S1.** `Stamp` and `Ahead` are declared now, but nothing produces them before
  marks land.

### State

```hirsel
pub fn new(at_epoch: u64) -> Text
pub fn epoch(t: Text) -> u64
pub fn len(t: Text) -> u64
pub fn len16(t: Text) -> u64
pub fn verify(t: Text) -> bool
```

- **`new`** returns an empty text in epoch `at_epoch`. DESIGN names this parameter `epoch`, but
  a parameter cannot share a name with the function `epoch`.
- **`len`** and **`len16`** count the live scalars and their UTF-16 code units. Both cost
  O(runs / 64 + 64).
- **`verify`** checks every invariant of the layout, in time linear in the value. It returns
  `true` only when all of the conditions below hold.
  - Every column length is a whole number of records.
  - `index` and `sums` are exactly what `runs` implies.
  - `text` is valid UTF-8, its length is the sum of `bytes`, and each live run's UTF-8 matches
    its `ids` and `units16`.
  - Every dead run has zero `bytes` and `units16`.
  - No two adjacent runs can be merged.
  - Every unsettled run's left origin is present and before it, live or dead. Its right origin is
    present and after it.
  - `marks` is empty and `clock` is 0.

  The derived codec only checks that each column decodes. Call `verify` on a `Text` that came
  from somewhere you do not trust.

### Local edits

```hirsel
pub fn insert(mut t: Text, mut a: Author, mut out: List[Op], at: u64, text: String) -> Result[(), EditError]
pub fn delete(mut t: Text, mut out: List[Op], at: u64, count: u64) -> Result[(), EditError]
```

Each local edit applies itself to `t` and appends the op to send to `out`.

- **`insert`** inserts `text` before visible index `at`.
  - The left origin is the live scalar at `at - 1`, or none when `at` is 0. The right origin is
    the element directly after it in the full sequence, tombstones included, or none at the end.
    (From S3 a mark anchor on a tombstone can move the left origin onto that tombstone; S1 has
    no marks.)
  - The first scalar uses `a.counter`, and `a.counter` advances by the scalar count.
  - An empty `text` is `Ok` and appends nothing.
  - `Range` when `at > len(t)`.
  - `Counter` when `a.site` is reserved, when the counters would pass `0xFFFF_FFFF`, or when one
    of the IDs is already present.
- **`delete`** deletes `count` live scalars starting at visible index `at`.
  - It appends one `Delete` with their IDs in document order. Consecutive IDs of one site are
    joined into one span.
  - A `count` of 0 is `Ok` and appends nothing.
  - `Range` when `at + count > len(t)`.

### Remote operations

```hirsel
pub fn apply(mut t: Text, mut out: List[Edit], op: Op) -> Result[(), ApplyError]
```

`apply` validates `op` completely before it changes anything. A refusal leaves both `t` and
`out` unchanged. It checks in this order:

1. **Epoch.** An op from any other epoch is `Stale(e)`, where `e` is the text's epoch.
2. **Ops no author could produce** are `Malformed`: an empty insert or delete, a zero-count span,
   the reserved site in an ID or an origin, or a counter range past `u32`.
3. **An insert of `n` scalars whose IDs are already present:**
   - All `n` present with the same origins is a redelivery: `Ok`, and nothing is appended.
   - None present: the insert applies.
   - Anything else is `Malformed`: only some IDs present, or an ID present with other origins.
4. **Dependencies.** `Missing(id)` names the first absent dependency: the left origin, then the
   right origin, then the deleted IDs in span order. An insert whose right origin is not after
   its left origin is `Malformed`.

On success, `out` receives the visible changes in order. Each change is positioned in the state
it applies to:

- An insert appends one `Inserted`.
- A delete appends one `Deleted` per maximal visible range it removes. Spans that are already
  dead change nothing and append nothing.

Delivery may happen in any order that satisfies causal validity: an op's origins and the IDs it
deletes are present. One site's inserts need no order of their own.

### Reading

```hirsel
pub fn read(t: Text, mut out: String, from: u64, to: u64) -> bool
pub fn ids(t: Text, mut out: List[IdSpan], from: u64, to: u64) -> bool
pub fn to16(t: Text, at: u64) -> Option[u64]
pub fn from16(t: Text, at16: u64) -> Result[u64, EditError]
pub fn locate(t: Text, x: Id) -> Presence
```

- **`read`** appends the live text in `[from, to)`. It returns `false`, appending nothing, when
  `from > to` or `to > len(t)`.
- **`ids`** appends the IDs of the live scalars in `[from, to)`, with consecutive IDs of one site
  joined into one span. It returns `false`, appending nothing, on the same range errors as
  `read`.
- **`to16`** converts a scalar index into a UTF-16 offset. It returns none past `len(t)`.
- **`from16`** converts a UTF-16 offset into a scalar index. It returns `Range` past `len16(t)`,
  and `Surrogate` for an offset that falls inside a surrogate pair.
- **`locate`** returns one of three answers:
  - `Live(i)`, with the visible index of a live scalar;
  - `Dead(i)`, with the number of live scalars before a tombstone (the index it would occupy);
  - `Absent`.

## Layout

`Text` is a record with two scalar fields and five `Bytes` columns, encoded by its derived codec.
Every column is an array of fixed-width little-endian records.

| Field | Contents |
|---|---|
| `epoch: u64` | The text's epoch. |
| `clock: u32` | The largest mark stamp accepted. Always 0 in S1. |
| `runs` | 40-byte records in document order. Ten `u32` fields: `site`, `counter`, `ids`, `units16`, `bytes`, `flags`, `left.site`, `left.counter`, `right.site`, `right.counter`. `flags` bit 0 means dead and bit 1 means settled. An absent origin has site `0xFFFF_FFFF` and counter 0. |
| `text` | The UTF-8 of the live scalars, in document order. |
| `index` | 16-byte records sorted by `(site, counter)`: `site`, `counter`, `ids`, run ordinal. |
| `sums` | 12-byte records, one per 64 runs: the scalars, UTF-16 units and bytes before that run. |
| `marks` | Mark pieces sorted by `(key, stamp, site, counter, start)`. One mark ID may have several pieces. S1 always writes this column empty. |

Runs merge whenever they can, and `index` and `sums` are functions of `runs`. Two runs can merge
when all of these hold:

- they have the same site, consecutive counters and the same flags;
- either both are settled, or the second run's left origin is the first run's last ID and their
  right origins are equal.

So the encoding is **canonical**: two `Text` values with the same elements have the same bytes.
`converge` relies on this when it compares replicas byte for byte.

### Q7: can an opaque `Text` derive `codec`, and what does decoding cost?

**Yes, on both counts.**

- An `opaque type` may derive `codec`. The derived codec encodes the fields in declaration
  order, and other packages can encode and decode the value without seeing inside it.
- A `Bytes` column decodes as one bulk copy: about 80 fixed steps, plus about 1 step per 4 KiB
  of column.

So the columns stay as separate `Bytes` fields. Loading a `Text` costs a few hundred steps plus
a copy of its bytes, with no per-record work.

## Laws

Both laws live in `packages/crdt/tests`, the package `local/crdt_laws`.

### `converge`

**Setup.** Seeds 0–255 each generate a trace: 2 to 4 sites type text (including non-BMP
scalars), erase it, and exchange ops at random, so concurrent inserts into the same gap occur.
Interleaved with these, the generator sends deliveries that must change nothing:

- redeliveries: `Ok`, and both state and `out` unchanged;
- ops restamped into another epoch: `Stale`;
- ops ahead of their dependencies: `Missing`;
- inserts claiming one ID more than they were authored with: `Malformed`.

Then every replica receives the whole op set, and so do fresh replicas, in random causal orders
and in each site-priority order.

**Checks.** Every step's outcome and every authored op must equal the model's. Each final
replica must:

- pass `verify`;
- be byte-equal to every other replica;
- have the model's full ID sequence with dead flags, its text and its live ID spans;
- answer `locate` correctly for every element, and `to16` and `from16` correctly at every index
  and offset, including offsets inside surrogate pairs.

The five fixed cases above run through the same checks.

`converge` is red against a kernel whose concurrent-insert tie-break is flipped (`site > y.site`
in `place`). All six laws fail, on the first differing outcome.

### `parity`

`replay(input: Bytes) -> Bytes`, in `tests/parity/replay.hirsel`, takes an encoded trace. It
returns the encoded outcomes, the op log and every replica's `Text`.

In CI, the native program prints the trace and native result for `converge` seeds 0–63. The
`replay` export, built for `wasm32-unknown-unknown`, replays each trace, and
`tools/parity.mjs` requires byte-equal results.

### Running them

```sh
hirsel test packages/crdt/tests --locked --rerun
hirsel run packages/crdt/tests --locked --grant Stdout > vectors.jsonl
hirsel sdk ts packages/crdt/tests --locked --target wasm32-unknown-unknown \
  --entry local/crdt_laws@1/replay/replay --output sdk
node tools/parity.mjs sdk vectors.jsonl
```

## License

MIT. See [LICENSE](LICENSE) and [NOTICES.md](NOTICES.md).
