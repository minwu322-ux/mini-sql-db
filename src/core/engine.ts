import { parseSql, type Expression, type SqlValue, type Statement } from './sqlParser';
import { planQuery, type PlanNode } from './planner';
import { BPlusTree, type BTreeStats, type IndexKey } from './btree';
import { MvccStore } from './mvcc';
import { WriteAheadLog } from './wal';

export type Row = Record<string, SqlValue>;
export interface AnalyzeMetric {
  readonly operator: string;
  readonly actualRows: number;
  readonly elapsedMs: number;
}
export interface QueryResult {
  readonly columns: readonly string[];
  readonly rows: readonly Row[];
  readonly message: string;
  readonly plan?: PlanNode;
  readonly analyze?: readonly AnalyzeMetric[];
}
export interface ScanStats {
  readonly usedIndex: string | null;
  readonly scannedRows: number;
}

type TableMeta = { columns: string[]; nextRowId: number };

function compare(a: SqlValue, b: SqlValue): number {
  if (a === b) return 0;
  if (a === null) return -1;
  if (b === null) return 1;
  return typeof a === 'number' && typeof b === 'number'
    ? a - b
    : String(a).localeCompare(String(b));
}

function isIndexKey(value: SqlValue): value is IndexKey {
  return typeof value === 'number' || typeof value === 'string';
}

function evaluate(expression: Expression, row: Row, group?: readonly Row[]): SqlValue {
  if (expression.kind === 'literal') return expression.value;
  if (expression.kind === 'star') return '*';
  if (expression.kind === 'column') return row[expression.name] ?? null;
  if (expression.kind === 'isNull') {
    const val = evaluate(expression.operand, row, group);
    return expression.negated ? val !== null : val === null;
  }
  if (expression.kind === 'call') {
    const name = expression.name.toUpperCase();
    const values = (group ?? [row])
      .map((item) =>
        expression.args[0]?.kind === 'star' ? 1 : evaluate(expression.args[0]!, item),
      )
      .filter((value) => value !== null);
    if (name === 'COUNT') return values.length;
    if (name === 'SUM') return values.reduce<number>((sum, value) => sum + Number(value), 0);
    if (name === 'AVG')
      return values.length
        ? values.reduce<number>((sum, value) => sum + Number(value), 0) / values.length
        : null;
    if (name === 'MIN')
      return values.reduce<SqlValue | null>(
        (best, value) => (best === null || compare(value, best) < 0 ? value : best),
        null,
      );
    if (name === 'MAX')
      return values.reduce<SqlValue | null>(
        (best, value) => (best === null || compare(value, best) > 0 ? value : best),
        null,
      );
    throw new Error(`Unsupported function ${name}`);
  }
  const left = evaluate(expression.left, row, group);
  const right = evaluate(expression.right, row, group);
  switch (expression.operator) {
    case '=':
      return left === right;
    case '!=':
    case '<>':
      return left !== right;
    case '<':
      return compare(left, right) < 0;
    case '>':
      return compare(left, right) > 0;
    case '<=':
      return compare(left, right) <= 0;
    case '>=':
      return compare(left, right) >= 0;
    case 'LIKE': {
      const str = String(left ?? '');
      const pat = String(right ?? '')
        .replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
        .replace(/%/g, '.*')
        .replace(/_/g, '.');
      return new RegExp(`^${pat}$`).test(str);
    }
    case '+':
      return Number(left) + Number(right);
    case '-':
      return Number(left) - Number(right);
    case 'AND':
      return Boolean(left) && Boolean(right);
    case 'OR':
      return Boolean(left) || Boolean(right);
    default:
      throw new Error(`Unsupported operator ${expression.operator}`);
  }
}

function containsAggregate(expression: Expression): boolean {
  if (expression.kind === 'call')
    return ['COUNT', 'SUM', 'AVG', 'MIN', 'MAX'].includes(expression.name.toUpperCase());
  if (expression.kind === 'isNull') return containsAggregate(expression.operand);
  return (
    expression.kind === 'binary' &&
    (containsAggregate(expression.left) || containsAggregate(expression.right))
  );
}

