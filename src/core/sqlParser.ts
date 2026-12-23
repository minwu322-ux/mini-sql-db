export type SqlValue = string | number | boolean | null;
export interface Token {
  readonly kind: 'word' | 'number' | 'string' | 'symbol' | 'eof';
  readonly value: string;
  readonly position: number;
}
export type Expression =
  | { readonly kind: 'literal'; readonly value: SqlValue }
  | { readonly kind: 'column'; readonly name: string }
  | {
      readonly kind: 'binary';
      readonly left: Expression;
      readonly operator: string;
      readonly right: Expression;
    }
  | { readonly kind: 'call'; readonly name: string; readonly args: readonly Expression[] }
  | { readonly kind: 'isNull'; readonly operand: Expression; readonly negated: boolean }
  | { readonly kind: 'star' };
export type Statement =
  | {
      readonly type: 'createTable';
      readonly table: string;
      readonly columns: readonly { readonly name: string; readonly dataType: string }[];
    }
  | {
      readonly type: 'createIndex';
      readonly name: string;
      readonly table: string;
      readonly columns: readonly string[];
    }
  | {
      readonly type: 'insert';
      readonly table: string;
      readonly columns: readonly string[];
      readonly values: readonly Expression[];
    }
  | {
      readonly type: 'select';
      readonly distinct?: boolean;
      readonly columns: readonly Expression[];
      readonly from: string;
      readonly ctes?: readonly {
        readonly name: string;
        readonly query: Extract<Statement, { type: 'select' }>;
      }[];
      readonly join?: {
        readonly joinType?: 'INNER' | 'LEFT';
        readonly table: string;
        readonly left: Expression;
        readonly right: Expression;
      };
      readonly where?: Expression;
      readonly groupBy: readonly Expression[];
      readonly having?: Expression;
      readonly orderBy: readonly {
        readonly expression: Expression;
        readonly direction: 'ASC' | 'DESC';
      }[];
      readonly limit?: number;
      readonly offset?: number;
    }
  | {
      readonly type: 'update';
      readonly table: string;
      readonly assignments: readonly { readonly column: string; readonly value: Expression }[];
      readonly where?: Expression;
    }
  | { readonly type: 'delete'; readonly table: string; readonly where?: Expression }
  | { readonly type: 'begin' }
  | { readonly type: 'commit' }
  | { readonly type: 'rollback' }
  | { readonly type: 'explain'; readonly analyze?: boolean; readonly statement: Statement };

export function tokenize(input: string): Token[] {
  const tokens: Token[] = [];
  let i = 0;
  while (i < input.length) {
    const c = input[i]!;
    if (/\s/.test(c)) {
      i++;
      continue;
    }
    const position = i;
    if (c === '-' && input[i + 1] === '-') {
      while (i < input.length && input[i] !== '\n') i++;
      continue;
    }
    if (c === "'") {
      i++;
      let value = '';
      while (i < input.length && input[i] !== "'") {
        if (input[i] === "'" && input[i + 1] === "'") {
          value += "'";
          i += 2;
        } else value += input[i++]!;
      }
      if (input[i] !== "'") throw new SyntaxError(`Unterminated string at ${position}`);
      i++;
      tokens.push({ kind: 'string', value, position });
      continue;
    }
    if (/[0-9]/.test(c)) {
      i++;
      while (/[0-9.]/.test(input[i] ?? '')) i++;
      const value = input.slice(position, i);
      if (!/^\d+(\.\d+)?$/.test(value)) throw new SyntaxError(`Invalid number ${value}`);
      tokens.push({ kind: 'number', value, position });
      continue;
    }
    if (/[A-Za-z_]/.test(c)) {
      i++;
      while (/[\w$]/.test(input[i] ?? '')) i++;
      tokens.push({ kind: 'word', value: input.slice(position, i), position });
      continue;
    }
    const pair = input.slice(i, i + 2);
    if (['<=', '>=', '!=', '<>'].includes(pair)) {
      i += 2;
      tokens.push({ kind: 'symbol', value: pair, position });
      continue;
    }
    if ('(),;*=<>.+-'.includes(c)) {
      i++;
      tokens.push({ kind: 'symbol', value: c, position });
      continue;
    }
    throw new SyntaxError(`Unexpected character ${c} at ${i}`);
  }
  tokens.push({ kind: 'eof', value: '', position: input.length });
  return tokens;
}

