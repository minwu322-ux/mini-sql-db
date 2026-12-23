import { parseSql, type Expression, type SqlValue, type Statement } from './sqlParser';
import { planQuery, type PlanNode } from './planner';
export type Row = Record<string, SqlValue>;
export interface QueryResult {
  readonly columns: readonly string[];
  readonly rows: readonly Row[];
  readonly message: string;
  readonly plan?: PlanNode;
  readonly analyze?: readonly {
    readonly operator: string;
    readonly actualRows: number;
    readonly elapsedMs: number;
  }[];
}
type Table = { columns: string[]; rows: Row[] };
function compare(a: SqlValue, b: SqlValue): number {
  if (a === b) return 0;
  if (a === null) return -1;
  if (b === null) return 1;
  return typeof a === 'number' && typeof b === 'number'
    ? a - b
    : String(a).localeCompare(String(b));
}
function evaluate(expression: Expression, row: Row, group?: readonly Row[]): SqlValue {
  if (expression.kind === 'literal') return expression.value;
  if (expression.kind === 'star') return '*';
  if (expression.kind === 'column') return row[expression.name] ?? null;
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
export class MiniSqlEngine {
  private tables = new Map<string, Table>();
  private indexes = new Map<string, Set<string>>();
  private transactionSnapshot?: Map<string, Table>;
  execute(sql: string): QueryResult {
    return this.run(parseSql(sql));
  }
  private run(statement: Statement): QueryResult {
    if (statement.type === 'begin') {
      if (this.transactionSnapshot) throw new Error('Transaction already active');
      this.transactionSnapshot = new Map(
        [...this.tables].map(([key, table]) => [
          key,
          { columns: [...table.columns], rows: table.rows.map((row) => ({ ...row })) },
        ]),
      );
      return { columns: [], rows: [], message: 'Transaction started' };
    }
    if (statement.type === 'rollback') {
      if (!this.transactionSnapshot) throw new Error('No active transaction');
      this.tables = this.transactionSnapshot;
      this.transactionSnapshot = undefined;
      return { columns: [], rows: [], message: 'Rolled back' };
    }
    if (statement.type === 'commit') {
      if (!this.transactionSnapshot) throw new Error('No active transaction');
      this.transactionSnapshot = undefined;
      return { columns: [], rows: [], message: 'Committed' };
    }
    if (statement.type === 'createTable') {
      if (this.tables.has(statement.table)) throw new Error(`Table ${statement.table} exists`);
      this.tables.set(statement.table, {
        columns: statement.columns.map((column) => column.name),
        rows: [],
      });
      return { columns: [], rows: [], message: `Created table ${statement.table}` };
    }
    if (statement.type === 'createIndex') {
      const table = this.table(statement.table);
      if (statement.columns.some((column) => !table.columns.includes(column)))
        throw new Error(`Unknown index column`);
      this.indexes.set(
        statement.table,
        new Set([...(this.indexes.get(statement.table) ?? []), ...statement.columns]),
      );
      return { columns: [], rows: [], message: `Created index ${statement.name}` };
    }
    if (statement.type === 'insert') {
      const table = this.table(statement.table);
      const columns = statement.columns.length ? statement.columns : table.columns;
      if (
        statement.values.length !== columns.length ||
        columns.some((column) => !table.columns.includes(column))
      )
        throw new Error('Invalid insert column/value list');
      const row: Row = {};
      columns.forEach((column, index) => {
        const expression = statement.values[index]!;
        if (expression.kind !== 'literal') throw new Error('INSERT values must be literals');
        row[column] = expression.value;
      });
      table.rows.push(row);
      return { columns: [], rows: [], message: '1 row inserted' };
    }
    if (statement.type === 'update') {
      const table = this.table(statement.table);
      let count = 0;
      for (const row of table.rows)
        if (!statement.where || Boolean(evaluate(statement.where, row))) {
          for (const assignment of statement.assignments) {
            if (!table.columns.includes(assignment.column))
              throw new Error(`Unknown column ${assignment.column}`);
            row[assignment.column] = evaluate(assignment.value, row);
          }
          count++;
        }
      return { columns: [], rows: [], message: `${count} row(s) updated` };
    }
    if (statement.type === 'delete') {
      const table = this.table(statement.table);
      const before = table.rows.length;
      table.rows = table.rows.filter((row) =>
        statement.where ? !Boolean(evaluate(statement.where, row)) : false,
      );
      return { columns: [], rows: [], message: `${before - table.rows.length} row(s) deleted` };
    }
    if (statement.type === 'explain') {
      const select = statement.statement.type === 'select' ? statement.statement : undefined;
      const tableName = select?.from ?? '';
      const plan = planQuery(
        statement.statement,
        this.tables.get(tableName)?.rows.length ?? 0,
        this.indexes.get(tableName) ?? new Set(),
      );
      if (!statement.analyze || !select)
        return { columns: [], rows: [], message: 'Query plan', plan };
      const start = performance.now();
      const result = this.select(select);
      const elapsedMs = performance.now() - start;
      const metrics: NonNullable<QueryResult['analyze']>[number][] = [];
      const visit = (node: PlanNode, isRoot: boolean): void => {
        for (const child of node.children) visit(child, false);
        metrics.push({
          operator: node.kind,
          actualRows: isRoot ? result.rows.length : (this.tables.get(tableName)?.rows.length ?? 0),
          elapsedMs: metrics.length === 0 ? elapsedMs : 0,
        });
      };
      visit(plan, true);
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
  private table(name: string): Table {
    const table = this.tables.get(name);
    if (!table) throw new Error(`Unknown table ${name}`);
    return table;
  }
  private select(statement: Extract<Statement, { type: 'select' }>): QueryResult {
    const temporary: string[] = [];
    for (const cte of statement.ctes ?? []) {
      const result = this.select(cte.query);
      this.tables.set(cte.name, {
        columns: [...result.columns],
        rows: result.rows.map((row) => ({ ...row })),
      });
      temporary.push(cte.name);
    }
    try {
      return this.selectRows(statement);
    } finally {
      for (const name of temporary) this.tables.delete(name);
    }
  }
  private selectRows(statement: Extract<Statement, { type: 'select' }>): QueryResult {
    let rows = this.table(statement.from).rows.map((row) => ({
      ...row,
      ...Object.fromEntries(
        Object.entries(row).map(([key, value]) => [`${statement.from}.${key}`, value]),
      ),
    }));
    if (statement.join) {
      const other = this.table(statement.join.table).rows;
      const joined: Row[] = [];
      for (const left of rows)
        for (const right of other) {
          const qualified = Object.fromEntries(
            Object.entries(right).flatMap(([key, value]) => [
              [key, value],
              [`${statement.join!.table}.${key}`, value],
            ]),
          );
          const row = { ...left, ...qualified };
          if (evaluate(statement.join.left, row) === evaluate(statement.join.right, row))
            joined.push(row);
        }
      rows = joined;
    }
    if (statement.where) rows = rows.filter((row) => Boolean(evaluate(statement.where!, row)));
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
    const ordered = [...having];
    if (statement.orderBy.length)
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
    const limited = statement.limit === undefined ? ordered : ordered.slice(0, statement.limit);
    if (statement.columns.some((column) => column.kind === 'star')) {
      const outputRows = limited.map((item) =>
        Object.fromEntries(Object.entries(item.row).filter(([key]) => !key.includes('.'))),
      );
      const columns = outputRows[0]
        ? Object.keys(outputRows[0])
        : this.table(statement.from).columns;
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
    const outputRows = limited.map((item) =>
      Object.fromEntries(
        statement.columns.map((column, index) => [
          columns[index]!,
          evaluate(column, item.row, item.group),
        ]),
      ),
    );
    return { columns, rows: outputRows, message: `${outputRows.length} row(s)` };
  }
}
function containsAggregate(expression: Expression): boolean {
  if (expression.kind === 'call')
    return ['COUNT', 'SUM', 'AVG', 'MIN', 'MAX'].includes(expression.name.toUpperCase());
  return (
    expression.kind === 'binary' &&
    (containsAggregate(expression.left) || containsAggregate(expression.right))
  );
}
