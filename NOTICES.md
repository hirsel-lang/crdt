# Third-party notices

The Hirsel source in this repository is covered by the [MIT license](LICENSE).

No third-party source or data is vendored. The order is Fugue, written from the algorithm in
Matthew Weidner and Martin Kleppmann, "The Art of the Fugue: Minimizing Interleaving in
Collaborative Text Editing" (arXiv 2305.00583). The fixed cases in
`packages/crdt/tests/converge.hirsel` restate the paper's worked executions (Figures 2, 4, 5, 6
and 7), with expected texts derived by hand from its Algorithm 1.

The `loro-oracle` law (`oracle/`) fetches its editing traces at test time and does not vendor
them. `oracle/traces.txt` pins each one by commit and SHA-256:

- `josephg/editing-traces`, collected by Joseph Gentle, CC BY 4.0. Each trace's authors are named
  in `sequential_traces/README.md` and `concurrent_traces/README.md` of that repository.
- `automerge/automerge-perf` `edit-by-index/editing-trace.js`, CC BY 4.0: the editing history of
  the paper "A Conflict-Free Replicated JSON Datatype" by Martin Kleppmann and Alastair R.
  Beresford.

The oracle tool depends on [Loro](https://github.com/loro-dev/loro) (MIT) through crates.io and
is built only in CI.
