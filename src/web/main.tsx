import React, { useState } from 'react';
import { createRoot } from 'react-dom/client';
import { Database, Play, Sun, Moon, GitBranch, HardDrive, Activity } from 'lucide-react';
import { MiniSqlEngine } from '../core/engine';
import type { PlanNode } from '../core/planner';
import '../index.css';
const db = new MiniSqlEngine();
db.execute('CREATE TABLE users (id INT, name TEXT, team TEXT)');
db.execute('CREATE INDEX idx_users_id ON users (id)');
db.execute("INSERT INTO users VALUES (1, 'Ada', 'Core')");
db.execute("INSERT INTO users VALUES (2, 'Lin', 'Data')");
db.execute("INSERT INTO users VALUES (3, 'Grace', 'Core')");
const initial = 'EXPLAIN ANALYZE SELECT name, team FROM users WHERE id >= 1 ORDER BY id LIMIT 20;';
function App() {
  const [sql, setSql] = useState(initial),
    [output, setOutput] = useState(() => db.execute(initial)),
    [dark, setDark] = useState(true),
    [tab, setTab] = useState<'plan' | 'tree' | 'wal'>('plan'),
    [walNote, setWalNote] = useState(''),
    [, setRev] = useState(0);
  const run = () => {
    try {
      setOutput(db.execute(sql));
      setRev((r) => r + 1);
    } catch (e) {
      setOutput({
        columns: [],
        rows: [],
        message: e instanceof Error ? e.message : 'Query failed',
      });
    }
  };
  const doCheckpoint = () => {
    const info = db.checkpoint();
    setWalNote(`Checkpointed @ LSN ${info.checkpointLsn} (compacted ${info.removedRecords} record(s))`);
    setRev((r) => r + 1);
  };
  const plan = output.plan ?? {
    kind: 'Seq Scan' as const,
    detail: 'users · 3 rows',
    cost: 3,
    children: [],
  };
  return (
    <main
      className="min-h-screen p-5 md:p-8"
      style={{ background: 'var(--bg)', color: 'var(--text)' }}
    >
      <header className="mx-auto mb-7 flex max-w-7xl items-center justify-between">
        <div className="flex items-center gap-3">
          <div className="rounded-xl p-2" style={{ background: 'var(--accent)', color: '#071411' }}>
            <Database size={23} />
          </div>
          <div>
            <h1 className="text-xl font-bold tracking-tight">
              MiniSQL<span style={{ color: 'var(--accent)' }}>·</span>DB
            </h1>
            <p className="text-xs" style={{ color: 'var(--muted)' }}>
              Pure TypeScript relational workbench
            </p>
          </div>
        </div>
        <button
          aria-label="Toggle theme"
          onClick={() => {
            setDark(!dark);
            document.documentElement.classList.toggle('light', dark);
          }}
          className="rounded-lg border p-2"
          style={{ borderColor: 'var(--border)', background: 'var(--surface)' }}
        >
          {dark ? <Sun size={17} /> : <Moon size={17} />}
        </button>
      </header>
      <div className="mx-auto grid max-w-7xl gap-5 lg:grid-cols-[1.15fr_.85fr]">
        <section
          className="rounded-2xl border p-4"
          style={{ background: 'var(--surface)', borderColor: 'var(--border)' }}
        >
          <div className="mb-3 flex items-center justify-between">
            <div className="flex items-center gap-2 text-sm font-semibold">
              <Activity size={16} style={{ color: 'var(--accent)' }} />
              SQL Editor
            </div>
            <button
              onClick={run}
              className="flex items-center gap-2 rounded-lg px-4 py-2 text-sm font-semibold"
              style={{ background: 'var(--accent)', color: '#071411' }}
            >
              <Play size={15} />
              Run query
            </button>
          </div>
          <textarea
            aria-label="SQL query"
            spellCheck={false}
            value={sql}
            onChange={(e) => setSql(e.target.value)}
            className="min-h-52 w-full rounded-xl border p-4 font-mono text-sm leading-7 outline-none focus:ring-1"
            style={{ background: 'var(--bg)', borderColor: 'var(--border)', color: 'var(--text)' }}
          />
          <div className="mt-3 flex flex-wrap gap-2">
            {[
              'SELECT name, team FROM users;',
              "WITH core AS (SELECT name FROM users WHERE team = 'Core') SELECT name FROM core;",
              'EXPLAIN ANALYZE SELECT * FROM users WHERE id > 1;',
              'BEGIN;',
            ].map((q) => (
              <button
                key={q}
                onClick={() => setSql(q)}
                className="rounded-md border px-2 py-1 font-mono text-[11px]"
                style={{ borderColor: 'var(--border)', color: 'var(--muted)' }}
              >
                {q}
              </button>
            ))}
          </div>
        </section>
        <section
          className="rounded-2xl border p-4"
          style={{ background: 'var(--surface)', borderColor: 'var(--border)' }}
        >
          <div className="mb-3 flex items-center justify-between">
            <h2 className="text-sm font-semibold">Query output</h2>
            <span className="font-mono text-xs" style={{ color: 'var(--muted)' }}>
              {output.rows.length} rows
            </span>
          </div>
          <div className="overflow-x-auto">
            <table className="w-full border-collapse text-left text-sm">
              <thead>
                <tr>
                  {output.columns.map((c) => (
                    <th
                      key={c}
                      className="border-b px-3 py-2 font-mono text-xs"
                      style={{ borderColor: 'var(--border)', color: 'var(--muted)' }}
                    >
                      {c}
                    </th>
                  ))}
                </tr>
              </thead>
              <tbody>
                {output.rows.map((row, i) => (
                  <tr key={i}>
                    {output.columns.map((c) => (
                      <td
                        key={c}
                        className="border-b px-3 py-2"
                        style={{ borderColor: 'var(--border)' }}
                      >
                        {String(row[c] ?? 'NULL')}
                      </td>
                    ))}
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
          {output.analyze && (
            <div className="mt-3 grid gap-2 sm:grid-cols-2">
              {output.analyze.map((metric, index) => (
                <div
                  key={`${metric.operator}-${index}`}
                  className="rounded-lg border p-3 font-mono text-xs"
                  style={{ borderColor: 'var(--border)', background: 'var(--bg)' }}
                >
                  <strong style={{ color: 'var(--accent)' }}>{metric.operator}</strong>
                  <div style={{ color: 'var(--muted)' }}>
                    {metric.actualRows} actual rows · {metric.elapsedMs.toFixed(3)} ms
                  </div>
                </div>
              ))}
            </div>
          )}
          <p className="mt-3 text-xs" style={{ color: 'var(--muted)' }}>
            {output.message}
          </p>
        </section>
        <section
          className="rounded-2xl border p-4 lg:col-span-2"
          style={{ background: 'var(--surface)', borderColor: 'var(--border)' }}
        >
          <nav className="mb-4 flex gap-2">
            {(['plan', 'tree', 'wal'] as const).map((t) => (
              <button
                key={t}
                onClick={() => setTab(t)}
                className="flex items-center gap-2 rounded-lg px-3 py-2 text-xs font-semibold"
                style={{
                  background: tab === t ? 'var(--surface2)' : 'transparent',
                  color: tab === t ? 'var(--accent)' : 'var(--muted)',
                }}
              >
                {t === 'plan' ? (
                  <GitBranch size={15} />
                ) : t === 'tree' ? (
                  <Database size={15} />
                ) : (
                  <HardDrive size={15} />
                )}
                {t === 'plan' ? 'EXPLAIN plan' : t === 'tree' ? 'B+Tree index' : 'WAL viewer'}
              </button>
            ))}
          </nav>
          {tab === 'plan' ? (
            <PlanView node={plan} />
          ) : tab === 'tree' ? (
            <TreeView db={db} />
          ) : (
            <div className="space-y-3">
              <div className="flex flex-wrap items-center justify-between gap-2">
                <span className="font-mono text-xs" style={{ color: 'var(--muted)' }}>
                  {db.getWal().read().length} active WAL record(s) {walNote ? `· ${walNote}` : ''}
                </span>
                <button
                  onClick={doCheckpoint}
                  className="rounded-lg border px-3 py-1.5 font-mono text-xs font-semibold"
                  style={{ borderColor: 'var(--border)', color: 'var(--accent)' }}
                >
                  Checkpoint WAL
                </button>
              </div>
              <div
                className="max-h-48 overflow-auto rounded-lg p-4 font-mono text-xs leading-6"
                style={{ background: 'var(--bg)', color: 'var(--muted)' }}
              >
                {db.getWal().read().length === 0 ? (
                  <span style={{ color: 'var(--accent)' }}>
                    WAL compacted to checkpoint state ✓
                  </span>
                ) : (
                  db
                    .getWal()
                    .read()
                    .map((rec) => (
                      <div key={rec.lsn}>
                        LSN {String(rec.lsn).padStart(4, '0')} · {rec.txId} ·{' '}
                        {rec.operation.kind.toUpperCase()}
                        {'table' in rec.operation
                          ? ` ${rec.operation.table}#${rec.operation.id}`
                          : ''}{' '}
                        · crc:{rec.checksum}
                      </div>
                    ))
                )}
              </div>
            </div>
          )}
        </section>
      </div>
      <footer
        className="mx-auto mt-5 max-w-7xl text-center text-xs"
        style={{ color: 'var(--muted)' }}
      >
        In-memory SQL engine · Snapshot isolation · Deterministic query plans
      </footer>
    </main>
  );
}
function PlanView({ node }: { node: PlanNode }) {
  const flat: Array<{ node: PlanNode; depth: number }> = [];
  const walk = (n: PlanNode, depth: number): void => {
    flat.push({ node: n, depth });
    for (const child of n.children) walk(child, depth + 1);
  };
  walk(node, 0);
  const svgH = Math.max(110, flat.length * 64 + 16);
  return (
    <div className="overflow-x-auto">
      <svg
        role="img"
        aria-label="Query plan tree"
        viewBox={`0 0 760 ${svgH}`}
        className="min-w-[460px] w-full"
        style={{ height: `${Math.min(280, svgH)}px` }}
      >
        <title>Recursive query plan tree visualization</title>
        {flat.map((item, idx) => {
          const x = 40 + item.depth * 36;
          const y = 14 + idx * 64;
          const w = Math.max(260, 660 - item.depth * 36);
          return (
            <g key={`${item.node.kind}-${idx}`}>
              {idx > 0 && (
                <path
                  d={`M ${x - 14} ${y - 26} V ${y + 22} H ${x}`}
                  fill="none"
                  stroke="var(--accent)"
                  strokeOpacity="0.55"
                  strokeWidth="2"
                />
              )}
              <rect
                x={x}
                y={y}
                width={w}
                height="46"
                rx="10"
                fill="var(--surface2)"
                stroke={idx === 0 ? 'var(--accent)' : 'var(--border)'}
                strokeWidth={idx === 0 ? 1.8 : 1.2}
              />
              <text x={x + 16} y={y + 20} fill="var(--text)" fontSize="13" fontWeight="600">
                {item.node.kind}
              </text>
              <text x={x + 16} y={y + 36} fill="var(--muted)" fontSize="11" fontFamily="monospace">
                {item.node.detail}
              </text>
              <text
                x={x + w - 16}
                y={y + 28}
                fill="var(--accent)"
                fontSize="11"
                fontFamily="monospace"
                textAnchor="end"
              >
                cost {item.node.cost.toFixed(1)}
              </text>
            </g>
          );
        })}
      </svg>
    </div>
  );
}
function TreeView({ db: engine }: { db: MiniSqlEngine }) {
  const stats = engine.getIndexStats('users', 'id') ?? { height: 0, nodes: 0, entries: 0 };
  const entries = engine.getIndexEntries('users', 'id');
  const scan = engine.getLastScanStats();
  return (
    <div className="flex flex-wrap items-center gap-5">
      <div className="flex-1 space-y-2">
        <div className="font-mono text-xs" style={{ color: 'var(--muted)' }}>
          Live B+Tree on <strong style={{ color: 'var(--text)' }}>users(id)</strong> · last scan:{' '}
          <strong style={{ color: 'var(--accent)' }}>
            {scan.usedIndex ? `Index Scan (${scan.usedIndex})` : 'Seq Scan'}
          </strong>{' '}
          ({scan.scannedRows} row(s) touched)
        </div>
        <div className="flex flex-wrap gap-2">
          {entries.length === 0 ? (
            <span className="font-mono text-xs" style={{ color: 'var(--muted)' }}>
              Index empty
            </span>
          ) : (
            entries.map(([key, rowId]) => (
              <div
                key={`${String(key)}-${rowId}`}
                className="rounded-lg border px-3 py-2 font-mono text-xs"
                style={{ background: 'var(--bg)', borderColor: 'var(--border)' }}
              >
                <span style={{ color: 'var(--accent)' }}>key={String(key)}</span> → row#{rowId}
              </div>
            ))
          )}
        </div>
      </div>
      <div
        className="rounded-xl p-4 font-mono text-xs"
        style={{ background: 'var(--bg)', color: 'var(--muted)' }}
      >
        height <b style={{ color: 'var(--text)' }}>{stats.height}</b>
        <br />
        nodes <b style={{ color: 'var(--text)' }}>{stats.nodes}</b>
        <br />
        entries <b style={{ color: 'var(--text)' }}>{stats.entries}</b>
      </div>
    </div>
  );
}
createRoot(document.getElementById('root')!).render(
  <React.StrictMode>
    <App />
  </React.StrictMode>,
);
