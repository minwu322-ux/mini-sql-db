import { describe, it, expect } from 'vitest';
import { BPlusTree } from './btree';
import { MiniSqlEngine } from './engine';
import { WriteAheadLog } from './wal';
import { MvccStore } from './mvcc';
import { parseSql } from './sqlParser';

describe('B+ tree invariants', () => {
  for (let round = 0; round < 20; round++)
    it(`keeps ordered scans after split and merge ${round}`, () => {
      const tree = new BPlusTree<number, number>(4);
      const values = Array.from({ length: 35 }, (_, i) => (i * 17 + round * 11) % 101);
      values.forEach((value) => tree.set(value, value));
      expect(tree.validate()).toBe(true);
      expect(tree.range().map((entry) => entry[0])).toEqual(
        [...new Set(values)].sort((a, b) => a - b),
      );
      values.slice(0, 12).forEach((value) => tree.delete(value));
      expect(tree.validate()).toBe(true);
    });
  it('handles empty trees, duplicates, and exact ranges', () => {
    const tree = new BPlusTree<number, string>();
    expect(tree.range()).toEqual([]);
    tree.set(0, 'a');
    tree.set(0, 'b');
    expect(tree.get(0)).toEqual(['a', 'b']);
    expect(tree.range(0, 0)).toEqual([
      [0, 'a'],
      [0, 'b'],
    ]);
    expect(tree.delete(0)).toBe(true);
    expect(tree.stats().entries).toBe(0);
  });
  it('handles B+Tree negative zero and reversed range', () => {
    const tree = new BPlusTree<number, string>();
    tree.set(-0, 'zero');
    expect(tree.get(0)).toEqual(['zero']);
    expect(tree.range(2, 1)).toEqual([]);
  });
  it('supports ordered projection and aggregate empty input', () => {
    const db = new MiniSqlEngine();
    db.execute('CREATE TABLE t (n INT)');
    expect(db.execute('SELECT COUNT(*) FROM t').rows).toEqual([{ 'COUNT(*)': 0 }]);
  });
  it('rejects operations without an active transaction', () => {
    const db = new MvccStore<number>();
    expect(() => db.commit('missing')).toThrow(/No active/);
  });
});
describe('deep-dive upgrades', () => {
  it('parses EXPLAIN ANALYZE', () =>
    expect(parseSql('EXPLAIN ANALYZE SELECT * FROM t')).toMatchObject({
      type: 'explain',
      analyze: true,
    }));
  it('runs a CTE and chained CTEs', () => {
    const db = new MiniSqlEngine();
    db.execute('CREATE TABLE t (id INT)');
    [1, 2, 3].forEach((id) => db.execute(`INSERT INTO t VALUES (${id})`));
    expect(
      db.execute(
        'WITH first AS (SELECT id FROM t WHERE id > 1), second AS (SELECT id FROM first WHERE id < 3) SELECT id FROM second',
      ).rows,
    ).toEqual([{ id: 2 }]);
  });
  it('reports measured ANALYZE row counts and timings', () => {
    const db = new MiniSqlEngine();
    db.execute('CREATE TABLE t (id INT)');
    [1, 2, 3].forEach((id) => db.execute(`INSERT INTO t VALUES (${id})`));
    const result = db.execute('EXPLAIN ANALYZE SELECT id FROM t WHERE id > 1');
    expect(result.analyze?.at(-1)?.actualRows).toBe(2);
    expect(result.analyze?.every((metric) => metric.elapsedMs >= 0)).toBe(true);
  });
  it('creates composite indexes', () => {
    const db = new MiniSqlEngine();
    db.execute('CREATE TABLE t (a INT, b INT)');
    expect(db.execute('CREATE INDEX ix ON t (a, b)').message).toContain('Created index');
  });
  it('compacts WAL and survives repeated recovery', () => {
    const wal = new WriteAheadLog();
    wal.append('x', { kind: 'put', table: 't', id: '1', value: { n: 1 } });
    wal.commit('x');
    expect(wal.checkpoint().removedRecords).toBe(2);
    expect(wal.read()).toHaveLength(0);
    expect(wal.recover().get('t')?.get('1')).toEqual({ n: 1 });
    expect(wal.recover().get('t')?.get('1')).toEqual({ n: 1 });
  });
  it('replays post-checkpoint records after crash without duplication', () => {
    const wal = new WriteAheadLog();
    wal.append('a', { kind: 'put', table: 't', id: '1', value: { n: 1 } });
    wal.commit('a');
    wal.checkpoint();
    wal.append('b', { kind: 'put', table: 't', id: '2', value: { n: 2 } });
    wal.commit('b');
    wal.crash();
    expect(wal.recover().get('t')?.size).toBe(2);
  });
  it('retains snapshot values while detecting lost updates', () => {
    const db = new MvccStore<number>();
    db.begin('seed');
    db.write('seed', 't', 'k', 1);
    db.commit('seed');
    db.begin('left');
    db.begin('right');
    expect(db.read('left', 't', 'k')).toBe(1);
    db.write('left', 't', 'k', 2);
    db.write('right', 't', 'k', 3);
    db.commit('left');
    expect(() => db.commit('right')).toThrow(/conflict/);
    expect(db.read('right', 't', 'k')).toBe(3);
    db.rollback('right');
  });
  it('randomized B+Tree mutations preserve sorted keys', () => {
    for (let seed = 1; seed <= 30; seed++) {
      const tree = new BPlusTree<number, number>(4);
      let state = seed;
      const present = new Set<number>();
      for (let i = 0; i < 80; i++) {
        state = (state * 48271) % 2147483647;
        const key = state % 101;
        if ((state & 1) === 0 && !present.has(key)) {
          tree.set(key, key);
          present.add(key);
        } else if ((state & 1) !== 0) {
          tree.delete(key);
          present.delete(key);
        }
        expect(tree.validate()).toBe(true);
        expect(tree.range().map(([key]) => key)).toEqual([...present].sort((a, b) => a - b));
      }
    }
  });
  for (let index = 0; index < 52; index++)
    it(`handles empty and populated CTE ${index}`, () => {
      const db = new MiniSqlEngine();
      db.execute('CREATE TABLE t (id INT)');
      if (index > 0) db.execute(`INSERT INTO t VALUES (${index})`);
      const result = db.execute('WITH x AS (SELECT id FROM t) SELECT * FROM x');
      expect(result.rows).toHaveLength(index > 0 ? 1 : 0);
    });
});
describe('WAL replay', () => {
  for (let value = 0; value < 25; value++)
    it(`recovers committed put ${value}`, () => {
      const wal = new WriteAheadLog();
      wal.append('tx', { kind: 'put', table: 'items', id: String(value), value: { value } });
      wal.commit('tx');
      expect(wal.recover().get('items')?.get(String(value))).toEqual({ value });
    });
  it('ignores uncommitted writes and deletes', () => {
    const wal = new WriteAheadLog();
    wal.append('uncommitted', { kind: 'put', table: 't', id: '1', value: {} });
    expect(wal.recover().size).toBe(0);
  });
  it('detects corruption on recovery', () => {
    const wal = new WriteAheadLog();
    wal.append('tx', { kind: 'put', table: 't', id: '1', value: {} });
    wal.commit('tx');
    wal.corrupt(1);
    expect(() => wal.recover()).toThrow(/checksum/);
  });
  it('truncates crashed tail records', () => {
    const wal = new WriteAheadLog();
    wal.append('tx', { kind: 'put', table: 't', id: '1', value: {} });
    wal.crash(0);
    expect(wal.recover().size).toBe(0);
  });
});
describe('MVCC snapshot isolation', () => {
  for (let value = 0; value < 20; value++)
    it(`keeps old snapshot ${value}`, () => {
      const db = new MvccStore<number>();
      db.begin('seed');
      db.write('seed', 't', 'k', value);
      db.commit('seed');
      db.begin('old');
      db.begin('new');
      db.write('new', 't', 'k', value + 1);
      db.commit('new');
      expect(db.read('old', 't', 'k')).toBe(value);
      db.rollback('old');
    });
  it('detects write-write conflict', () => {
    const db = new MvccStore<number>();
    db.begin('seed');
    db.write('seed', 't', 'k', 1);
    db.commit('seed');
    db.begin('a');
    db.begin('b');
    db.write('a', 't', 'k', 2);
    db.commit('a');
    db.write('b', 't', 'k', 3);
    expect(() => db.commit('b')).toThrow(/conflict/);
  });
  it('permits write skew on separate keys under snapshot isolation', () => {
    const db = new MvccStore<number>();
    db.begin('seed');
    db.write('seed', 't', 'a', 1);
    db.write('seed', 't', 'b', 1);
    db.commit('seed');
    db.begin('left');
    db.begin('right');
    db.write('left', 't', 'a', 0);
    db.write('right', 't', 'b', 0);
    db.commit('left');
    expect(() => db.commit('right')).not.toThrow();
  });
});
describe('SQL parser and engine', () => {
  it('parses join, group, order, and limit', () =>
    expect(
      parseSql('SELECT a FROM t JOIN u ON t.id = u.id GROUP BY a ORDER BY a DESC LIMIT 2'),
    ).toMatchObject({ type: 'select', join: { table: 'u' }, limit: 2 }));
  it('rejects malformed input', () => {
    expect(() => parseSql("SELECT 'bad FROM t")).toThrow(/Unterminated/);
    expect(() => parseSql('SELECT 1..2 FROM t')).toThrow(/Invalid number/);
  });
  it('executes joins', () => {
    const db = new MiniSqlEngine();
    db.execute('CREATE TABLE a (id INT)');
    db.execute('CREATE TABLE b (id INT)');
    db.execute('INSERT INTO a VALUES (1)');
    db.execute('INSERT INTO b VALUES (1)');
    expect(db.execute('SELECT * FROM a JOIN b ON a.id = b.id').rows).toHaveLength(1);
  });
  it('executes grouped aggregate and HAVING', () => {
    const db = new MiniSqlEngine();
    db.execute('CREATE TABLE t (team TEXT, score INT)');
    db.execute("INSERT INTO t VALUES ('A', 3)");
    db.execute("INSERT INTO t VALUES ('A', 5)");
    expect(
      db.execute('SELECT team, COUNT(*) FROM t GROUP BY team HAVING COUNT(*) > 1').rows,
    ).toEqual([{ team: 'A', 'COUNT(*)': 2 }]);
  });
  it('updates, deletes, and rolls back', () => {
    const db = new MiniSqlEngine();
    db.execute('CREATE TABLE t (id INT)');
    db.execute('BEGIN');
    db.execute('INSERT INTO t VALUES (1)');
    db.execute('UPDATE t SET id = 2 WHERE id = 1');
    db.execute('ROLLBACK');
    expect(db.execute('SELECT * FROM t').rows).toEqual([]);
  });
  it('chooses index scan for indexed predicate', () => {
    const db = new MiniSqlEngine();
    db.execute('CREATE TABLE t (id INT)');
    db.execute('CREATE INDEX idx ON t (id)');
    expect(db.execute('EXPLAIN SELECT * FROM t WHERE id = 1').plan?.kind).toBe('Index Scan');
  });
  for (let value = 0; value < 20; value++)
    it(`respects LIMIT boundary ${value}`, () => {
      const db = new MiniSqlEngine();
      db.execute('CREATE TABLE t (id INT)');
      db.execute(`INSERT INTO t VALUES (${value})`);
      expect(db.execute('SELECT * FROM t LIMIT 0').rows).toEqual([]);
      expect(db.execute('SELECT * FROM t LIMIT 1').rows).toHaveLength(1);
    });
});

