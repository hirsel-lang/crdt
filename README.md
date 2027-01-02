# hirsel.ai/crdt

A text CRDT kernel for Hirsel. It implements Fugue and stores a document as small leaves of
little-endian records. Every Unicode scalar has a stable ID. A deleted scalar stays as a tombstone
with no content, so the value you edit is the whole snapshot: saving writes its runs and loading
reads them back, with no history to replay.

It has the sequence (inserts, deletes, reads, ID lookups and UTF-16 conversion) and marks:
ranges of text that carry a key and a value, anchored to scalar IDs so they follow the text
through concurrent edits, with anchors a host can also use for cursors. It also has the epoch
operations `compact`, `split` and `join`, which a single writer runs, and `rebase`, with which a
client carries its uncommitted operations across them.

```
packages/crdt/            the package hirsel.ai/crdt@1, module `crdt`
packages/crdt/tests/      local/crdt_laws: the model, the trace generators, `converge`,
                          `epochs`, `hostile`, the `replay` export (parity/) and the parity vector
                          printer (main)
oracle/                   the loro-oracle law: a Rust tool on upstream Loro, built only in CI
oracle/kernel/            local/crdt_oracle: runs the oracle's kernel jobs
tools/parity.mjs          runs the parity law against the wasm32 build
tools/fetch_traces/       fetches the pinned editing traces and checks their digests
crdt-benchmarks/          runs the six-trace comparison with Loro, Automerge and Yrs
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
| Figure 7: `X` typed by site 1 between `A` and `C`, then `Y` by site 2 between `A` and `B` | `AXYBC` |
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
pub type Anchor: codec + send = Start | End | Before(Id) | After(Id)
pub type Expand = None | Before | After | Both
pub type Mark: codec + send {
    epoch: u64, id: Id, stamp: u32, key: String, value: Option[Bytes], start: Anchor, end: Anchor
}
pub type Op: codec + send = Insert(Insert) | Delete(Delete) | Mark(Mark)
pub opaque type Text: send
pub type Author { site: u32, counter: u32 }
pub type Edit: codec + send =
    Inserted(at: u64, at16: u64, text: String)
  | Deleted(at: u64, at16: u64, count: u64, count16: u64)
  | Marked(from: u64, to: u64, from16: u64, to16: u64, key: String)
pub type Span: codec + send { from: u64, to: u64, key: String, value: Bytes }
pub type Presence = Live(u64) | Dead(u64) | Absent
pub type EditError = Range | Counter | Stamp | Surrogate
pub type ApplyError = Stale(u64) | Missing(Id) | Ahead(u32) | Malformed
pub type StructureError = Missing(Id) | Overlap(Id) | Epoch
pub type Pack = Plain | Deflate
pub type LoadError: key = Unsupported | Damaged | TooLarge
```

- **IDs.** An insert of `n` scalars uses the IDs `id.counter … id.counter + n - 1`. The scalars
  after the first have the previous scalar as left origin and the insert's `right` as right
  origin.