export class MiniSqlEngine {
  private tables = new Map<string, TableMeta>();
  private indexTrees = new Map<string, Map<string, BPlusTree<IndexKey, number>>>();
  private mvcc = new MvccStore<Row>();
  private wal = new WriteAheadLog();
  private activeTxId: string | null = null;
  private txCounter = 1;
  private pendingWal: Array<
    | { kind: 'put'; table: string; id: string; value: Row }
    | { kind: 'delete'; table: string; id: string }
  > = [];
  private lastScanStats: ScanStats = { usedIndex: null, scannedRows: 0 };

  getWal(): WriteAheadLog {
    return this.wal;
  }
  getMvcc(): MvccStore<Row> {
    return this.mvcc;
  }
  getIndexStats(table: string, column: string): BTreeStats | undefined {
    return this.indexTrees.get(table)?.get(column)?.stats();
  }
  getIndexEntries(table: string, column: string): readonly (readonly [IndexKey, number])[] {
    return this.indexTrees.get(table)?.get(column)?.range() ?? [];
  }
  listIndexes(table: string): string[] {
    const map = this.indexTrees.get(table);
    return map ? [...map.keys()] : [];
  }
  checkpoint(): { readonly checkpointLsn: number; readonly removedRecords: number } {
    return this.wal.checkpoint();
  }
  exportSnapshot(): string {
    const tables: Record<string, { columns: string[]; rows: Row[]; indexes: string[] }> = {};
    for (const [name, meta] of this.tables) {
      tables[name] = {
        columns: [...meta.columns],
        rows: this.readTxRows(name).map((e) => ({ ...e.row })),
        indexes: this.listIndexes(name),
      };
    }
    return JSON.stringify({ version: 1, tables });
  }
  importSnapshot(json: string): number {
    const parsed = JSON.parse(json) as {
      tables: Record<string, { columns: string[]; rows: Row[]; indexes: string[] }>;
    };
    this.tables.clear();
    this.indexTrees.clear();
    this.mvcc = new MvccStore<Row>();
    this.wal = new WriteAheadLog();
    this.activeTxId = null;
    this.pendingWal = [];
    let total = 0;
    const txId = `snap-${this.txCounter++}`;
    this.mvcc.begin(txId);
    for (const [name, def] of Object.entries(parsed.tables)) {
      let nextRowId = 1;
      for (const row of def.rows) {
        const id = nextRowId++;
        this.mvcc.write(txId, name, String(id), { ...row });
        this.wal.append(txId, { kind: 'put', table: name, id: String(id), value: { ...row } });
        total++;
      }
      this.tables.set(name, { columns: [...def.columns], nextRowId });
      const colMap = new Map<string, BPlusTree<IndexKey, number>>();
      this.indexTrees.set(name, colMap);
      for (const col of def.indexes) colMap.set(col, new BPlusTree<IndexKey, number>(4));
    }
    this.wal.commit(txId);
    this.mvcc.commit(txId);
    for (const name of this.indexTrees.keys()) this.rebuildTableIndexes(name);
    return total;
  }
  getLastScanStats(): ScanStats {
    return { ...this.lastScanStats };
  }

  private withTx<T>(fn: (txId: string) => T): T {
    if (this.activeTxId) return fn(this.activeTxId);
    const txId = `auto-${this.txCounter++}`;
    this.mvcc.begin(txId);
    const autoOps: typeof this.pendingWal = [];
    const savedPending = this.pendingWal;
    this.pendingWal = autoOps;
    try {
      const result = fn(txId);
      for (const op of autoOps) this.wal.append(txId, op);
      if (autoOps.length > 0) this.wal.commit(txId);
      this.mvcc.commit(txId);
      return result;
    } catch (error) {
      this.mvcc.rollback(txId);
      throw error;
    } finally {
      this.pendingWal = savedPending;
    }
  }

  private readTxRows(table: string, txId?: string): Array<{ id: number; row: Row }> {
    const useTx = txId ?? this.activeTxId;
    if (useTx) {
      return this.mvcc.scan(useTx, table).map((entry) => ({
        id: Number(entry.key),
        row: entry.value,
      }));
    }
    const reader = `read-${this.txCounter++}`;
    this.mvcc.begin(reader);
    try {
      return this.mvcc.scan(reader, table).map((entry) => ({
        id: Number(entry.key),
        row: entry.value,
      }));
    } finally {
      this.mvcc.rollback(reader);
    }
  }

