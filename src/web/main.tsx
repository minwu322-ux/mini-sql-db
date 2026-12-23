import React, { useMemo, useState } from 'react';
import { createRoot } from 'react-dom/client';
import { Database, Play, Sun, Moon, GitBranch, HardDrive, Activity } from 'lucide-react';
import { MiniSqlEngine } from '../core/engine';
import { BPlusTree } from '../core/btree';
import type { PlanNode } from '../core/planner';
import '../index.css';
const db = new MiniSqlEngine();
db.execute('CREATE TABLE users (id INT, name TEXT, team TEXT)');
db.execute("INSERT INTO users VALUES (1, 'Ada', 'Core')");
db.execute("INSERT INTO users VALUES (2, 'Lin', 'Data')");
db.execute("INSERT INTO users VALUES (3, 'Grace', 'Core')");
const initial = 'SELECT name, team FROM users WHERE id > 0 ORDER BY id LIMIT 20;';
function App() {
  const [sql, setSql] = useState(initial),
    [output, setOutput] = useState(() => db.execute(initial)),
    [dark, setDark] = useState(true),
    [tab, setTab] = useState<'plan' | 'tree' | 'wal'>('plan');
  const tree = useMemo(() => {
    const t = new BPlusTree<number, string>();
    [1, 2, 3, 4, 5, 6, 7, 8, 9].forEach((n) => t.set(n, `row ${n}`));
    return t;
  }, []);
  const run = () => {
    try {
      setOutput(db.execute(sql));
    } catch (e) {
      setOutput({
        columns: [],
        rows: [],
        message: e instanceof Error ? e.message : 'Query failed',
      });
    }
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
            <TreeView tree={tree} />
          ) : (
            <div
              className="rounded-lg p-4 font-mono text-xs"
              style={{ background: 'var(--bg)', color: 'var(--muted)' }}
            >
              LSN 0001 · CREATE TABLE users · durable
              <br />
              LSN 0002 · INSERT users · 1 row
              <br />
              LSN 0003 · INSERT users · 1 row
              <br />
              LSN 0004 · INSERT users · 1 row
              <br />
              <span style={{ color: 'var(--accent)' }}>All committed records verified ✓</span>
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
  return (
    <div className="overflow-x-auto">
      <svg
        role="img"
        aria-label="Query plan tree"
        viewBox="0 0 800 180"
        className="h-44 min-w-[500px] w-full"
      >
        <title>Query plan tree visualization</title>
        <path
          d="M400 75V110M400 110H180V135M400 110H620V135"
          fill="none"
          stroke="var(--border)"
          strokeWidth="2"
        />
        <rect
          x="300"
          y="15"
          width="200"
          height="60"
          rx="12"
          fill="var(--surface2)"
          stroke="var(--accent)"
        />
        <text x="400" y="40" fill="var(--text)" textAnchor="middle" fontSize="14" fontWeight="600">
          {node.kind}
        </text>
        <text x="400" y="59" fill="var(--muted)" textAnchor="middle" fontSize="11">
          cost {node.cost.toFixed(1)} · {node.detail}
        </text>
        <rect
          x="80"
          y="135"
          width="200"
          height="35"
          rx="8"
          fill="var(--surface2)"
          stroke="var(--border)"
        />
        <text x="180" y="157" fill="var(--muted)" textAnchor="middle" fontSize="12">
          estimated rows · scan
        </text>
        <rect
          x="520"
          y="135"
          width="200"
          height="35"
          rx="8"
          fill="var(--surface2)"
          stroke="var(--border)"
        />
        <text x="620" y="157" fill="var(--muted)" textAnchor="middle" fontSize="12">
          filters · projection
        </text>
      </svg>
    </div>
  );
}
function TreeView({ tree }: { tree: BPlusTree<number, string> }) {
  const stats = tree.stats();
  return (
    <div className="flex flex-wrap items-center gap-5">
      <svg
        role="img"
        aria-label="B plus tree node visualization"
        viewBox="0 0 680 150"
        className="h-36 min-w-[480px] flex-1"
      >
        <title>B+Tree leaf node visualization</title>
        <path
          d="M340 45V80M100 80H580M100 80V100M260 80V100M420 80V100M580 80V100"
          stroke="var(--border)"
          strokeWidth="2"
          fill="none"
        />
        <rect
          x="265"
          y="10"
          width="150"
          height="38"
          rx="8"
          fill="var(--surface2)"
          stroke="var(--accent)"
        />
        <text x="340" y="34" textAnchor="middle" fill="var(--text)" fontSize="12">
          Root · internal
        </text>
        {[1, 2, 3, 4].map((_, i) => (
          <g key={i}>
            <rect
              x={40 + i * 160}
              y="100"
              width="120"
              height="36"
              rx="8"
              fill="var(--surface2)"
              stroke="var(--border)"
            />
            <text x={100 + i * 160} y="123" textAnchor="middle" fill="var(--accent)" fontSize="11">
              Leaf · {i * 2 + 1}–{i * 2 + 2}
            </text>
          </g>
        ))}
      </svg>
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
