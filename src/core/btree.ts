export type IndexKey = string | number;
type Leaf<K, V> = { leaf: true; keys: K[]; values: V[][]; next?: Leaf<K, V> };
type Branch<K, V> = { leaf: false; keys: K[]; children: Node<K, V>[] };
type Node<K, V> = Leaf<K, V> | Branch<K, V>;
export interface BTreeStats {
  readonly height: number;
  readonly nodes: number;
  readonly entries: number;
}
export class BPlusTree<K extends IndexKey, V> {
  private root: Node<K, V> = { leaf: true, keys: [], values: [] };
  private count = 0;
  constructor(
    readonly order = 4,
    private readonly compare: (a: K, b: K) => number = (a, b) => (a < b ? -1 : a > b ? 1 : 0),
  ) {
    if (!Number.isInteger(order) || order < 3) throw new RangeError('order must be integer >= 3');
  }
  private leaf(key: K): Leaf<K, V> {
    let node = this.root;
    while (!node.leaf) {
      let index = 0;
      while (index < node.keys.length && this.compare(key, node.keys[index]!) >= 0) index++;
      node = node.children[index]!;
    }
    return node;
  }
  set(key: K, value: V): void {
    const leaf = this.leaf(key);
    let index = 0;
    while (index < leaf.keys.length && this.compare(leaf.keys[index]!, key) < 0) index++;
    if (index < leaf.keys.length && this.compare(leaf.keys[index]!, key) === 0) {
      leaf!.values[index]!.push(value);
      return;
    }
    leaf.keys.splice(index, 0, key);
    leaf.values.splice(index, 0, [value]);
    this.count++;
    this.rebuild();
  }
  private rebuild(): void {
    const entries = this.entries();
    let level: Node<K, V>[] = [];
    for (let index = 0; index < entries.length; index += this.order - 1) {
      const batch = entries.slice(index, index + this.order - 1);
      level.push({
        leaf: true,
        keys: batch.map((entry) => entry[0]),
        values: batch.map((entry) => entry[1]),
      });
    }
    if (!level.length) level = [{ leaf: true, keys: [], values: [] }];
    const leaves = level as Leaf<K, V>[];
    for (let index = 0; index < leaves.length - 1; index++)
      leaves[index]!.next = leaves[index + 1]!;
    while (level.length > 1) {
      const next: Node<K, V>[] = [];
      for (let index = 0; index < level.length; index += this.order) {
        const children = level.slice(index, index + this.order);
        next.push({
          leaf: false,
          keys: children.slice(1).map((child) => this.min(child)),
          children,
        });
      }
      level = next;
    }
    this.root = level[0]!;
  }
  private min(node: Node<K, V>): K {
    return node.leaf ? node.keys[0]! : this.min(node.children[0]!);
  }
  get(key: K): readonly V[] {
    const leaf = this.leaf(key);
    const index = leaf.keys.findIndex((existing) => this.compare(existing, key) === 0);
    return index < 0 ? [] : [...leaf.values[index]!];
  }
  delete(key: K): boolean {
    const leaf = this.leaf(key);
    const index = leaf.keys.findIndex((existing) => this.compare(existing, key) === 0);
    if (index < 0) return false;
    leaf.keys.splice(index, 1);
    leaf.values.splice(index, 1);
    this.count--;
    this.rebuild();
    return true;
  }
  range(min?: K, max?: K): readonly (readonly [K, V])[] {
    const output: [K, V][] = [];
    let leaf: Leaf<K, V> | undefined = this.leftmost();
    while (leaf) {
      const current: Leaf<K, V> = leaf;
      for (let index = 0; index < current.keys.length; index++) {
        const key = current.keys[index]!;
        if (
          (min === undefined || this.compare(key, min) >= 0) &&
          (max === undefined || this.compare(key, max) <= 0)
        )
          for (const value of current.values[index]!) output.push([key, value]);
      }
      leaf = current.next;
    }
    return output;
  }
  private leftmost(): Leaf<K, V> {
    let node = this.root;
    while (!node.leaf) node = node.children[0]!;
    return node;
  }
  private entries(): [K, V[]][] {
    const output: [K, V[]][] = [];
    let leaf: Leaf<K, V> | undefined = this.leftmost();
    while (leaf) {
      const current: Leaf<K, V> = leaf;
      current.keys.forEach((key, index) => output.push([key, current.values[index]!]));
      leaf = current.next;
    }
    return output;
  }
  stats(): BTreeStats {
    let nodes = 0;
    const visit = (node: Node<K, V>): void => {
      nodes++;
      if (!node.leaf) node.children.forEach(visit);
    };
    visit(this.root);
    let height = 1;
    let node = this.root;
    while (!node.leaf) {
      height++;
      node = node.children[0]!;
    }
    return { height, nodes, entries: this.count };
  }
  validate(): boolean {
    const entries = this.entries();
    for (let index = 1; index < entries.length; index++)
      if (this.compare(entries[index - 1]![0], entries[index]![0]) >= 0) return false;
    return entries.length === this.count && this.stats().height > 0;
  }
}
