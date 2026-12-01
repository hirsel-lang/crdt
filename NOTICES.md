# Third-party notices

The Hirsel source in this repository is covered by the [MIT license](LICENSE).

No third-party source or data is vendored. The order is Fugue, written from the algorithm in
Matthew Weidner and Martin Kleppmann, "The Art of the Fugue: Minimizing Interleaving in
Collaborative Text Editing" (arXiv 2305.00583). The fixed cases in
`packages/crdt/tests/converge.hirsel` restate the paper's worked executions (Figures 2, 4, 5, 6
and 7), with expected texts derived by hand from its Algorithm 1.