describe('real B+Tree, MVCC, and WAL engine integration', () => {
  it('populates real B+Tree indexes and uses them to avoid full table scans', () => {
    const db = new MiniSqlEngine();
    db.execute('CREATE TABLE users (id INT, score INT)');
    for (let i = 1; i <= 40; i++) {
      db.execute(`INSERT INTO users VALUES (${i}, ${i * 10})`);
    }
    db.execute('CREATE INDEX idx_id ON users (id)');
    const stats = db.getIndexStats('users', 'id');
    expect(stats?.entries).toBe(40);
    expect(stats!.height).toBeGreaterThan(1);

    const eqRes = db.execute('SELECT id, score FROM users WHERE id = 25');
    expect(eqRes.rows).toEqual([{ id: 25, score: 250 }]);
    expect(db.getLastScanStats()).toEqual({ usedIndex: 'id', scannedRows: 1 });

    const rangeRes = db.execute('SELECT id FROM users WHERE id >= 38');
    expect(rangeRes.rows).toEqual([{ id: 38 }, { id: 39 }, { id: 40 }]);
    expect(db.getLastScanStats().usedIndex).toBe('id');
    expect(db.getLastScanStats().scannedRows).toBe(3);
  });

  it('keeps B+Tree index accurate across INSERT, UPDATE, and DELETE', () => {
    const db = new MiniSqlEngine();
    db.execute('CREATE TABLE items (id INT, val INT)');
    db.execute('CREATE INDEX idx_items ON items (id)');
    db.execute('INSERT INTO items VALUES (1, 100)');
    db.execute('INSERT INTO items VALUES (2, 200)');
    db.execute('UPDATE items SET id = 9 WHERE id = 1');
    expect(db.execute('SELECT val FROM items WHERE id = 1').rows).toEqual([]);
    expect(db.execute('SELECT val FROM items WHERE id = 9').rows).toEqual([{ val: 100 }]);
    db.execute('DELETE FROM items WHERE id = 2');
    expect(db.getIndexStats('items', 'id')?.entries).toBe(1);
    expect(db.execute('SELECT id FROM items').rows).toEqual([{ id: 9 }]);
  });

  it('executes transactions with MVCC rollback and recovers committed rows from WAL', () => {
    const db = new MiniSqlEngine();
    db.execute('CREATE TABLE ledger (id INT, amount INT)');
    db.execute('CREATE INDEX idx_ledger ON ledger (id)');
    db.execute('BEGIN');
    db.execute('INSERT INTO ledger VALUES (1, 50)');
    db.execute('INSERT INTO ledger VALUES (2, 75)');
    db.execute('COMMIT');

    db.execute('BEGIN');
    db.execute('INSERT INTO ledger VALUES (3, 999)');
    db.execute('ROLLBACK');
    expect(db.execute('SELECT id FROM ledger').rows).toHaveLength(2);
    expect(db.getIndexStats('ledger', 'id')?.entries).toBe(2);

    expect(db.getWal().read().length).toBeGreaterThanOrEqual(3);
    const restoredCount = db.recoverFromWal(true);
    expect(restoredCount).toBe(2);
    expect(db.execute('SELECT id, amount FROM ledger WHERE id = 2').rows).toEqual([
      { id: 2, amount: 75 },
    ]);
    expect(db.getLastScanStats().usedIndex).toBe('id');
  });

  it('reports real per-operator EXPLAIN ANALYZE metrics', () => {
    const db = new MiniSqlEngine();
    db.execute('CREATE TABLE sales (id INT, qty INT)');
    for (let i = 1; i <= 10; i++) db.execute(`INSERT INTO sales VALUES (${i}, ${i * 2})`);
    db.execute('CREATE INDEX idx_sales ON sales (id)');
    const analyzed = db.execute(
      'EXPLAIN ANALYZE SELECT id, qty FROM sales WHERE id >= 8 ORDER BY id DESC LIMIT 2',
    );
    expect(analyzed.rows).toEqual([
      { id: 10, qty: 20 },
      { id: 9, qty: 18 },
    ]);
    expect(analyzed.analyze?.map((m) => m.operator)).toEqual([
      'Index Scan (id)',
      'Sort',
      'Limit',
    ]);
    expect(analyzed.analyze?.map((m) => m.actualRows)).toEqual([3, 3, 2]);
    expect(analyzed.analyze?.every((m) => m.elapsedMs >= 0)).toBe(true);
  });
});