  private rebuildTableIndexes(table: string): void {
    const cols = this.indexTrees.get(table);
    if (!cols) return;
    const rows = this.readTxRows(table);
    for (const column of cols.keys()) {
      const tree = new BPlusTree<IndexKey, number>(4);
      for (const entry of rows) {
        const key = entry.row[column];
        if (key !== undefined && isIndexKey(key)) tree.set(key, entry.id);
      }
      cols.set(column, tree);
    }
  }

  recoverFromWal(clearInMemory = true): number {
    if (clearInMemory) {
      this.mvcc = new MvccStore<Row>();
      this.activeTxId = null;
      this.pendingWal = [];
    }
    const recovered = this.wal.recover();
    let totalRows = 0;
    const txId = `recover-${this.txCounter++}`;
    this.mvcc.begin(txId);
    for (const [tableName, rowMap] of recovered) {
      let maxId = 0;
      const existing = this.tables.get(tableName);
      for (const [idStr, rawRow] of rowMap) {
        const rowId = Number(idStr);
        if (Number.isFinite(rowId) && rowId > maxId) maxId = rowId;
        const row = { ...(rawRow as Row) };
        this.mvcc.write(txId, tableName, idStr, row);
        totalRows++;
      }
      if (!existing) {
        const firstRow = rowMap.values().next().value as Row | undefined;
        this.tables.set(tableName, {
          columns: firstRow ? Object.keys(firstRow) : [],
          nextRowId: maxId + 1,
        });
      } else {
        existing.nextRowId = Math.max(existing.nextRowId, maxId + 1);
      }
    }
    this.mvcc.commit(txId);
    for (const tableName of this.indexTrees.keys()) this.rebuildTableIndexes(tableName);
    return totalRows;
  }

  execute(sql: string): QueryResult {
    return this.run(parseSql(sql));
  }

  private tempTables = new Map<string, { columns: string[]; rows: Row[] }>();

  private indexedColsSet(table: string): Set<string> {
    const map = this.indexTrees.get(table);
    return map ? new Set(map.keys()) : new Set();
  }

  private tableMeta(name: string): TableMeta {
    const meta = this.tables.get(name);
    if (!meta) throw new Error(`Unknown table ${name}`);
    return meta;
  }

  private indexRemove(table: string, row: Row, rowId: number): void {
    const cols = this.indexTrees.get(table);
    if (!cols) return;
    for (const [col, tree] of cols) {
      const val = row[col];
      if (val === undefined || !isIndexKey(val)) continue;
      const existing = tree.get(val).filter((id) => id !== rowId);
      tree.delete(val);
      for (const id of existing) tree.set(val, id);
    }
  }

  private indexInsert(table: string, row: Row, rowId: number): void {
    const cols = this.indexTrees.get(table);
    if (!cols) return;
    for (const [col, tree] of cols) {
      const val = row[col];
      if (val !== undefined && isIndexKey(val)) tree.set(val, rowId);
    }
  }

