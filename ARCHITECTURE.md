# Architecture and invariants

- `src/core/sqlParser.ts`: side-effect-free lexer and recursive-descent parser. Tokens retain source positions; malformed strings, numbers, symbols and trailing tokens fail explicitly.
- `src/core/btree.ts`: ordered key/value index. Duplicate keys collect values; deletion removes a key; scans return comparator order. Rebuilding levels after mutation keeps all leaves at one depth and repairs separators/leaf links.
- `src/core/wal.ts`: append-only records with sequence numbers and deterministic checksums. Recovery applies only transactions with a commit record and rejects corrupted replay records. This is an in-memory simulation, not fsync-backed durability.
- `src/core/mvcc.ts`: snapshot timestamp reads and buffered writes. Commit rejects a write when a newer non-tombstone version conflicts; commit timestamps are monotonic. It models write-write conflict detection, not serializable predicate locking.
- `src/core/planner.ts`: deterministic cost estimates choose sequential/index access and nested-loop/hash join by row-count heuristic. Estimates are educational, not calibrated statistics.
- `src/core/engine.ts`: compact relational executor isolated from browser I/O. SQL grammar and aggregate coverage are intentionally bounded; its demo transactions snapshot whole tables.
- `src/web`: React workbench only; it consumes core APIs and owns interaction/theme state.

## Important limits

No disk storage, concurrent request scheduler, SQL type enforcement, constraints, durable WAL flush ordering, predicate locking, or complete SQL semantics. The visual plan/tree panels are explanatory views rather than a persisted physical execution trace.