- **Reserved site.** Site `0xFFFF_FFFF` is reserved, so no ID may use it.
- **`Op`.** The encoding of `Op` from its derived codec is the wire form.
- **`Anchor`** names a point between scalars: the start of the text, the end, or directly
  before or after the scalar with an ID, live or dead. See [Marks](#marks).
- **`Mark`** gives `key` the value `value` from `start` to `end`. A `value` of `None` clears
  the key there. A mark has its own ID, drawn from its author's counters like a scalar's.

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
  - Every leaf and index page is within its bounds and has one position.
  - `index`, `weights`, `sums`, `scalars` and `units` are exactly what the runs imply.
  - Each leaf's text is valid UTF-8, its length is the sum of its runs' `bytes`, and each live
    run's UTF-8 matches its `ids` and `units16`.
  - Every dead run has zero `bytes` and `units16`.
  - Every unsettled run's left origin is present and before it, live or dead. Its right origin is
    present and after it.
  - `marks` has the layout below: whole records, a byte area that the records cover exactly
    and in order, and UTF-8 keys.
  - Every piece's anchors name present elements, its start is before its end unless it is a
    [closed edge](#epoch-operations), and its stamp is between 1 and `clock`.
  - The pieces are in strictly ascending `(key, stamp, site, counter, start)`.
  - No piece is enclosed by a piece of its key with a greater `(stamp, site, counter)`.
  - Pieces with one ID have the same key and value and do not overlap.

  `load` accepts no text that `verify` would refuse, so a program has no need to call it; the
  laws do, after every kind of edit.

### Saving

```hirsel
pub fn save(t: Text, mut out: Bytes, pack: Pack)
pub fn load(b: Bytes, limit: u64) -> Result[Text, LoadError]
```

- **`save`** appends the [saved form](#saved-form) of `t` to `out`. `Plain` is the cheapest to
  write, and equal texts give equal bytes whatever wrote them. `Deflate` also deflates each block
  that it makes smaller; its bytes depend on the encoder in the toolchain, so compare `Plain`
  saves, not deflated ones. `load` reads both.
- **`load`** checks everything it reads, so it can take bytes from an untrusted peer. It never
  gives a text that breaks an invariant of the kernel. `limit` bounds what the save
  may describe: 64 bytes a run, its live text, 52 bytes a mark piece and the piece's key and value.
  A few saved bytes can stand for many, so choose a limit you can afford; it is checked before the
  space is taken. Leaves can take 1.7 times the size of the live text, and `load` holds a second
  copy of the text while it lays them out. The refusals are:
  - `Unsupported`: the bytes are not a saved text, or are one of another version;
  - `TooLarge`: the text would hold more than `limit`;
  - `Damaged`: anything else.

`Text` has no derived codec. To put a text in a message or a stored row, save it into a `Bytes`
field.

### Local edits

```hirsel
pub fn insert(mut t: Text, mut a: Author, mut out: List[Op], at: u64, text: String) -> Result[(), EditError]
pub fn delete(mut t: Text, mut out: List[Op], at: u64, count: u64) -> Result[(), EditError]
pub fn mark(mut t: Text, mut a: Author, mut out: List[Op], from: u64, to: u64, key: String,
    value: Option[Bytes], expand: Expand) -> Result[(), EditError]
```

Each local edit applies itself to `t` and appends the op to send to `out`.

- **`insert`** inserts `text` before visible index `at`.
  - The text goes into the visible gap at `at`, which may hold tombstones. It goes left of
    all of them unless a held mark is anchored to one: see [Where an insert
    goes](#where-an-insert-goes). The left origin is the element directly before the chosen
    place, live or dead, or none at the start. The right origin is the element directly after
    it, or none at the end.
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
- **`mark`** gives `key` the value `value` on the live scalars in `[from, to)`, or clears the
  key there when `value` is `None`. `expand` is the key's on every call, a clear's included,
  and says which edges take in text typed at them.
  - It appends one `Mark` with the ID `(a.site, a.counter)`, and `a.counter` advances by 1.
    Its stamp is `clock + 1`, which becomes the text's clock.
  - `from == to` is `Ok` and appends nothing.
  - `Range` when `from > to` or `to > len(t)`.
  - `Counter` when `a.site` is reserved, when `a.counter` is `0xFFFF_FFFF`, or when the ID is
    already present as a scalar or a held mark.
  - `Stamp` when the clock is `0xFFFF_FFFF`: no stamp is left.

### Remote operations

```hirsel
pub fn apply(mut t: Text, mut out: List[Edit], op: Op) -> Result[(), ApplyError]
```

`apply` validates `op` completely before it changes anything. A refusal leaves both `t` and
`out` unchanged. It checks in this order:

1. **Epoch.** An op from any other epoch is `Stale(e)`, where `e` is the text's epoch.
2. **Ops no author could produce** are `Malformed`: an empty insert or delete, a zero-count span,
   the reserved site in an ID, an origin or an anchor, a counter range past `u32`, a mark with
   counter `0xFFFF_FFFF`, or a mark with stamp 0.
3. **An insert of `n` scalars whose IDs are already present:**
   - All `n` present with the same origins is a redelivery: `Ok`, and nothing is appended.
   - None present: the insert applies.
   - Anything else is `Malformed`: only some IDs present, or an ID present with other origins.
4. **A mark whose ID is held:** the same mark again is a redelivery, `Ok` with nothing
   appended; an ID held with any other contents is `Malformed`. A mark the text has dropped
   is not held: it is checked like a new one and dropped again.
5. **Dependencies.** `Missing(id)` names the first absent dependency: the left origin, then the
   right origin, then the deleted IDs in span order; for a mark, the ID of its start anchor,
   then of its end anchor. An insert whose right origin is not after its left origin is
   `Malformed`, and so is a mark whose start is not before its end, unless it is a
   [closed edge](#epoch-operations): `[Start, Start]` or `[End, End]`. A closed edge applies as
   a piece that covers nothing.
6. **Stamp.** A mark whose stamp is above `clock + 1` is `Ahead(c)`, where `c` is the text's
   clock: its author had applied marks this text has not. Deliver those first.

On success, `out` receives the visible changes in order. Each change is positioned in the state
it applies to:

- An insert appends one `Inserted`.
- A delete appends one `Deleted` per maximal visible range it removes. Spans that are already
  dead change nothing and append nothing.
- A mark appends one `Marked` per maximal visible range on which its key's value changed, in
  order. A mark that changes nothing visible appends nothing: one that a greater mark hides
  everywhere, one that covers no live scalar, or one that repeats the value already there.

Delivery may happen in any order that satisfies causal validity: an op's origins, the IDs it
deletes and the IDs its anchors name are present, and a mark comes after the marks its author
had applied (which keeps its stamp at most `clock + 1`). One site's inserts need no order of
their own.

### Reading

```hirsel
pub fn read(t: Text, mut out: String, from: u64, to: u64) -> bool
pub fn ids(t: Text, mut out: List[IdSpan], from: u64, to: u64) -> bool
pub fn to16(t: Text, at: u64) -> Option[u64]
pub fn from16(t: Text, at16: u64) -> Result[u64, EditError]
pub fn locate(t: Text, x: Id) -> Presence
pub fn spans(t: Text, mut out: List[Span])
pub fn anchor(t: Text, at: u64, expand_toward: Expand) -> Option[Anchor]
pub fn resolve(t: Text, a: Anchor) -> Option[u64]
pub fn compare(t: Text, a: Anchor, b: Anchor) -> Option[Order]
pub fn reanchor(t: Text, a: Anchor) -> Anchor
pub fn head(t: Text) -> Anchor
pub fn tail(t: Text) -> Anchor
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
- **`spans`** appends, for each key, the maximal visible ranges on which one value wins, with
  that value. Ranges where the key is clear or was never set are left out. Two ranges of one
  key never touch with the same value. The spans are in ascending `from`, then ascending key
  bytes.
- **`anchor`** returns the anchor for the gap at visible index `at`, or none when
  `at > len(t)`. `expand_toward` picks the scalar it holds on to:
  - `None` and `Before`: `After` the live scalar at `at - 1`, or `Start` when `at` is 0. Text
    typed at the gap lands after the anchor.
  - `After` and `Both`: `Before` the live scalar at `at`, or `End` when `at` is `len(t)`. Text
    typed at the gap lands before the anchor.
- **`resolve`** returns the visible index of an anchor's gap: the number of live scalars
  wholly before its point. It returns none when the anchor's ID is absent. An anchor on a
  tombstone resolves to the index the tombstone would occupy.
- **`compare`** orders two anchors by their points, and returns none when either ID is absent.
  Two anchors can resolve to one index and still compare unequal. `Order` is std's
  `Less | Equal | Greater`; DESIGN calls it `Ordering`.
- **`reanchor`** returns the anchor `compact` would turn `a` into:
  - `After(x)` with `x` dead becomes `After(l)`, with `l` the nearest live element to the left of
    `x`, or `Start` when there is none;
  - `Before(x)` with `x` dead becomes `Before(r)`, with `r` the nearest live element to the right
    of `x`, or `End` when there is none;
  - every other anchor is returned unchanged, including one whose ID the text lacks.

  The result resolves to the index `a` had.
- **`head`** is `Before` the first element, tombstones included, or `End` for an empty text.
  **`tail`** is `After` the last element, or `Start`. They name the junction of a `join`.

### Epoch operations

```hirsel
pub fn compact(mut t: Text, at_epoch: u64) -> Result[(), StructureError]
pub fn split(mut t: Text, at: Anchor, left_epoch: u64, right_epoch: u64) -> Result[Text, StructureError]
pub fn join(mut t: Text, take right: Text, at_epoch: u64) -> Result[(), StructureError]
```

The single writer of a text calls these, and each client replays them from the ordered log with
the same arguments. All three settle every element, so no later insert reads an origin from
before the call. They set the new epoch and keep the clock. An op of an earlier epoch is `Stale`
afterwards. DESIGN names the epoch parameters `epoch`; see `new`.

`Epoch` refuses a new epoch that is not greater than the epoch of every text the call takes, and
a `split` whose two epochs are equal.

- **`compact`** removes the dead elements.
  - Every piece anchor on a dead element moves to its `reanchor` result first.
  - A piece from `Start` whose end moves to `Start` stays as `[Start, Start]`, and a piece to
    `End` whose start moves to `End` stays as `[End, End]`. Such a piece is a **closed edge**.
    It covers nothing, takes no part in shadowing, and overlaps and meets no piece. It records
    that a mark cut by `split` ends at this block's boundary without growing there.
  - Every other piece whose start is no longer before its end is dropped. Pieces of one ID
    that overlap or meet become one piece. Shadowing is applied to the rest.
  - A host rewrites each durable anchor `a` to `reanchor(t, a)` before the call.
- **`split`** leaves in `t` the elements `x` with `After(x) <= at`, with `left_epoch`, and
  returns the rest with `right_epoch`. Tombstones stay on their side.
  - Each mark is cut at the same point into pieces that keep its ID, stamp, key and value. An
    end that falls in the right text becomes `End` on the left, and a start that falls in the
    left text becomes `Start` on the right. No piece is dropped.
  - `Missing(id)` when `at` names an element the text lacks.
- **`join`** appends `right` to `t` with `at_epoch`. The clock is the larger of the two.
  - Every `End` in `t`'s pieces becomes `head(right)`, and every `Start` in `right`'s pieces
    becomes `tail(t)`: an edge that grew to the block's boundary now grows to the junction and
    no further. With an empty side the anchor is unchanged. A host rewrites its durable anchors
    the same way before the call.
  - A left piece that reaches the junction and a right piece with the same ID, stamp, key and
    value that starts at it become one piece. A closed edge takes part: `[s, End]` joined with
    `[Start, Start]` is `[s, tail(t)]`, and the mark does not reach the junction gap.
  - A piece whose start is then not before its end is dropped, and shadowing is applied to the
    joined set.
  - Two halves of a split mark joined in the opposite order stay two pieces of one ID.
  - `Overlap(id)` when both texts hold the element `id`.

### Rebase

```hirsel
pub fn rebase(mut t: Text, mut out: List[Op], from: Text, pending: List[Op])
```

`rebase` carries a client's uncommitted operations onto a newer confirmed text. `t` is a copy
of that text and becomes the client's new optimistic text. `out` receives the operations to
submit, which are ordinary operations of `t`'s epoch. `from` is a text that holds the pending
work where its author saw it, and `pending` is the pending list in the order it was authored.
`rebase` reads the order of `from`'s elements and `from`'s pieces, and never its dead flags.
It has no error: an operation with no place in `t` has no result.

- **Insert.** The result holds the scalars of the insert that `from` holds and `t` lacks. Its
  left origin is the nearest element to the left of them in `from` that `t` holds, and its
  right origin is that element's successor in `t`, so the scalars land exactly where they
  stand in `from`. Scalars that an element of `t` separates in `from` come out as one insert
  for each stretch.
- **Delete.** Restricted to the IDs `t` holds. Nothing is appended when none is left.
- **Mark.** For each piece `from` holds with the mark's ID, one result for each stretch of it
  that `t` does not hold under that ID. A held middle leaves two results, and several held
  pieces leave the gaps between them. A result meets the held pieces beside it, so once all
  results are applied the piece is whole again.
  - An anchor on an element `t` lacks moves by the `reanchor` rule, read in `from` with "live"
    as "held by `t`".
  - The stamp is the smaller of the pending operation's stamp and one more than `t`'s clock
    when the call started, so no result is `Ahead`. All pieces of a mark keep one stamp: no
    epoch operation lowers a text's clock, and both halves of a split keep it, so from its
    first rebase on a pending mark's stamp is at most `clock + 1` in every later text, and no
    later rebase changes it.
  - A result whose start is not before its end is dropped, unless it is a closed edge. So is a
    closed edge that `t` holds.
  - If `t` holds the ID with another stamp, key or value, the mark has no place in `t` and no
    result, like an insert whose IDs `t` already holds. Only a wrong or hostile `t` does.

A client calls it in two situations (DESIGN §5.4).

**At an epoch operation.** For each block the operation takes, the client builds the **carried
text**: a copy of the confirmed text as its epoch ended, with the pending inserts and marks
applied in order and the pending deletes left out. It applies the epoch operation to the
carried texts with the arguments from the log. For each block that results it calls `rebase`
with `t` a copy of the new confirmed text, `from` the carried text of that block and `pending`
the pending list of the blocks the operation took. For a `join` the two lists are merged by
counter, and a delete stays directly after the operation it followed in its own list. A
client may take a carried text on through the next operation if it applies no peer's operation
to it.

**After a loss.** When a call is refused for a reason other than `Stale`, `Missing` or `Ahead`,
its operations are lost. The client removes them from the pending list and calls `rebase` with
`t` a copy of the confirmed text, `from` the optimistic text and `pending` the list that is
left.

**Costs.** These are the price of rebasing by replay instead of operation by operation:

- An epoch operation costs the client work linear in the block for each block it holds pending
  operations on: a copy of the confirmed text, the pending list applied to it, the epoch
  operation itself, and one `rebase` for each block that results.
- The client needs every epoch operation and its arguments from the ordered log, in order. It
  cannot follow a block it has pending operations on from a row.
- After a loss every pending operation of the block is derived again, also those the lost one
  did not touch. The client must wait until every call it has sent is answered before it
  rebases, because an operation in flight could commit in the form sent.
- A pending scalar keeps its place among the elements its author's optimistic text held. Its
  order against another site's pending scalars in the same gap may differ from the order
  without the epoch operation. Every replica agrees on it.
- A pending mark's stamp may be lowered, so its rank against a mark committed later may differ.
- A pending mark that a later pending mark of its author encloses is not in the optimistic
  text and has no result. If the later mark is then lost, the earlier one does not come back.

### Collaboration replica

Each `new_replica(site, epoch)` holds confirmed and optimistic texts and one local author.
`local_insert`, `local_delete` and `local_mark` return a batch ID, or zero for an empty edit.
`submit` copies the batch into the caller's output and records the flight. Preserve the call
identity and those bytes on a lost reply. `receive` delivers ordered operations to both texts.
Even an exact echo leaves the flight open. Only an explicit successful reply for that call
goes to `settle`, which requires the complete operation list in order, including payloads.
A `Mismatch(id)` leaves the flight and both texts intact.

`reject` returns a batch to pending on `Stale`, `Missing` or `Ahead`. Supply missing history
before submitting again as a new call. A definitive `refuse` or `Malformed` moves the batch
to `rejected`. The replica keeps the optimistic draft until the last flight settles, then
rebases the remaining batches from that draft. New submissions wait during that interval.
`replace_confirmed` replays active batches in author order. A missing dependency or epoch
returns `ReplayGap(batch)` with both texts and every batch intact. Recover with ordered
delivery and `replica_compact` for each logged compaction. The coordinator handles compaction
only. Split and join remain kernel operations. `rebase_pending` and compaction require no
outstanding flights. Batches with no rebase result remain available in `rejected` and `gaps`.

`undo` covers the last 64 local text edits and at most 65,536 deleted scalars across
those steps. A larger deletion clears history. The caller manages mark undo.
Undo removes only surviving insertion IDs. It restores deleted text with fresh local IDs
at the original gaps, following those gaps through logged compactions. A delete delivered
through `receive` also claims its targets, so undo leaves those scalars deleted. Deletes
carry no author ID. Use `settle` for a proven local acknowledgement. When a snapshot alone
would obscure a deleted target, `ReplayGap` asks the caller for the ordered edits.

`project(t, from, to, limit)` clips the winning style ranges to a half-open scalar window.
It returns absolute scalar offsets, keys and values in start and key order, plus the window's
scalar and UTF-16 lengths. It scans mark headers, bounds temporary range storage by window
width plus `limit`, and copies only visible values. `TooLarge` means the range count would
exceed `limit`. The limit counts ranges, so a single value can still be large.

Start `rich_apply` with that text and its projection. It stages a copy of the text so a
refusal leaves the text, projection and output unchanged. A mark refreshes only its key.
It emits the changed winning values or `StyleChanged(..., None)` for a clear. Text edits
use document coordinates and include inherited styles on inserted text inside the window.
Both window endpoints stay fixed, clamped to the new length on shrink. Use the refreshed
ranges for content that moved into view. After a replica rebase, read `optimistic_projection`
or replay the rebased batches on the new confirmed text. `projection_matches` compares with
full `spans` clipped after projection. `projection_measure` reports range and length counts.

Run `hirsel run bench --release --frozen --set build.root_limit=1073741824 --dir OUT --grant Clock --grant Stdout -- projection`
with an existing directory `OUT` to compare projection times. On one pinned x86-64 CPU,
256 interleaved pairs on 65,536 Unicode scalars (73,728 UTF-16 units, 1,024 marks)
gave median / p99 times of 218 / 320 µs for 128-scalar windows and 1,003 / 1,158 µs
for full `spans`. Each window was checked against full projection outside the timed interval.
These times exclude applying edits.

## Marks

**Anchor points.** Every scalar `x`, live or dead, has two points: `Before(x)` and `After(x)`.
With the full sequence `x1 … xn` the points are totally ordered:

```
Start < Before(x1) < After(x1) < Before(x2) < … < After(xn) < End
```

A mark covers the scalars `x` with `start <= Before(x)` and `After(x) <= end`. Deleting a
scalar moves no anchor: the tombstone keeps its points.

**Edges.** `mark` picks each anchor from `expand`. An edge that does not grow holds on to the
marked scalar; an edge that grows holds on to the live neighbour outside, so it covers the
tombstones of that gap and text typed anywhere in the gap falls inside.

| `expand` | start | end |
|---|---|---|
| `None` | `Before(first)` | `After(last)` |
| `Before` | `After(previous live)`, or `Start` | `After(last)` |
| `After` | `Before(first)` | `Before(next live)`, or `End` |
| `Both` | `After(previous live)`, or `Start` | `Before(next live)`, or `End` |

**Clears.** A clear's start is the end of the marked text before it, and its end is the start
of the marked text after it. So `mark` turns the key's expand over for a clear: it grows at its
start exactly when the key does not grow at its end, and at its end exactly when the key does
not grow at its start. `None` clears as `Both`, `After` as `After`, `Before` as `Before` and
`Both` as `None`.

**Which mark wins.** On each scalar and for each key, the covering mark with the greatest
`(stamp, site, counter)` gives the value. A stamp is one more than the largest stamp its author
had seen, so a mark made after seeing another wins over it, and concurrent marks are settled
by site.

**Shadowing.** A mark `N` encloses a mark `M` of the same key when `N.start <= M.start` and
`M.end <= N.end`, compared as anchor points. An enclosed mark with a lesser
`(stamp, site, counter)` can never win anywhere, now or after any edit, so the text drops it:
when a new mark arrives it removes the held marks it encloses, and a new mark that a held one
encloses is not stored. A mark that reaches past a greater one at either end is kept, because
text typed there is covered by it alone. Every delivery order ends with the same held marks.

### Where an insert goes

A visible gap can hold tombstones, and marks can be anchored to them. `insert` chooses a place
among the tombstones `t1 … tk` of the gap at `at`, so that the new text is inside exactly the
marks whose edges were meant to take it in:

- An anchor `After(tj)` asks for the text to be right of `tj`; `Before(tj)` asks for left.
- An anchor is **fixed** when its edge does not grow: a mark start of kind `Before`, or a mark
  end of kind `After`. Text on the wrong side of a fixed anchor would be inside a mark that
  must not take it, or outside one it was typed inside.
- The place chosen is the one on the wrong side of the fewest fixed anchors, then of the
  fewest other anchors, then the leftmost.

With no anchors in the gap this is the leftmost place, directly after the live scalar at
`at - 1`. Only held marks count, and anchors made by `anchor` for cursors are not stored and
do not count.

## Layout

In memory, `Text` is a sequence of **leaves**. A leaf holds at most 63 runs and 8 KiB of text, so an
edit moves and scans at most one leaf's runs and text, wherever it lands in however long a text.
Leaves are named by a **handle** that never changes, and their document order is a separate list.
`Bytes` columns are arrays of fixed-width little-endian records.

| Field | Contents |
|---|---|
| `epoch: u64` | The text's epoch. |
| `clock: u32` | The largest mark stamp accepted. 0 before any mark. |
| `scalars`, `units` | The live scalars and UTF-16 units of the whole text. |
| `runs` | Space for 64 records of 40 bytes per leaf, by handle; the used ones come first, in document order. Ten `u32` fields: `site`, `counter`, `ids`, `units16`, `bytes`, `flags`, `left.site`, `left.counter`, `right.site`, `right.counter`. `flags` bit 0 means dead and bit 1 means settled. An absent origin has site `0xFFFF_FFFF` and counter 0. |
| `counts` | The runs in use in each leaf, by handle. |
| `texts` | The live scalars of each leaf as a `String`, by handle, so a read copies them without checking their UTF-8 again. |
| `held` | Empty between edits. An edit inside a leaf's text keeps the text after it here while it moves. |
| `order`, `places` | The handles in document order, and each handle's position there. |
| `weights` | Each leaf's live scalars in the high 32 bits and its UTF-16 units in the low, in document order. |
| `sums` | A Fenwick tree over the totals of each 16 `weights`. |
| `index` | 16-byte records in ascending `(site, counter)`: the first ID as one word, a count of IDs and the handle of the leaf that holds them. They lie in pages of at most 128, with a sorted list of the pages' first IDs. |
| `marks` | Empty when no mark is held. Otherwise a `u32` piece count, then one 52-byte record per piece, then a byte area. A record is thirteen `u32` fields: `site`, `counter`, `stamp`, `start.kind`, `start.site`, `start.counter`, `end.kind`, `end.site`, `end.counter`, `key_at`, `value_at`, `end_at`, `valued`. An anchor kind is 0 `Start`, 1 `Before`, 2 `After`, 3 `End`; `Start` and `End` have site `0xFFFF_FFFF` and counter 0. The area holds each piece's key and then its value, in record order; the three offsets are into the area. `valued` is 1 for a value and 0 for a clearing mark, whose value is empty. Pieces are sorted by `(key, stamp, site, counter, start)`, keys by their bytes. One mark ID may have several pieces. |

Two runs can merge when all of these hold:

- they have the same site, consecutive counters and the same flags;
- either both are settled, or the second run's left origin is the first run's last ID and their
  right origins are equal.

Typed text extends the run before it in place, and a deleted range joins its deleted neighbours in
the leaf. A live run is stored in pieces of at most 1,024 scalars, and runs in two leaves stay apart.
A full leaf divides in two, or opens an empty leaf when the edit is at its end. Leaves never merge:
`compact`, `split`, `join` and `load` lay the text out afresh.

So two `Text` values with the same elements can differ in memory. Their [saved form](#saved-form) is
**canonical**: it holds the runs merged as far as they can be, so equal texts give equal bytes, and
`load` refuses a save with two adjacent runs that could merge.

### Saved form

A save holds one entry per run and nothing that the runs imply: no index, no totals, no byte or
UTF-16 counts, and an ID or an origin only as its distance from what came before. It keeps every
tombstone run, because a later insert may name a deleted scalar as its origin.

A `number` below is a canonical (shortest-form) unsigned little-endian base-128 varint of at most ten bytes.

| Part | Contents |
|---|---|
| name | The bytes `crdt`, then the version, 1. |
| header | Numbers: `epoch`, `clock`, the count of sites, then each site in ascending order, less one more than the site before it (the first is as it is). |
| eight blocks | `tokens`, `lengths`, `owners`, `counters`, `lefts`, `rights`, `text`, `marks`. A block is twice its length as a number and then its bytes. When deflated it is twice its length plus one, the deflated length, and a raw deflate stream. |
| checksum | CRC-32 of everything before it, as four little-endian bytes. |

`tokens` has one byte per run, in document order:

| Bits | Meaning |
|---|---|
| 0 | The run is dead. |
| 1 | The run **resumes** another: its IDs follow that run's. |
| 2–4 | The left hop, 0–5. 6 means the hop is in `lefts`. 7 means the run is settled. |
| 5–7 | The right hop, 0–6. 7 means the hop is in `rights`. |

- **`lengths`** has each run's `ids`.
- **`owners`** has the site of each run that does not resume another, as its place in the header.
  It is empty when there is one site.
- **`counters`** has the first counter of each run that does not resume another, as its difference
  `d` from the counter after the last run of the same site (0 for the first): `2d` when `d` is at
  least 0 and `-2d - 1` otherwise.
- **Left hops.** Keep a trail of runs while reading forwards. For an unsettled run, drop as many
  runs from the end of the trail as the hop says. Its left origin is then the last scalar of the
  trail's last run, or absent if the trail is empty. A number `x > 0` in `lefts` is the hop
  `x + 5`. A 0 is followed by two numbers, how many runs back the origin's run is and the
  scalar's offset in it, and drops nothing. Every run, settled or not, then joins the trail.
- **Right hops** are the same over a second trail, reading backwards: the right origin is the
  first scalar of the trail's last run, and `x > 0` in `rights` is the hop `x + 6`. `rights`
  therefore starts with the last run's.
- **Resuming.** An unsettled run resumes the run its left origin ends when the two have one site,
  consecutive counters and one right origin. The earlier run's right hop is then written as 0, and
  its right origin is read from the later one, including what that drops from the trail. A settled
  run resumes the settled run before it when their counters are consecutive.
- **`text`** is the UTF-8 of the live runs.
- **`marks`** has the pieces in their order. Each is a token byte: the start's kind (bits 0–1),
  the end's kind (bits 2–3), whether it has a value (4), whether its key is the previous piece's
  (5) and whether its mark is (6). Then come the site's place and the counter of each anchor that
  has them; the key behind its length, unless bit 5 is set; and, unless bit 6 is set, the mark's
  site's place, counter, stamp and value behind its length.

A program that finds another version in the fifth byte must refuse the save. Version 1 is the
first that a published `hirsel.ai/crdt` writes.

### The §6.2 spike

`bench/` (`local/crdt_bench`, outside the library) measures one keystroke and one remote
`apply` on D-blocks and D-cap in the native program and in Chrome for Testing through the
generated binding’s typed calls. D-one and D-wide are native-only scaling measurements.

D-cap exercises one text with 5,000 short ASCII runs and one with four settled multibyte
runs. Each random-index fixture reserves 128 bytes for one edit. The typing fixtures also
reserve the UTF-8 bytes for 10,000 consecutive keystrokes. Both arms check the saved text
after every sample against the 320 KiB benchmark limit. The browser arm holds a plain save
between calls, so each of its calls loads and saves the text.

The native program also replays the editing traces (`bench/traces.mjs`) to report runs
and saved bytes per live scalar. `bench/editor.mjs` compares the Wasm build with Loro's in Chrome:
size, start-up, edits, save and load. Commands and measurements are in
[`bench/RESULTS.md`](bench/RESULTS.md).

## Laws

`converge`, `epochs`, `hostile` and `parity` live in `packages/crdt/tests`, the package `local/crdt_laws`.
`loro-oracle` lives in `oracle/`.

The leaf law edits a text of many leaves at random places, with pastes longer than a run or a leaf
may be and deletions across leaves, in mixed UTF-8 widths. After every local and remote edit it
runs `verify`, which recomputes every total and index record, and compares the text with a plain
UTF-8 one. At the end it saves, loads, splits, joins and compacts the text. The wasm parity runner
runs the same 16 sequences.

### `converge`

**Setup.** Seeds 0–511 each generate a trace: 2 to 4 sites type text (including non-BMP
scalars), erase it, mark it and exchange ops at random, so concurrent inserts into the same gap,
deletes of text marked concurrently and overlapping concurrent marks occur. Marks use all four
`Expand` values, two keys, three values and the clearing `None`; a third of them re-mark the
range of a held mark. Typing and erasing often aim at a mark's edge, so edges come to rest on
tombstones and text is typed into those gaps.
Interleaved with these, the generator sends deliveries that must change nothing:

- redeliveries: `Ok`, and both state and `out` unchanged;
- ops restamped into another epoch: `Stale`;
- ops ahead of their dependencies: `Missing`, or `Ahead` for a mark ahead of its author's marks;
- inserts claiming one ID more than they were authored with: `Malformed`.

Every refused step, a local edit, a delivery or an epoch operation, must leave the text, the
author and `out` as they were. The harness records a refusal that changed any of them as
`Torn`, which no model produces, so every law that runs traces fails on it. This alone is red
against an `apply` that pushes an edit before it refuses `Stale`.

Then every replica receives the whole op set, and so do fresh replicas, in random causal orders
and in each site-priority order.

**Checks.** Every step's outcome and every authored op must equal the model's. Each final
replica must:

- pass `verify`;
- be byte-equal to every other replica;
- have the model's full ID sequence with dead flags, its text and its live ID spans;
- answer `locate` correctly for every element, and `to16` and `from16` correctly at every index
  and offset, including offsets inside surrogate pairs;
- return the model's `spans`;
- answer `resolve` for every anchor point, `compare` along the order of the points, and `anchor`
  at every index for every `Expand`.

**The model's marks.** The model keeps every mark it applied and never drops one. For a scalar
and a key it tries every mark and takes the covering one with the greatest
`(stamp, site, counter)`. So a kernel that drops a mark which could still win reads differently
from it. For a local insert it tries every place of the gap against every anchor. There it
leaves out the marks a greater mark of their key encloses, found by comparing every pair,
because the kernel no longer holds those and DESIGN §2.1 counts held marks.

The five fixed cases above run through the same checks, and so do seven mark cases with spans
derived by hand:

| Case | Text | Spans |
|---|---|---|
| Link on `abc` that does not grow; `c` deleted; `x` typed after `b` | `abx` | `link` on `[0, 2)` |
| Bold on `ab` of `abcd` that grows at its end; `c` deleted; `x` typed after `b` | `abxd` | `b` on `[0, 3)` |
| Mark on `bc` of `abc` that grows at its start; `a` deleted; `x` typed at 0 | `xbc` | `b` on `[0, 3)` |
| Value 1 on `wd` of `wdn` growing at its end, then value 2 on `wd` not growing; `x` typed after `d` | `wdxn` | `b` = 2 on `[0, 2)`, `b` = 1 on `[2, 3)` |
| Link on `[1, 6)` of `abcdefgh` that does not grow; link cleared on `[2, 4)`; `X` typed at 2 | `abXcdefgh` | `link` on `[1, 2)` and `[5, 7)` |
| Bold on `bc` of `abcd` growing at its end; `bc` deleted; comment on `d` growing at both edges; `X` typed at 1 | `aXd` | `comment` on `[1, 3)` |
| Bold on `bc` of `abcd` growing at its end; comment on `d` growing at both edges; `bc` deleted; `X` typed at 1 | `aXd` | `comment` on `[2, 3)`, and `dead_mark_anchor` set |

A fifth case sets the clock to `0xFFFF_FFFF` and requires `mark` to refuse with `Stamp`,
leaving the text, the author and `out` unchanged.

`converge` is red against a kernel whose concurrent-insert tie-break is flipped (`site > y.site`
in `place`). All six of the sequence laws fail, on the first differing outcome.

It is also red against each of these, checked by hand:

- **A shadowing rule that drops a mark which could still win**: enclosure compared by resolved
  index instead of anchor point. The `wdn` case fails with "spans differ", and so does seed 3.
- **An anchor step that puts an insert on the wrong side of an `After` anchor**: always the
  leftmost place. The first and third mark cases fail with "authored ops differ", and seed 4
  with a differing outcome.

### `epochs`

An epoch change is invisible, with the stated exceptions (DESIGN §7.4). The oracle is the model
of `converge`, which has no epochs.

**Setup.** Seeds 0–2047 each generate a history as in `converge`. One to three of the sites
also hold pending operations, authored on a prefix of the history, so they are concurrent with
the rest of it. The Place then runs one of: `compact`; `split` then `join`; `split`, `compact`
of one half, `join`; `split` then `join` in the opposite order; two splits, often inside a
pending mark, and two joins, with or without a `compact` between; or two of these in a row.
Each client follows by carried text and `rebase` as [above](#rebase). After each step it may
submit part of its pending operations, often those of one block only, so pieces of one mark
commit apart. Some clients take one carried text from a `split` through the `join` after it.
The clients submit in a random order.

**Checks.** Against the model applying every operation with no epoch change:

- (a) The live committed elements are the same sequence. Each pending scalar stands among the
  elements its author's optimistic text held as it stood there, and one site's pending scalars
  keep their order. The one exception is a pending scalar's order against another site's
  pending scalars in the same gap.
- (b) `spans` equal the model's. The model reads a scalar in a gap that `compact` collapsed as
  right of every `After` anchor and left of every `Before` anchor that rested on a tombstone
  there, and reads each pending mark with the smaller of its stamp and one more than the
  confirmed clock, which every piece submitted of it must carry. Two more exceptions for a
  pending scalar: a piece of a mark that committed before the pending scalar the mark is
  anchored to has its edge at the junction, and a mark that reaches both ends of a text covers
  the junction once `join` has swapped its halves.
- (c) Every anchor passed through `reanchor` before `compact`, and through the `join` rewrite,
  resolves to the index it had.
- (d) Each pending scalar comes out for exactly one block and is accepted there.
- (e) The replicas of all clients and the Place are byte-equal at the end and pass `verify`.
- (f) After a `split` and `join`, text typed at the junction has the marks it would have had
  without them. This has its own generator.

A second generator loses one pending operation with no epoch change. The client rebases the
rest onto its confirmed text. `apply` must accept each result in order on a fresh copy of the
confirmed text, and the sequence must be the optimistic text's without the lost scalars.

The fixed cases read the Place's text and spans, each derived by hand from DESIGN §5.3 and
§5.4. A span is written `[from,to)key`:

| Case | Reads |
|---|---|
| A rebased insert stays right of an element its author received after it | `aYXb` |
| A mark rebased across a split keeps text typed at the cut | `abZcd[1,4)b` |
| A mark rebased onto an opposite-order join is one piece for each half | `cdab[0,1)b[3,4)b` |
| A right piece refused `Stale` is rebased after the join | `abcd[1,3)b` |
| Text typed where two pieces meet is in one of them | `abxcd[1,4)b` |
| A cut mark whose right part collapsed stops at the junction | `abzc[0,2)b` |
| The same with the mark pending: the client sends the closed edge | `abzc[0,2)b` |
| A cut mark whose left part collapsed starts at the junction | `azcd[2,4)b` |
| The pieces of a rebased mark share one stamp | `abcd[0,1)x` |
| A pending insert right of the cut leads the half joined in front | `Xcdab[0,2)b` |
| Rebased inserts with no neighbour order by site | `ab` |
| A pending end at the split point keeps the left element it names | `abXc[0,2)b` |
| A pending start at the split point keeps the right element it names | `abXc[3,4)b` |
| A pending start at the split point leaves a growing piece on the left | `abX[2,3)b` |
| A pending end at the split point leaves a growing piece on the right | `Xbc[0,1)b` |
| A pending insert whose origin was rebased stays next to it | `ahZYb` |
| Text typed at a junction ignores a cut piece whose partner was shadowed | `aZbc[0,2)link[2,4)b` |
| The same with the right partner shadowed | `abZc[0,2)b[2,4)link` |
| Text typed at a compacted junction is outside such a piece | `aZbc[0,1)link[2,4)b` |

`epochs` is red against a `rebase` that drops a pending closed edge, checked by hand: the
pending cut-mark case fails, and no generated seed does, so that case alone catches it. Its
generated law is red against a `rebase` that drops the rest of a piece whose middle `t` holds
(seed 5), and against one that takes the stamp from the piece `t` holds, or else from the one
in `from` (seed 125; without the check of the submitted stamps, a wrong value at seed 253).

### `hostile`

`load` is the gate for a text from an untrusted peer (see [Saved form](#saved-form)).

- A refusal table around a save written by hand from the description above: two runs under one
  mark. `load` must accept it, and must give the documented refusal for each row, which breaks one
  condition: two runs with one ID, an empty run, a counter past the last, text that is short, long
  or not UTF-8, a hop that leaves the trail, a run that is its own origin, two runs that should be
  one, bytes no run reads, a stamp of 0 or above `clock`, an absent anchor, a bad key or value, a
  changed bit, another version, and bytes that are no save. Other rows claim far more than they
  hold, within a program that may not hold as much.
- Every truncation of a save and every byte flipped by `0x01`, `0x80` and `0xFF`, each with its
  checksum made good, for the fixture, the fixture settled and edited again, and seeds 0–7 of
  `converge`. Each must be refused, or be a text that passes `verify` and survives `read`,
  `spans`, `ids`, `anchor`, `resolve`, `compare`, `reanchor` and both index conversions at every
  index. It must also verify again after local edits and `compact`. And a client whose pending
  mark the genuine text holds all but the end of rebases onto it: that must not fault, and the
  text must accept every result.
- Saves whose elements are known in advance: run lengths and counters on both sides of each size
  at which they take one more byte, and 600 settled runs, which outgrow the trail's first places.
  A reader of the laws' own must find every element, not only `load`.

Every other law also goes through the saved form: after every third step of a trace, or about 500
times over a long one, one replica goes on from its save, `Plain` and `Deflate` in turn, and the models read each replica's elements
from its save with a reader of their own.

### `parity`

`replay(input: Bytes) -> Bytes`, in `tests/parity/replay.hirsel`, takes an encoded trace. It
returns the encoded outcomes, the op log, every replica's `Text` saved both ways and every
replica's `spans`.

In CI, the native program prints the trace and native result for seeds 0–63 of four generators:
`converge` and the three of `epochs` (epoch changes, a refusal, the junction). The `replay`
export, built for `wasm32-unknown-unknown`, replays each trace, epoch operations and `rebase`
included, and `tools/parity.mjs` requires byte-equal results.

### `loro-oracle`

Real editing traces run through upstream Loro and through the kernel, and the results must agree
(DESIGN §7.3). The law has two parts, and neither is part of the package:

- `oracle/` holds a Rust tool that depends on `loro` pinned at **1.19.1**. CI builds it in the
  `loro-oracle` job.
- `oracle/kernel` is the package `local/crdt_oracle`. It runs each kernel job through the
  `replay` export of `local/crdt_laws`.

**Traces.** `oracle/traces.txt` pins each trace by commit and SHA-256, and
`tools/fetch_traces` fetches them. There are three recorded families and two generated ones:

- every file of `josephg/editing-traces` 762fa6c in `sequential_traces/`, including
  `ascii_only/`. Four `ascii_only` files are byte-identical to their siblings, so they run once;
- the two files in `concurrent_traces/`, `clownschool` and `friendsforever`;
- `automerge/automerge-perf` da212e9 `edit-by-index/editing-trace.js`;
- 64 seeds of generated concurrent traces in the same format;
- two generated traces of one author working all over a text of 100,000 scalars: `scattered` makes
  one edit at each of 10,000 random places, and `visits` stays at each of 2,000 for a burst of
  keystrokes. The recorded traces mostly type at one place.

The recorded traces never insert concurrently at one index. The generated concurrent ones do so on
purpose. Each has 2 to 4 agents and ten rounds:

- each round starts with one agent merging every head;
- two or more agents then branch from that point and insert at the same index;
- each branch then inserts at that index again, edits elsewhere, or merges another branch.

**Concurrent replay.** This follows the recipe in `concurrent_traces/README.md`:

- A transaction applies to its parents' state, and a merge applies the operations the target
  lacks.
- One agent's transactions are totally ordered, so each agent keeps one replica. Before its next
  transaction, that replica receives the transactions it lacks, in trace order. This brings it
  exactly to the parents' version.
- Agent `i` is Loro peer `i + 1` and site `i + 1`.
- At the end, an observer replica receives every transaction in trace order. It and the last
  transaction's replica hold the whole history.

**Text.** The checks below hold on every trace. Every expected value comes from Loro, or from
`endContent` where the trace records one:

- no kernel step is refused;
- the kernel's two full replicas have equal `Plain` saves and pass `verify`;
- their text equals Loro's;
- their text equals `endContent`.

**Faulty network.** Every job's operations, marks included, are also sent to a fresh replica over a
network that delays each one, repeats one in eight and loses one in sixteen until a late resend.
An operation refused as `Missing` waits for the insert that holds the ID it names, and one refused
as `Ahead` waits for the next mark. The replica must end byte-equal to the ordered one. A repeat
must change nothing, and `Missing` must name an ID that has not arrived. On the largest real trace
that is a history of about 260,000 operations.

**Saved size.** The tool prints each recorded trace's save (`Plain`, `Deflate`, and `Deflate` after
`compact`) beside Loro's two exports: its state without history, and its snapshot, which adds the
history.

**Speed.** `kernel-replay speed JOB...` and `crdt-oracle speed TRACES KERNEL.jsonl` time the same
work on the same traces: typing, applying encoded operations one at a time, saving after an edit, and
loading. Both final texts are checked. Loro's import only stores the bytes and decodes them when they
are first needed, while `load` decodes and checks everything, so loading is timed alone, with a read
of the whole text and with a first edit.

The text comparison catches a wrong order. With the tie-break in `place` reversed (`site > y.site`),
the kernel's text differs from Loro's on all 64 generated traces.

**Marks.** The tool also writes an augmented copy of every trace, with about 32 mark and clear
steps:

- each step uses one of the keys `bold` (`After`), `link` (`None`) and `comment` (`Both`);
- a clear is Loro's `unmark`, and the kernel gets the key's expand and derives the clear's edges;
- a step is added only at the end of a transaction that is a critical version.

On the augmented traces, the kernel's text must equal Loro's, and its `spans` must equal Loro's
rich-text delta, range for range and value for value.

Difference 3 of DESIGN §7.3 is an insert whose left origin is a tombstone. This happens when
`insert` places text after a tombstone that a held mark is anchored to. The kernel runner
reports, for each job, whether some insert took a left origin that its replica already held as
deleted. The comparison leaves out each concurrent augmented trace where one did, and it prints
how many it left out and their names. Sequential traces are not left out for it, because there
the visible text is the same.

Two more differences leave augmented traces out of the span comparison. `trace.run` sets a hook
for each before every local insert, and the kernel runner reports both:

- **Difference 4, `clear_edge`.** An insert lands at the resolved start of a clear of a key that
  is not `Both`. Loro never grows a clear at its start; here a clear's edges follow the key. A
  clear's end agrees with Loro, so an insert there is compared.
- **Difference 5, `dead_mark_anchor`.** The insert's gap holds, on one of its tombstones, an
  anchor of a held mark that covers no live scalar. Loro forgets such a mark; here its anchors
  still place the text. This is left out in sequential traces too.

The comparison prints the count and names left out for each of differences 3, 4 and 5. A trace
is counted under every difference it shows.

### Running them

```sh
(cd packages/crdt/tests && hirsel test . --all --frozen --rerun)
(cd packages/crdt/tests && hirsel run . --frozen --grant Stdout) > vectors.jsonl
(cd packages/crdt/tests && hirsel sdk ts . --frozen --target wasm32-unknown-unknown \
  --entry local/crdt_laws@1/replay/replay --entry local/crdt_laws@1/leaves/check --output "$PWD/../../../sdk")
node tools/parity.mjs sdk vectors.jsonl

mkdir -p traces
hirsel run tools/fetch_traces --frozen \
  --grant 'Net=Resolve raw.githubusercontent.com;Connect 0.0.0.0/0 443-443 except non-global;Connect 2000::/3 443-443 except non-global;Tls raw.githubusercontent.com 443-443 System' \
  --grant Clock --grant Tasks --grant Stderr --dir oracle --dir traces
cargo build --release --locked --manifest-path oracle/Cargo.toml
oracle/target/release/crdt-oracle prepare traces work
(cd oracle/kernel && hirsel build . --frozen --set build.root_limit=1073741824 -o kernel-replay)
(cd work/jobs && ../../oracle/kernel/kernel-replay *.json) > work/kernel.jsonl
oracle/target/release/crdt-oracle compare work work/kernel.jsonl
```

## License

MIT. See [LICENSE](LICENSE) and [NOTICES.md](NOTICES.md).