  private run(statement: Statement): QueryResult {
    if (statement.type === 'begin') {
      if (this.activeTxId) throw new Error('Transaction already active');
      const txId = `tx-${this.txCounter++}`;
      this.mvcc.begin(txId);
      this.activeTxId = txId;
      this.pendingWal = [];
      return { columns: [], rows: [], message: 'Transaction started' };
    }
    if (statement.type === 'rollback') {
      if (!this.activeTxId) throw new Error('No active transaction');
      this.mvcc.rollback(this.activeTxId);
      this.activeTxId = null;
      this.pendingWal = [];
      for (const tableName of this.indexTrees.keys()) this.rebuildTableIndexes(tableName);
      return { columns: [], rows: [], message: 'Rolled back' };
    }
    if (statement.type === 'commit') {
      if (!this.activeTxId) throw new Error('No active transaction');
      const txId = this.activeTxId;
      for (const op of this.pendingWal) this.wal.append(txId, op);
      if (this.pendingWal.length > 0) this.wal.commit(txId);
      this.mvcc.commit(txId);
      this.activeTxId = null;
      this.pendingWal = [];
      return { columns: [], rows: [], message: 'Committed' };
    }
    if (statement.type === 'createTable') {
      if (this.tables.has(statement.table)) throw new Error(`Table ${statement.table} exists`);
      this.tables.set(statement.table, {
        columns: statement.columns.map((column) => column.name),
        nextRowId: 1,
      });
      return { columns: [], rows: [], message: `Created table ${statement.table}` };
    }
    if (statement.type === 'createIndex') {
      const meta = this.tableMeta(statement.table);
      if (statement.columns.some((column) => !meta.columns.includes(column)))
        throw new Error('Unknown index column');
      let colMap = this.indexTrees.get(statement.table);
      if (!colMap) {
        colMap = new Map();
        this.indexTrees.set(statement.table, colMap);
      }
      const rows = this.readTxRows(statement.table);
      for (const col of statement.columns) {
        const tree = new BPlusTree<IndexKey, number>(4);
        for (const entry of rows) {
          const val = entry.row[col];
          if (val !== undefined && isIndexKey(val)) tree.set(val, entry.id);
        }
        colMap.set(col, tree);
      }
      return { columns: [], rows: [], message: `Created index ${statement.name}` };
    }
    if (statement.type === 'insert') {
      const meta = this.tableMeta(statement.table);
      const columns = statement.columns.length ? statement.columns : meta.columns;
      if (
        statement.values.length !== columns.length ||
        columns.some((column) => !meta.columns.includes(column))
      )
        throw new Error('Invalid insert column/value list');
      const row: Row = {};
      columns.forEach((column, index) => {
        const expression = statement.values[index]!;
        if (expression.kind !== 'literal') throw new Error('INSERT values must be literals');
        row[column] = expression.value;
      });
      const rowId = meta.nextRowId++;
      this.withTx((txId) => {
        this.mvcc.write(txId, statement.table, String(rowId), row);
        this.pendingWal.push({ kind: 'put', table: statement.table, id: String(rowId), value: row });
        this.indexInsert(statement.table, row, rowId);
      });
      return { columns: [], rows: [], message: '1 row inserted' };
    }
    if (statement.type === 'update') {
      const meta = this.tableMeta(statement.table);
      let count = 0;
      this.withTx((txId) => {
        const indexed = this.tryIndexLookup(statement.table, statement.where);
        const rows = indexed ? indexed.entries : this.readTxRows(statement.table, txId);
        this.lastScanStats = {
          usedIndex: indexed ? indexed.indexCol : null,
          scannedRows: rows.length,
        };
        const filterExpr = indexed ? indexed.residualWhere : statement.where;
        for (const entry of rows) {
          if (!filterExpr || Boolean(evaluate(filterExpr, entry.row))) {
            const updated: Row = { ...entry.row };
            for (const assignment of statement.assignments) {
              if (!meta.columns.includes(assignment.column))
                throw new Error(`Unknown column ${assignment.column}`);
              updated[assignment.column] = evaluate(assignment.value, updated);
            }
            this.indexRemove(statement.table, entry.row, entry.id);
            this.mvcc.write(txId, statement.table, String(entry.id), updated);
            this.pendingWal.push({
              kind: 'put',
              table: statement.table,
              id: String(entry.id),
              value: updated,
            });
            this.indexInsert(statement.table, updated, entry.id);
            count++;
          }
        }
      });
      return { columns: [], rows: [], message: `${count} row(s) updated` };
    }
    if (statement.type === 'delete') {
      this.tableMeta(statement.table);
      let deleted = 0;
      this.withTx((txId) => {
        const indexed = this.tryIndexLookup(statement.table, statement.where);
        const rows = indexed ? indexed.entries : this.readTxRows(statement.table, txId);
        this.lastScanStats = {
          usedIndex: indexed ? indexed.indexCol : null,
          scannedRows: rows.length,
        };
        const filterExpr = indexed ? indexed.residualWhere : statement.where;
        for (const entry of rows) {
          if (!filterExpr || Boolean(evaluate(filterExpr, entry.row))) {
            this.mvcc.write(txId, statement.table, String(entry.id), null);
            this.pendingWal.push({
              kind: 'delete',
              table: statement.table,
              id: String(entry.id),
            });
            this.indexRemove(statement.table, entry.row, entry.id);
            deleted++;
          }
        }
      });
      return { columns: [], rows: [], message: `${deleted} row(s) deleted` };
    }
    if (statement.type === 'explain') {
      const select = statement.statement.type === 'select' ? statement.statement : undefined;
      const tableName = select?.from ?? '';
      const rowCount = select ? this.readTableRows(tableName).length : 0;
      const plan = planQuery(statement.statement, rowCount, this.indexedColsSet(tableName));
      if (!statement.analyze || !select)
        return { columns: [], rows: [], message: 'Query plan', plan };
      const metrics: AnalyzeMetric[] = [];
      const t0 = performance.now();
      const result = this.select(select, metrics);
      const elapsedMs = performance.now() - t0;
      if (metrics.length === 0) {
        metrics.push({ operator: plan.kind, actualRows: result.rows.length, elapsedMs });
      }
      return {
        columns: result.columns,
        rows: result.rows,
        message: `EXPLAIN ANALYZE · ${result.rows.length} actual row(s) · ${elapsedMs.toFixed(3)} ms`,
        plan,
        analyze: metrics,
      };
    }
    return this.select(statement);
  }

