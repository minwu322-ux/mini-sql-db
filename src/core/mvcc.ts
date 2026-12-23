export interface Version<T> {
  readonly value: T | null;
  readonly commit: number;
  readonly txId: string;
}
type Pending<T> = { table: string; key: string; value: T | null };
export class MvccStore<T> {
  private clock = 0;
  private versions = new Map<string, Version<T>[]>();
  private active = new Map<string, { snapshot: number; writes: Map<string, Pending<T>> }>();
  begin(id: string): number {
    if (this.active.has(id)) throw new Error(`Transaction ${id} already active`);
    this.active.set(id, { snapshot: this.clock, writes: new Map() });
    return this.clock;
  }
  private tx(id: string) {
    const t = this.active.get(id);
    if (!t) throw new Error(`No active transaction ${id}`);
    return t;
  }
  private key(table: string, key: string): string {
    return `${table}\0${key}`;
  }
  read(id: string, table: string, key: string): T | null {
    const t = this.tx(id),
      compound = this.key(table, key);
    if (t.writes.has(compound)) return t.writes.get(compound)!.value;
    const versions = this.versions.get(compound) ?? [];
    for (let i = versions.length - 1; i >= 0; i--)
      if (versions[i]!.commit <= t.snapshot) return versions[i]!.value;
    return null;
  }
  scan(id: string, table: string): readonly { key: string; value: T }[] {
    const t = this.tx(id),
      keys = new Set<string>();
    for (const k of this.versions.keys())
      if (k.startsWith(`${table}\0`)) keys.add(k.slice(table.length + 1));
    for (const p of t.writes.values()) if (p.table === table) keys.add(p.key);
    const out: { key: string; value: T }[] = [];
    for (const key of keys) {
      const value = this.read(id, table, key);
      if (value !== null) out.push({ key, value });
    }
    return out;
  }
  write(id: string, table: string, key: string, value: T | null): void {
    const t = this.tx(id);
    t.writes.set(this.key(table, key), { table, key, value });
  }
  commit(id: string): number {
    const t = this.tx(id);
    for (const p of t.writes.values()) {
      const versions = this.versions.get(this.key(p.table, p.key)) ?? [];
      if (versions.some((v) => v.commit > t.snapshot && v.value !== null))
        throw new Error(`Write conflict on ${p.table}.${p.key}`);
    }
    const stamp = ++this.clock;
    for (const [k, p] of t.writes) {
      let versions = this.versions.get(k);
      if (!versions) {
        versions = [];
        this.versions.set(k, versions);
      }
      versions.push({ value: p.value, commit: stamp, txId: id });
    }
    this.active.delete(id);
    return stamp;
  }
  rollback(id: string): void {
    this.tx(id);
    this.active.delete(id);
  }
  get timestamp(): number {
    return this.clock;
  }
}
