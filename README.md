# MiniSQL-DB

![CI](https://github.com/minwu322-ux/mini-sql-db/actions/workflows/ci.yml/badge.svg)
![License: MIT](https://img.shields.io/badge/License-MIT-blue.svg)

![Preview](docs/preview.png)

Pure TypeScript in-memory relational SQL engine and interactive query workbench where the **B+Tree indexes, MVCC snapshot isolation, and CRC-protected Write-Ahead Log (WAL)** are genuinely wired into query execution.

## Features

- **SQL Support**: `CREATE TABLE`, `CREATE INDEX`, `INSERT`, `UPDATE`, `DELETE`, `SELECT [DISTINCT]`, `WITH` CTEs (including chained CTEs), `INNER JOIN` / `LEFT [OUTER] JOIN`, `WHERE` (`AND`/`OR`, `IS [NOT] NULL`), `GROUP BY`, `HAVING`, `ORDER BY ASC|DESC`, `LIMIT`, `EXPLAIN [ANALYZE]`, and `BEGIN`/`COMMIT`/`ROLLBACK`.
- **Real B+Tree Index Execution**: `CREATE INDEX` builds a live order-4 `BPlusTree` kept synchronized across `INSERT`, `UPDATE`, and `DELETE`. Compound `AND` range/equality predicates push down into B+Tree scans with residual `Filter` evaluation. Indexed `UPDATE`/`DELETE` also narrow candidates via the index.
- **$O(N+M)$ Hash Join**: Equi-joins build hash buckets in memory and support both inner and left outer join semantics.
- **MVCC & WAL Durability**: All writes execute under MVCC snapshot isolation with write-write conflict detection and FNV-1a checksummed WAL records. Includes `checkpoint()`, `recoverFromWal()`, and JSON snapshot `exportSnapshot()` / `importSnapshot()`.
- **Live Workbench UI**: Displays real `EXPLAIN ANALYZE` per-operator timings/row counts, live B+Tree index entries and scan stats, and active WAL records with a working **Checkpoint WAL** action.

## Quickstart

```bash
npm install
npm run dev       # Launch SQL workbench
npm test          # Vitest suite (170 tests)
npm run build     # TypeScript check + production build
```

## Scope & Honest Boundaries

- In-memory engine designed for browsers/Node exploration and learning 鈥?no on-disk page file, buffer pool manager, or concurrent multi-connection server.
- No subqueries or `RIGHT`/`FULL OUTER JOIN` yet.
