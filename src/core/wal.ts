export type WalOperation =
  | {
      readonly kind: 'put';
      readonly table: string;
      readonly id: string;
      readonly value: Readonly<Record<string, unknown>>;
    }
  | { readonly kind: 'delete'; readonly table: string; readonly id: string }
  | { readonly kind: 'commit' };
export interface WalRecord {
  readonly lsn: number;
  readonly txId: string;
  readonly operation: WalOperation;
  readonly checksum: string;
}
function checksum(value: string): string {
  let hash = 2166136261;
  for (let index = 0; index < value.length; index++) {
    hash ^= value.charCodeAt(index);
    hash = Math.imul(hash, 16777619);
  }
  return (hash >>> 0).toString(16);
}
export class WriteAheadLog {
  private records: WalRecord[] = [];
  private checkpointState = new Map<string, Map<string, Readonly<Record<string, unknown>>>>();
  private checkpointLsn = 0;
  private next = 1;
  append(txId: string, operation: Exclude<WalOperation, { kind: 'commit' }>): WalRecord {
    return this.record(txId, operation);
  }
  private record(txId: string, operation: WalOperation): WalRecord {
    const lsn = this.next++;
    const body = JSON.stringify({ lsn, txId, operation });
    const record = { lsn, txId, operation, checksum: checksum(body) };
    this.records.push(record);
    return record;
  }
  read(): readonly WalRecord[] {
    return this.records.map((record) => ({ ...record }));
  }
  crash(cutAfter = this.records.length): void {
    this.records = this.records.slice(0, Math.max(0, cutAfter));
    this.next = Math.max(
      this.checkpointLsn + 1,
      (this.records.at(-1)?.lsn ?? this.checkpointLsn) + 1,
    );
  }
  corrupt(lsn: number): void {
    const index = this.records.findIndex((record) => record.lsn === lsn);
    if (index >= 0) this.records[index] = { ...this.records[index]!, checksum: 'invalid' };
  }
  private apply(
    database: Map<string, Map<string, Readonly<Record<string, unknown>>>>,
    record: WalRecord,
  ): void {
    if (record.operation.kind === 'commit') return;
    let table = database.get(record.operation.table);
    if (!table) {
      table = new Map();
      database.set(record.operation.table, table);
    }
    if (record.operation.kind === 'put') table.set(record.operation.id, record.operation.value);
    else table.delete(record.operation.id);
  }
  recover(): Map<string, Map<string, Readonly<Record<string, unknown>>>> {
    const database = new Map(
      [...this.checkpointState].map(([name, rows]) => [name, new Map(rows)]),
    );
    const committed = new Set(
      this.records
        .filter((record) => record.operation.kind === 'commit')
        .map((record) => record.txId),
    );
    for (const record of this.records) {
      const body = JSON.stringify({
        lsn: record.lsn,
        txId: record.txId,
        operation: record.operation,
      });
      if (checksum(body) !== record.checksum)
        throw new Error(`WAL checksum mismatch at LSN ${record.lsn}`);
      if (record.lsn > this.checkpointLsn && committed.has(record.txId))
        this.apply(database, record);
    }
    return database;
  }
  checkpoint(): { readonly checkpointLsn: number; readonly removedRecords: number } {
    const state = this.recover();
    const checkpointLsn = this.records.at(-1)?.lsn ?? this.checkpointLsn;
    const before = this.records.length;
    this.checkpointState = state;
    this.checkpointLsn = checkpointLsn;
    this.records = this.records.filter((record) => record.lsn > checkpointLsn);
    return { checkpointLsn, removedRecords: before - this.records.length };
  }
  commit(txId: string): void {
    this.record(txId, { kind: 'commit' });
  }
}