  private readTableRows(name: string): Row[] {
    const tmp = this.tempTables.get(name);
    if (tmp) return tmp.rows;
    this.tableMeta(name);
    return this.readTxRows(name).map((entry) => entry.row);
  }

  private tableColumns(name: string): string[] {
    const tmp = this.tempTables.get(name);
    if (tmp) return tmp.columns;
    return this.tableMeta(name).columns;
  }

  private flattenAnd(expr: Expression): Expression[] {
    if (expr.kind === 'binary' && expr.operator === 'AND') {
      return [...this.flattenAnd(expr.left), ...this.flattenAnd(expr.right)];
    }
    return [expr];
  }

  private tryIndexLookup(
    table: string,
    where: Expression | undefined,
  ): {
    indexCol: string;
    rows: Row[];
    entries: { id: number; row: Row }[];
    residualWhere?: Expression;
  } | null {
    if (!where || this.tempTables.has(table)) return null;
    const cols = this.indexTrees.get(table);
    if (!cols || cols.size === 0) return null;
    const conjuncts = this.flattenAnd(where);

    let chosenCol: string | null = null;
    let eqKey: IndexKey | undefined;
    let minKey: { val: IndexKey; inclusive: boolean } | undefined;
    let maxKey: { val: IndexKey; inclusive: boolean } | undefined;
    const usedIndexes = new Set<number>();

    for (const colName of cols.keys()) {
      let colEq: IndexKey | undefined;
      let colMin: { val: IndexKey; inclusive: boolean } | undefined;
      let colMax: { val: IndexKey; inclusive: boolean } | undefined;
      const colUsed = new Set<number>();
      conjuncts.forEach((c, idx) => {
        if (
          c.kind !== 'binary' ||
          c.left.kind !== 'column' ||
          c.left.name !== colName ||
          c.right.kind !== 'literal' ||
          !isIndexKey(c.right.value)
        )
          return;
        const v = c.right.value;
        if (c.operator === '=') {
          colEq = v;
          colUsed.add(idx);
        } else if (c.operator === '>=' || c.operator === '>') {
          const inc = c.operator === '>=';
          if (!colMin || compare(v, colMin.val) > 0 || (compare(v, colMin.val) === 0 && !inc)) {
            colMin = { val: v, inclusive: inc };
          }
          colUsed.add(idx);
        } else if (c.operator === '<=' || c.operator === '<') {
          const inc = c.operator === '<=';
          if (!colMax || compare(v, colMax.val) < 0 || (compare(v, colMax.val) === 0 && !inc)) {
            colMax = { val: v, inclusive: inc };
          }
          colUsed.add(idx);
        }
      });
      if (colUsed.size === 0) continue;
      if (colEq !== undefined || chosenCol === null) {
        chosenCol = colName;
        eqKey = colEq;
        minKey = colMin;
        maxKey = colMax;
        usedIndexes.clear();
        colUsed.forEach((i) => usedIndexes.add(i));
        if (colEq !== undefined) break;
      }
    }

    if (!chosenCol) return null;
    const tree = cols.get(chosenCol)!;
    let ids: number[];
    if (eqKey !== undefined) {
      ids = [...tree.get(eqKey)];
    } else {
      ids = tree
        .range(minKey?.val, maxKey?.val)
        .filter(([k]) => {
          if (minKey && (minKey.inclusive ? compare(k, minKey.val) < 0 : compare(k, minKey.val) <= 0))
            return false;
          if (maxKey && (maxKey.inclusive ? compare(k, maxKey.val) > 0 : compare(k, maxKey.val) >= 0))
            return false;
          return true;
        })
        .map(([, id]) => id);
    }
    const uniqueIds = [...new Set(ids)];
    const rows: Row[] = [];
    const entries: { id: number; row: Row }[] = [];
    const useTx = this.activeTxId;
    const tx = useTx ?? `idx-${this.txCounter++}`;
    if (!useTx) this.mvcc.begin(tx);
    try {
      for (const id of uniqueIds) {
        const row = this.mvcc.read(tx, table, String(id));
        if (row !== null) {
          rows.push(row);
          entries.push({ id, row });
        }
      }
    } finally {
      if (!useTx) this.mvcc.rollback(tx);
    }
    const remaining = conjuncts.filter((_, idx) => !usedIndexes.has(idx));
    const residualWhere =
      remaining.length === 0
        ? undefined
        : remaining.slice(1).reduce<Expression>(
            (acc, next) => ({
              kind: 'binary',
              operator: 'AND',
              left: acc,
              right: next,
            }),
            remaining[0]!,
          );
    return { indexCol: chosenCol, rows, entries, residualWhere };
  }