class Parser {
  private index = 0;
  constructor(private readonly tokens: readonly Token[]) {}
  private peek(): Token {
    return this.tokens[this.index]!;
  }
  private take(): Token {
    return this.tokens[this.index++]!;
  }
  private is(value: string): boolean {
    return this.peek().value.toUpperCase() === value;
  }
  private eat(value: string): boolean {
    if (this.is(value)) {
      this.take();
      return true;
    }
    return false;
  }
  private need(value: string): void {
    if (!this.eat(value)) throw new SyntaxError(`Expected ${value} at ${this.peek().position}`);
  }
  private word(): string {
    const token = this.take();
    if (token.kind !== 'word') throw new SyntaxError(`Expected identifier at ${token.position}`);
    return token.value;
  }
  private list<T>(parse: () => T): T[] {
    const values = [parse()];
    while (this.eat(',')) values.push(parse());
    return values;
  }
  private atom(): Expression {
    if (this.eat('*')) return { kind: 'star' };
    if (this.eat('(')) {
      const expression = this.expression();
      this.need(')');
      return expression;
    }
    const token = this.take();
    if (token.kind === 'number') return { kind: 'literal', value: Number(token.value) };
    if (token.kind === 'string') return { kind: 'literal', value: token.value };
    if (token.kind !== 'word') throw new SyntaxError(`Expected expression at ${token.position}`);
    const upper = token.value.toUpperCase();
    if (upper === 'NULL') return { kind: 'literal', value: null };
    if (upper === 'TRUE' || upper === 'FALSE') return { kind: 'literal', value: upper === 'TRUE' };
    let name = token.value;
    while (this.eat('.')) name += `.${this.word()}`;
    if (this.eat('(')) {
      const args = this.is(')') ? (this.take(), []) : this.list(() => this.expression());
      if (args.length && this.peek().value === ')') this.take();
      else if (args.length) this.need(')');
      return { kind: 'call', name: name.toUpperCase(), args };
    }
    return { kind: 'column', name };
  }
  private expression(minPrecedence = 0): Expression {
    let left = this.atom();
    const precedence: Readonly<Record<string, number>> = {
      OR: 1,
      AND: 2,
      '=': 3,
      '!=': 3,
      '<>': 3,
      '<': 3,
      '>': 3,
      '<=': 3,
      '>=': 3,
      LIKE: 3,
      '+': 4,
      '-': 4,
    };
    while ((precedence[this.peek().value.toUpperCase()] ?? -1) >= minPrecedence) {
      const operator = this.take().value.toUpperCase();
      const rank = precedence[operator]!;
      left = { kind: 'binary', left, operator, right: this.expression(rank + 1) };
    }
    if (minPrecedence <= 3 && this.eat('IS')) {
      const negated = this.eat('NOT');
      this.need('NULL');
      return { kind: 'isNull', operand: left, negated };
    }
    return left;
  }
  private select(): Statement {
    const ctes: { name: string; query: Extract<Statement, { type: 'select' }> }[] = [];
    if (this.eat('WITH')) {
      do {
        const name = this.word();
        this.need('AS');
        this.need('(');
        this.need('SELECT');
        const query = this.select() as Extract<Statement, { type: 'select' }>;
        this.need(')');
        ctes.push({ name, query });
      } while (this.eat(','));
      this.need('SELECT');
    }
    const distinct = this.eat('DISTINCT');
    const columns = this.list(() => this.expression());
    this.need('FROM');
    const from = this.word();
    let join: Extract<Statement, { type: 'select' }>['join'];
    let joinType: 'INNER' | 'LEFT' | undefined;
    if (this.eat('LEFT')) {
      this.eat('OUTER');
      this.need('JOIN');
      joinType = 'LEFT';
    } else if (this.eat('INNER')) {
      this.need('JOIN');
      joinType = 'INNER';
    } else if (this.eat('JOIN')) {
      joinType = 'INNER';
    }
    if (joinType) {
      const table = this.word();
      this.need('ON');
      const left = this.atom();
      this.need('=');
      join = { joinType, table, left, right: this.expression() };
    }
    let where: Expression | undefined;
    if (this.eat('WHERE')) where = this.expression();
    const groupBy = this.eat('GROUP') ? (this.need('BY'), this.list(() => this.expression())) : [];
    let having: Expression | undefined;
    if (this.eat('HAVING')) having = this.expression();
    const orderBy = this.eat('ORDER')
      ? (this.need('BY'),
        this.list(() => {
          const expression = this.expression();
          const direction: 'ASC' | 'DESC' = this.eat('DESC') ? 'DESC' : (this.eat('ASC'), 'ASC');
          return { expression, direction };
        }))
      : [];
    let limit: number | undefined;
    if (this.eat('LIMIT')) {
      const token = this.take();
      if (token.kind !== 'number' || !Number.isSafeInteger(Number(token.value)))
        throw new SyntaxError('LIMIT must be a non-negative integer');
      limit = Number(token.value);
    }
    let offset: number | undefined;
    if (this.eat('OFFSET')) {
      const token = this.take();
      if (token.kind !== 'number' || !Number.isSafeInteger(Number(token.value)))
        throw new SyntaxError('OFFSET must be a non-negative integer');
      offset = Number(token.value);
    }
    return {
      type: 'select',
      ...(distinct ? { distinct: true } : {}),
      columns,
      from,
      ...(ctes.length ? { ctes } : {}),
      ...(join ? { join } : {}),
      ...(where ? { where } : {}),
      groupBy,
      ...(having ? { having } : {}),
      orderBy,
      ...(limit === undefined ? {} : { limit }),
      ...(offset === undefined ? {} : { offset }),
    };
  }
  parse(): Statement {
    let result: Statement;
    if (this.eat('EXPLAIN')) {
      const analyze = this.eat('ANALYZE');
      result = { type: 'explain', ...(analyze ? { analyze: true } : {}), statement: this.parse() };
    } else if (this.eat('BEGIN')) {
      this.eat('TRANSACTION');
      result = { type: 'begin' };
    } else if (this.eat('COMMIT')) result = { type: 'commit' };
    else if (this.eat('ROLLBACK')) result = { type: 'rollback' };
    else if (this.eat('CREATE')) {
      if (this.eat('TABLE')) {
        const table = this.word();
        this.need('(');
        const columns = this.list(() => ({ name: this.word(), dataType: this.word() }));
        this.need(')');
        result = { type: 'createTable', table, columns };
      } else {
        this.need('INDEX');
        const name = this.word();
        this.need('ON');
        const table = this.word();
        this.need('(');
        const columns = this.list(() => this.word());
        this.need(')');
        result = { type: 'createIndex', name, table, columns };
      }
    } else if (this.eat('INSERT')) {
      this.need('INTO');
      const table = this.word();
      const columns = this.eat('(') ? this.list(() => this.word()) : [];
      if (columns.length) this.need(')');
      this.need('VALUES');
      this.need('(');
      const values = this.list(() => this.expression());
      this.need(')');
      result = { type: 'insert', table, columns, values };
    } else if (this.is('SELECT') || this.is('WITH')) {
      if (this.is('SELECT')) this.take();
      result = this.select();
    } else if (this.eat('UPDATE')) {
      const table = this.word();
      this.need('SET');
      const assignments = this.list(() => {
        const column = this.word();
        this.need('=');
        return { column, value: this.expression() };
      });
      let where: Expression | undefined;
      if (this.eat('WHERE')) where = this.expression();
      result = { type: 'update', table, assignments, ...(where ? { where } : {}) };
    } else if (this.eat('DELETE')) {
      this.need('FROM');
      const table = this.word();
      let where: Expression | undefined;
      if (this.eat('WHERE')) where = this.expression();
      result = { type: 'delete', table, ...(where ? { where } : {}) };
    } else throw new SyntaxError(`Unsupported statement at ${this.peek().position}`);
    this.eat(';');
    if (this.peek().kind !== 'eof') throw new SyntaxError(`Unexpected token ${this.peek().value}`);
    return result;
  }
}
export function parseSql(input: string): Statement {
  return new Parser(tokenize(input)).parse();
}
