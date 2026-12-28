# SKILL: recursive-self-improvement

Represent and introspect all repository source code as an MLIR-style multi-dialect lattice (`builtin.module` -> `ts.*` / `py.*` / `sh.*` / `doc.*` -> `sym.*` / `dep.*` / `call.*` / `effect.*`) with fixpoint join-semilattice dataflow analyses and `git/1` DAH Merkle roots.

## Protocol
1. **Represent**: Lower every non-binary source file in the target repository into a deterministic MLIR `ModuleOp` and project it into a `git/1` join-semilattice DAH.
2. **Introspect**: Query the lattice before reading raw files:
   - `lattice_summary` for module-wide stats, dialect breakdown, and `git/1` DAH root.
   - `lattice_deps` for dependency cycles and fan-in/fan-out coupling.
   - `lattice_dataflow` for fixpoint taint/secret-isolation findings, complexity hotspots, and unused exports.
   - `lattice_query`, `lattice_symbol`, and `lattice_print_mlir` for targeted symbol and IR inspection.
   - Verify concrete lines with `read_file` and `grep` before proposing any edit.
3. **Plan**: Propose minimal, verifiable improvements that strictly improve or preserve lattice invariants:
   - Zero new dependency cycles (`newCycles == 0`).
   - Zero new high-severity taint/secret-isolation regressions (`newTaintFindings == 0`).
   - Zero new runtime npm dependencies.
4. **Verify**: Re-lower the modified tree after editing, inspect `lattice_diff` and the new `git/1` DAH root, run tests/typecheck, and record one concise lesson in `skills/improve.md`.