  private select(
    statement: Extract<Statement, { type: 'select' }>,
    metrics?: AnalyzeMetric[],
  ): QueryResult {
    const temporary: string[] = [];
    for (const cte of statement.ctes ?? []) {
      const result = this.select(cte.query);
      this.tempTables.set(cte.name, {
        columns: [...result.columns],
        rows: result.rows.map((row) => ({ ...row })),
      });
      temporary.push(cte.name);
    }
    try {
      return this.selectRows(statement, metrics);
    } finally {
      for (const name of temporary) this.tempTables.delete(name);
    }
  }

  private selectRows(
    statement: Extract<Statement, { type: 'select' }>,
    metrics?: AnalyzeMetric[],
  ): QueryResult {
    const tScan = performance.now();
    const indexed = this.tryIndexLookup(statement.from, statement.where);
    const sourceRows = indexed ? indexed.rows : this.readTableRows(statement.from);
    this.lastScanStats = {
      usedIndex: indexed ? indexed.indexCol : null,
      scannedRows: sourceRows.length,
    };
    let rows = sourceRows.map((row) => ({
      ...row,
      ...Object.fromEntries(
        Object.entries(row).map(([key, value]) => [`${statement.from}.${key}`, value]),
      ),
    }));
    metrics?.push({
      operator: indexed ? `Index Scan (${indexed.indexCol})` : 'Seq Scan',
      actualRows: rows.length,
      elapsedMs: performance.now() - tScan,
    });
    if (statement.join) {
      const tJoin = performance.now();
      const other = this.readTableRows(statement.join.table);
      const joinTable = statement.join.table;
      const hashBuckets = new Map<SqlValue, Row[]>();
      const qualRight = (r: Row): Row =>
        Object.fromEntries(
          Object.entries(r).flatMap(([key, value]) => [
            [key, value],
            [`${joinTable}.${key}`, value],
          ]),
        );
      for (const right of other) {
        const q = qualRight(right);
        const key = evaluate(statement.join.right, q);
        const bucket = hashBuckets.get(key);
        if (bucket) bucket.push(q);
        else hashBuckets.set(key, [q]);
      }
      const isLeft = statement.join.joinType === 'LEFT';
      const rightCols = this.tableColumns(joinTable);
      const nullRight: Row = Object.fromEntries(
        rightCols.flatMap((col) => [
          [col, null],
          [`${joinTable}.${col}`, null],
        ]),
      );
      const joined: Row[] = [];
      for (const left of rows) {
        const probeKey = evaluate(statement.join.left, left);
        const matches = hashBuckets.get(probeKey);
        if (!matches || matches.length === 0) {
          if (isLeft) joined.push({ ...nullRight, ...left });
          continue;
        }
        for (const q of matches) joined.push({ ...left, ...q });
      }
      rows = joined;
      metrics?.push({
        operator: isLeft ? 'Hash Left Join' : 'Hash Join',
        actualRows: rows.length,
        elapsedMs: performance.now() - tJoin,
      });
    }
    const postWhere = indexed ? indexed.residualWhere : statement.where;
    if (postWhere) {
      const tFilter = performance.now();
      rows = rows.filter((row) => Boolean(evaluate(postWhere, row)));
      metrics?.push({
        operator: 'Filter',
        actualRows: rows.length,
        elapsedMs: performance.now() - tFilter,
      });
    }
    const tAgg = performance.now();
    const hasAggregate = statement.columns.some((column) => containsAggregate(column));
    let groups: readonly Row[][];
    if (statement.groupBy.length || hasAggregate) {
      const buckets = new Map<string, Row[]>();
      if (!statement.groupBy.length) buckets.set('[]', rows);
      else
        for (const row of rows) {
          const key = JSON.stringify(
            statement.groupBy.map((expression) => evaluate(expression, row)),
          );
          buckets.set(key, [...(buckets.get(key) ?? []), row]);
        }
      groups = [...buckets.values()];
    } else groups = rows.map((row) => [row]);
    const shaped = groups.map((group) => {
      const row = { ...group[0] };
      for (const column of statement.columns)
        if (column.kind === 'call') row[column.name] = evaluate(column, group[0] ?? {}, group);
      return { row, group };
    });
    const having = statement.having
      ? shaped.filter((item) => Boolean(evaluate(statement.having!, item.row, item.group)))
      : shaped;
    if (statement.groupBy.length || hasAggregate) {
      metrics?.push({
        operator: 'Aggregate',
        actualRows: having.length,
        elapsedMs: performance.now() - tAgg,
      });
    }
    const ordered = [...having];
    if (statement.orderBy.length) {
      const tSort = performance.now();
      ordered.sort((a, b) => {
        for (const key of statement.orderBy) {
          const delta = compare(
            evaluate(key.expression, a.row, a.group),
            evaluate(key.expression, b.row, b.group),
          );
          if (delta) return key.direction === 'ASC' ? delta : -delta;
        }
        return 0;
      });
      metrics?.push({
        operator: 'Sort',
        actualRows: ordered.length,
        elapsedMs: performance.now() - tSort,
      });
    }
    const dedupeRows = (list: Row[]): Row[] => {
      if (!statement.distinct) return list;
      const seen = new Set<string>();
      const out: Row[] = [];
      for (const r of list) {
        const k = JSON.stringify(r);
        if (!seen.has(k)) {
          seen.add(k);
          out.push(r);
        }
      }
      return out;
    };
    const tLimit = performance.now();
    if (statement.columns.some((column) => column.kind === 'star')) {
      const projected = dedupeRows(
        ordered.map((item) =>
          Object.fromEntries(Object.entries(item.row).filter(([key]) => !key.includes('.'))),
        ),
      );
      const startIdx = statement.offset ?? 0;
      const endIdx = statement.limit === undefined ? undefined : startIdx + statement.limit;
      const outputRows = projected.slice(startIdx, endIdx);
      if (statement.limit !== undefined || statement.offset !== undefined) {
        metrics?.push({
          operator: 'Limit',
          actualRows: outputRows.length,
          elapsedMs: performance.now() - tLimit,
        });
      }
      const columns = outputRows[0] ? Object.keys(outputRows[0]) : this.tableColumns(statement.from);
      return { columns, rows: outputRows, message: `${outputRows.length} row(s)` };
    }
    const columns = statement.columns.map((column) =>
      column.kind === 'column'
        ? column.name
        : column.kind === 'call'
          ? `${column.name}(${column.args.map((arg) => (arg.kind === 'star' ? '*' : arg.kind === 'column' ? arg.name : '')).join(',')})`
          : column.kind === 'literal'
            ? String(column.value)
            : 'expression',
    );
    const projected = dedupeRows(
      ordered.map((item) =>
        Object.fromEntries(
          statement.columns.map((column, index) => [
            columns[index]!,
            evaluate(column, item.row, item.group),
          ]),
        ),
      ),
    );
    const startIdx = statement.offset ?? 0;
    const endIdx = statement.limit === undefined ? undefined : startIdx + statement.limit;
    const outputRows = projected.slice(startIdx, endIdx);
    if (statement.limit !== undefined || statement.offset !== undefined) {
      metrics?.push({
        operator: 'Limit',
        actualRows: outputRows.length,
        elapsedMs: performance.now() - tLimit,
      });
    }
    return { columns, rows: outputRows, message: `${outputRows.length} row(s)` };
  }
}