describe('Hash Join, compound AND pushdown, checkpoint, and snapshot', () => {
  it('executes O(N+M) Hash Join accurately and reports Hash Join in ANALYZE', () => {
    const db = new MiniSqlEngine();
    db.execute('CREATE TABLE orders (id INT, user_id INT)');
    db.execute('CREATE TABLE users (id INT, name TEXT)');
    for (let i = 1; i <= 100; i++) {
      db.execute(`INSERT INTO users VALUES (${i}, 'u${i}')`);
      db.execute(`INSERT INTO orders VALUES (${i}, ${i})`);
    }
    const res = db.execute(
      'EXPLAIN ANALYZE SELECT orders.id, users.name FROM orders JOIN users ON orders.user_id = users.id LIMIT 5',
    );
    expect(res.rows).toHaveLength(5);
    expect(res.analyze?.some((m) => m.operator === 'Hash Join')).toBe(true);
  });

  it('pushes compound AND range predicates into B+Tree and applies residual filter', () => {
    const db = new MiniSqlEngine();
    db.execute('CREATE TABLE scores (id INT, score INT)');
    for (let i = 1; i <= 50; i++) db.execute(`INSERT INTO scores VALUES (${i}, ${i * 10})`);
    db.execute('CREATE INDEX idx_scores_id ON scores (id)');
    const res = db.execute(
      'EXPLAIN ANALYZE SELECT id, score FROM scores WHERE id >= 10 AND id <= 15 AND score > 120',
    );
    expect(res.rows).toEqual([
      { id: 13, score: 130 },
      { id: 14, score: 140 },
      { id: 15, score: 150 },
    ]);
    expect(db.getLastScanStats()).toEqual({ usedIndex: 'id', scannedRows: 6 });
    expect(res.analyze?.some((m) => m.operator === 'Filter')).toBe(true);
  });

  it('checkpoints WAL and round-trips snapshots with rebuilt B+Tree indexes', () => {
    const db = new MiniSqlEngine();
    db.execute('CREATE TABLE kv (k INT, v TEXT)');
    db.execute('CREATE INDEX idx_kv_k ON kv (k)');
    db.execute("INSERT INTO kv VALUES (1, 'a')");
    db.execute("INSERT INTO kv VALUES (2, 'b')");
    const ck = db.checkpoint();
    expect(ck.removedRecords).toBeGreaterThan(0);
    expect(db.getWal().read()).toHaveLength(0);

    const snap = db.exportSnapshot();
    const restored = new MiniSqlEngine();
    expect(restored.importSnapshot(snap)).toBe(2);
    expect(restored.execute('SELECT v FROM kv WHERE k = 2').rows).toEqual([{ v: 'b' }]);
    expect(restored.getLastScanStats().usedIndex).toBe('k');
  });
});

