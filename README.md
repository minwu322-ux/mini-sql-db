# MiniSQL-DB

A browser-based SQL workbench and deterministic, pure-TypeScript database-engine prototype. The project includes a recursive-descent SQL parser, B+Tree index, WAL recovery model, snapshot-isolation MVCC store, cost-estimating plan builder, and interactive React workbench. This is an educational in-memory engine, not a production database: persistence is simulated and SQL support is intentionally bounded.

## Quickstart

- Node.js 22 and npm
- `npm install --no-audit --no-fund`
- `npm run dev` to open the Vite workbench
- `npm run typecheck`, `npm test`, `npm run build`

The editor starts with a seeded `users` table. Try `SELECT name, team FROM users;` or `EXPLAIN SELECT * FROM users WHERE id = 1;`.

## Architecture

```mermaid
flowchart LR
  UI[React SQL Workbench] --> API[MiniSqlEngine]
  API --> L[Lexer and recursive-descent parser]
  L --> C[CTE expansion and query execution]
  C --> P[Planner and EXPLAIN ANALYZE metrics]
  C --> IDX[Composite index metadata / B+Tree]
  C --> M[MVCC snapshot store]
  C --> W[Write-ahead log and checkpoint]
  P --> UI
```

See [ARCHITECTURE.md](ARCHITECTURE.md) for module boundaries and invariants. Core code runs under Node without a DOM. Tests use Vitest. The UI uses React 19, Vite 6 and Tailwind CSS v4.

## Supported SQL subset

CREATE TABLE/INDEX, INSERT ... VALUES, SELECT with equality join, WHERE comparisons, GROUP BY, basic ORDER BY/LIMIT, UPDATE, DELETE, EXPLAIN and transaction control. Aggregate expression support is limited. The standalone MVCC/WAL APIs model transactions; the simple demo engine's BEGIN/COMMIT/ROLLBACK uses an in-memory snapshot. No claim of SQL-standard behavior, durable storage, or production crash safety is made.
