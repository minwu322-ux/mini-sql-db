import type { Expression, Statement } from './sqlParser';
export interface PlanNode {
  readonly kind:
    'Seq Scan' | 'Index Scan' | 'Hash Join' | 'Nested Loop' | 'Aggregate' | 'Sort' | 'Limit';
  readonly detail: string;
  readonly cost: number;
  readonly children: readonly PlanNode[];
}
export function planQuery(
  statement: Statement,
  rowCount: number,
  indexedColumns: ReadonlySet<string> = new Set(),
): PlanNode {
  if (statement.type === 'explain') return planQuery(statement.statement, rowCount, indexedColumns);
  if (statement.type !== 'select')
    return { kind: 'Seq Scan', detail: 'write statement', cost: 1, children: [] };
  const columnOf = (e: Expression | undefined): string | undefined =>
    e?.kind === 'binary' && e.left.kind === 'column' ? e.left.name : undefined;
  const indexed = columnOf(statement.where);
  let node: PlanNode =
    indexed && indexedColumns.has(indexed)
      ? {
          kind: 'Index Scan',
          detail: `index on ${indexed}`,
          cost: Math.max(1, Math.log2(rowCount + 1)),
          children: [],
        }
      : { kind: 'Seq Scan', detail: `${rowCount} rows`, cost: rowCount, children: [] };
  if (statement.join)
    node = {
      kind: rowCount > 32 ? 'Hash Join' : 'Nested Loop',
      detail: `join ${statement.join.table}`,
      cost: node.cost + (rowCount > 32 ? rowCount : rowCount * rowCount),
      children: [node],
    };
  if (statement.groupBy.length)
    node = {
      kind: 'Aggregate',
      detail: `${statement.groupBy.length} grouping key(s)`,
      cost: node.cost + rowCount,
      children: [node],
    };
  if (statement.orderBy.length)
    node = {
      kind: 'Sort',
      detail: `${statement.orderBy.length} sort key(s)`,
      cost: node.cost + rowCount * Math.log2(rowCount + 1),
      children: [node],
    };
  if (statement.limit !== undefined)
    node = { kind: 'Limit', detail: `${statement.limit} rows`, cost: node.cost, children: [node] };
  return node;
}