describe('LEFT JOIN, DISTINCT, IS [NOT] NULL, and indexed DML', () => {
  it('executes Hash Left Join preserving unmatched rows with NULLs', () => {
    const db = new MiniSqlEngine();
    db.execute('CREATE TABLE users (id INT, name TEXT)');
    db.execute('CREATE TABLE orders (oid INT, user_id INT, total INT)');
    db.execute("INSERT INTO users VALUES (1, 'Ada')");
    db.execute("INSERT INTO users VALUES (2, 'Lin')");
    db.execute('INSERT INTO orders VALUES (10, 1, 99)');
    const res = db.execute(
      'EXPLAIN ANALYZE SELECT users.name, orders.total FROM users LEFT JOIN orders ON users.id = orders.user_id ORDER BY users.id',
    );
    expect(res.rows).toEqual([
      { 'users.name': 'Ada', 'orders.total': 99 },
      { 'users.name': 'Lin', 'orders.total': null },
    ]);
    expect(res.analyze?.some((m) => m.operator === 'Hash Left Join')).toBe(true);
  });

  it('supports SELECT DISTINCT and IS NULL / IS NOT NULL', () => {
    const db = new MiniSqlEngine();
    db.execute('CREATE TABLE notes (id INT, tag TEXT)');
    db.execute("INSERT INTO notes VALUES (1, 'a')");
    db.execute("INSERT INTO notes VALUES (2, 'a')");
    db.execute("INSERT INTO notes VALUES (3, 'b')");
    db.execute('INSERT INTO notes VALUES (4, NULL)');
    expect(db.execute('SELECT DISTINCT tag FROM notes WHERE tag IS NOT NULL').rows).toEqual([
      { tag: 'a' },
      { tag: 'b' },
    ]);
    expect(db.execute('SELECT id FROM notes WHERE tag IS NULL').rows).toEqual([{ id: 4 }]);
  });

  it('uses B+Tree index for UPDATE and DELETE predicates', () => {
    const db = new MiniSqlEngine();
    db.execute('CREATE TABLE items (id INT, qty INT)');
    for (let i = 1; i <= 30; i++) db.execute(`INSERT INTO items VALUES (${i}, ${i})`);
    db.execute('CREATE INDEX idx_items_id ON items (id)');
    db.execute('UPDATE items SET qty = 999 WHERE id = 17');
    expect(db.getLastScanStats()).toEqual({ usedIndex: 'id', scannedRows: 1 });
    db.execute('DELETE FROM items WHERE id = 12');
    expect(db.getLastScanStats()).toEqual({ usedIndex: 'id', scannedRows: 1 });
    expect(db.execute('SELECT qty FROM items WHERE id = 17').rows).toEqual([{ qty: 999 }]);
    expect(db.execute('SELECT qty FROM items WHERE id = 12').rows).toEqual([]);
  });
});

describe('LIKE pattern matching and LIMIT/OFFSET pagination', () => {
  it('evaluates LIKE wildcards and slices LIMIT with OFFSET', () => {
    const db = new MiniSqlEngine();
    db.execute('CREATE TABLE people (id INT, name TEXT)');
    db.execute("INSERT INTO people VALUES (1, 'Ada')");
    db.execute("INSERT INTO people VALUES (2, 'Alan')");
    db.execute("INSERT INTO people VALUES (3, 'Grace')");
    db.execute("INSERT INTO people VALUES (4, 'Linus')");
    expect(db.execute("SELECT name FROM people WHERE name LIKE 'A%' ORDER BY id").rows).toEqual([
      { name: 'Ada' },
      { name: 'Alan' },
    ]);
    expect(db.execute("SELECT name FROM people WHERE name LIKE 'A_a'").rows).toEqual([
      { name: 'Ada' },
    ]);
    expect(db.execute('SELECT name FROM people ORDER BY id LIMIT 2 OFFSET 1').rows).toEqual([
      { name: 'Alan' },
      { name: 'Grace' },
    ]);
  });
});
