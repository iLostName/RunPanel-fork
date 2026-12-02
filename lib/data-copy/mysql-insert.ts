/**
 * A MySQL or MariaDB dump, anonymised on its way through.
 *
 * mysqldump writes a table's rows as `INSERT INTO \`t\` (\`a\`, \`b\`) VALUES
 * (…),(…);` — one statement per line, the column list because the copy asks
 * for `--complete-insert`, strings in single quotes with backslash escapes,
 * binary columns as `0x…` because it asks for `--hex-blob`, NULL as `NULL`
 * and numbers bare. Only the rows of a table with rules are taken apart and
 * written again; everything else goes through byte for byte. Every INSERT is
 * read to the end all the same, to count its rows.
 *
 * As for PostgreSQL, an INSERT counts only where a statement can start: not
 * inside a comment — a trigger's body sits in a `/*!50003 … *\/` — nor inside
 * a routine, whose body runs to a `DELIMITER` of its own. Anything that does
 * not read as a row stops the copy.
 *
 * And the `DEFINER=` clauses go: they name accounts of production's server,
 * which the destination has no reason to have. `SQL SECURITY DEFINER` stays,
 * and the objects belong to the account that restores them.
 *
 * Imports only its siblings, which have none: the unit suite loads it through
 * its own resolver.
 */

import { fakeValue, type Keyed } from "./fake";
import { DumpFormatError, LineSplitter, bytesEqual, concatBytes, fromUtf8, startsWithAscii, utf8, type LineVerdict } from "./lines";
import { newStats, tableCount, type ColumnPlan, type RemovePlan, type TablePlan, type TransformStats } from "./plan";
import { tableKey } from "./rules";

const QUOTE = 0x27;
const DQUOTE = 0x22;
const BACKTICK = 0x60;
const BACKSLASH = 0x5c;
const COMMA = 0x2c;
const OPEN = 0x28;
const CLOSE = 0x29;
const SEMICOLON = 0x3b;
const NULL_TOKEN = utf8("NULL");

function space(b: number): boolean {
  return b === 0x20 || b === 0x09 || b === 0x0d;
}

// --- values ---------------------------------------------------------------------------------------

/** The end of a quoted string that opens at `at`: backslash escapes and doubled quotes. */
function stringEnd(buf: Uint8Array, at: number, end: number): number {
  const quote = buf[at];
  for (let i = at + 1; i < end; i++) {
    const b = buf[i];
    if (b === BACKSLASH) {
      i++;
      continue;
    }
    if (b === quote) {
      if (i + 1 < end && buf[i + 1] === quote) {
        i++;
        continue;
      }
      return i + 1;
    }
  }
  throw new DumpFormatError("Una stringa del dump non si chiude sulla sua riga: il dump non è come me lo aspetto.");
}

export interface ValueToken {
  start: number;
  end: number;
  /** Where the quoted part starts, for a string (after any introducer); -1 for a bare value. */
  quoted: number;
}

/** One value of a row, from `at`: a string (with an introducer or a prefix), or a bare word. */
export function readValue(buf: Uint8Array, at: number, end: number): ValueToken {
  let i = at;
  while (i < end && space(buf[i])) i++;
  const start = i;
  const b = buf[i];
  if (b === QUOTE || b === DQUOTE) return { start, end: stringEnd(buf, i, end), quoted: i };
  // X'..', B'..', N'..'
  if ((b === 0x58 || b === 0x78 || b === 0x42 || b === 0x62 || b === 0x4e || b === 0x6e) && buf[i + 1] === QUOTE) {
    return { start, end: stringEnd(buf, i + 1, end), quoted: i + 1 };
  }
  // `_binary '…'`, `_utf8mb4'…'`: a charset introducer in front of a string.
  if (b === 0x5f) {
    let j = i + 1;
    while (j < end && /[A-Za-z0-9_]/.test(String.fromCharCode(buf[j]))) j++;
    let k = j;
    while (k < end && space(buf[k])) k++;
    if (buf[k] === QUOTE) return { start, end: stringEnd(buf, k, end), quoted: k };
    i = j;
  }
  while (i < end && buf[i] !== COMMA && buf[i] !== CLOSE) {
    if (buf[i] === QUOTE || buf[i] === OPEN) {
      throw new DumpFormatError("Un valore del dump non è né una stringa né un numero: il dump non è come me lo aspetto.");
    }
    i++;
  }
  let stop = i;
  while (stop > start && space(buf[stop - 1])) stop--;
  if (stop === start) throw new DumpFormatError("Una riga del dump ha un valore vuoto: il dump non è come me lo aspetto.");
  return { start, end: stop, quoted: -1 };
}

function isNullToken(buf: Uint8Array, token: ValueToken): boolean {
  return token.quoted < 0 && bytesEqual(buf, token.start, token.end, NULL_TOKEN);
}

/** What a value stands for: a string's bytes with its escapes undone, a bare value as written. */
export function decodeValue(buf: Uint8Array, token: ValueToken): Uint8Array {
  if (token.quoted < 0) return buf.slice(token.start, token.end);
  const quote = buf[token.quoted];
  const out: number[] = [];
  for (let i = token.quoted + 1; i < token.end - 1; i++) {
    const b = buf[i];
    if (b === quote && buf[i + 1] === quote) {
      out.push(quote);
      i++;
      continue;
    }
    if (b !== BACKSLASH) {
      out.push(b);
      continue;
    }
    const c = buf[++i];
    switch (c) {
      case 0x30: out.push(0x00); break; // \0
      case 0x62: out.push(0x08); break; // \b
      case 0x6e: out.push(0x0a); break; // \n
      case 0x72: out.push(0x0d); break; // \r
      case 0x74: out.push(0x09); break; // \t
      case 0x5a: out.push(0x1a); break; // \Z
      case 0x25: // \% and \_ keep their backslash in MySQL
      case 0x5f:
        out.push(BACKSLASH, c);
        break;
      default:
        out.push(c);
    }
  }
  return Uint8Array.from(out);
}

/** A string literal for MySQL, escaped the way mysqldump escapes its own. */
export function encodeString(value: Uint8Array): Uint8Array {
  const out: number[] = [QUOTE];
  for (const b of value) {
    switch (b) {
      case 0x00: out.push(BACKSLASH, 0x30); break;
      case 0x0a: out.push(BACKSLASH, 0x6e); break;
      case 0x0d: out.push(BACKSLASH, 0x72); break;
      case 0x1a: out.push(BACKSLASH, 0x5a); break;
      case BACKSLASH: out.push(BACKSLASH, BACKSLASH); break;
      case QUOTE: out.push(BACKSLASH, QUOTE); break;
      case DQUOTE: out.push(BACKSLASH, DQUOTE); break;
      default: out.push(b);
    }
  }
  out.push(QUOTE);
  return Uint8Array.from(out);
}

const NUMBER = /^-?(?:\d+(?:\.\d*)?|\.\d+)(?:[eE][+-]?\d+)?$/;

/** What a rule writes in place of a value that is not NULL. */
export function mysqlReplacement(plan: ColumnPlan, value: Uint8Array, keyed: Keyed): Uint8Array {
  switch (plan.action) {
    case "null":
      return NULL_TOKEN;
    case "fixed": {
      const text = plan.fixedText ?? "";
      // A number for a number column, as mysqldump writes one; a string otherwise.
      if (plan.kind === "number" && NUMBER.test(text.trim())) return utf8(text.trim());
      return encodeString(plan.fixed ?? new Uint8Array(0));
    }
    default:
      return encodeString(utf8(fakeValue(plan.action, keyed(value), plan.maxLength)));
  }
}

// --- the INSERT ------------------------------------------------------------------------------------

/** A backticked name or a bare one; the position after it. */
function readName(buf: Uint8Array, at: number, end: number): { name: string; next: number } | null {
  if (buf[at] === BACKTICK) {
    const parts: number[] = [];
    for (let i = at + 1; i < end; i++) {
      if (buf[i] === BACKTICK) {
        if (buf[i + 1] === BACKTICK) {
          parts.push(BACKTICK);
          i++;
          continue;
        }
        return { name: fromUtf8(Uint8Array.from(parts)), next: i + 1 };
      }
      parts.push(buf[i]);
    }
    return null;
  }
  let i = at;
  while (i < end && /[A-Za-z0-9_$]/.test(String.fromCharCode(buf[i]))) i++;
  return i > at ? { name: fromUtf8(buf, at, i), next: i } : null;
}

function skipSpaces(buf: Uint8Array, at: number, end: number): number {
  while (at < end && space(buf[at])) at++;
  return at;
}

export interface InsertHeader {
  table: string;
  columns: string[] | null;
  /** Where the first row's `(` is. */
  values: number;
}

/** `INSERT INTO \`t\` (\`a\`, \`b\`) VALUES ` from `start`, or null. */
export function parseInsertHeader(buf: Uint8Array, start: number, end: number): InsertHeader | null {
  if (!startsWithAscii(buf, start, end, "INSERT INTO ")) return null;
  let at = skipSpaces(buf, start + 12, end);
  const table = readName(buf, at, end);
  if (!table) return null;
  at = skipSpaces(buf, table.next, end);
  let columns: string[] | null = null;
  if (buf[at] === OPEN) {
    columns = [];
    at++;
    for (;;) {
      at = skipSpaces(buf, at, end);
      const column = readName(buf, at, end);
      if (!column) return null;
      columns.push(column.name);
      at = skipSpaces(buf, column.next, end);
      if (buf[at] === COMMA) {
        at++;
        continue;
      }
      if (buf[at] === CLOSE) {
        at = skipSpaces(buf, at + 1, end);
        break;
      }
      return null;
    }
  }
  if (!startsWithAscii(buf, at, end, "VALUES")) return null;
  at = skipSpaces(buf, at + 6, end);
  return buf[at] === OPEN ? { table: table.name, columns, values: at } : null;
}

// --- the statements around ---------------------------------------------------------------------------

/** Where the reader is between lines: in a comment, in a string, inside a statement, and with which delimiter. */
export interface MysqlLexState {
  block: boolean;
  quote: number;
  open: boolean;
  delimiter: Uint8Array;
}

export function newMysqlLex(): MysqlLexState {
  return { block: false, quote: 0, open: false, delimiter: utf8(";") };
}

/** Follow one line that is not a row, so that the next statement is known when it starts. */
export function scanMysqlLine(st: MysqlLexState, buf: Uint8Array, start: number, end: number): void {
  let i = start;
  while (i < end) {
    const c = buf[i];
    if (st.block) {
      if (c === 0x2a && i + 1 < end && buf[i + 1] === 0x2f) {
        st.block = false;
        i += 2;
        continue;
      }
      i++;
      continue;
    }
    if (st.quote) {
      if (c === BACKSLASH && st.quote !== BACKTICK) {
        i += 2;
        continue;
      }
      if (c === st.quote) {
        if (i + 1 < end && buf[i + 1] === st.quote) {
          i += 2;
          continue;
        }
        st.quote = 0;
      }
      i++;
      continue;
    }
    if (c === 0x23) return; // # to the end of the line
    if (c === 0x2d && i + 1 < end && buf[i + 1] === 0x2d && (i + 2 >= end || buf[i + 2] <= 0x20)) return;
    if (c === 0x2f && i + 1 < end && buf[i + 1] === 0x2a) {
      // A versioned comment, `/*!50003 … */`, is code to the server: it opens a
      // statement. MariaDB's `/*M!…*/` is followed by its own `;` when it is
      // code, and is a client directive when it is not — its sandbox line.
      if (buf[i + 2] === 0x21) st.open = true;
      st.block = true;
      i += 2;
      continue;
    }
    if (st.delimiter.length > 0 && buf[i] === st.delimiter[0] && bytesEqual(buf, i, Math.min(end, i + st.delimiter.length), st.delimiter)) {
      st.open = false;
      i += st.delimiter.length;
      continue;
    }
    if (c === QUOTE || c === DQUOTE || c === BACKTICK) {
      st.quote = c;
      st.open = true;
      i++;
      continue;
    }
    if (!space(c)) st.open = true;
    i++;
  }
}

/** `DEFINER=\`user\`@\`host\``, with what follows it up to the next word. */
const DEFINER = /DEFINER\s*=\s*(?:`(?:[^`]|``)*`|'(?:[^'\\]|\\.)*'|[^\s@*/]+)\s*@\s*(?:`(?:[^`]|``)*`|'(?:[^'\\]|\\.)*'|[^\s*/]+)\s*/g;
const strict = new TextDecoder("utf-8", { fatal: true });

/** A line of schema without its DEFINER clauses, or null when it has none (or is not text). */
export function withoutDefiner(buf: Uint8Array, start: number, end: number): Uint8Array | null {
  let found = false;
  for (let i = start; i + 8 <= end; i++) {
    if (buf[i] === 0x44 && startsWithAscii(buf, i, end, "DEFINER")) {
      found = true;
      break;
    }
  }
  if (!found) return null;
  let text: string;
  try {
    text = strict.decode(buf.subarray(start, end));
  } catch {
    return null;
  }
  const next = text.replace(DEFINER, "");
  return next === text ? null : utf8(next);
}

// --- the transformer --------------------------------------------------------------------------------

export class MysqlInsertTransformer {
  readonly stats: TransformStats;
  private readonly plans: Map<string, TablePlan>;
  private readonly keyed: Keyed;
  private readonly splitter: LineSplitter;
  private readonly lex: MysqlLexState = newMysqlLex();

  constructor(plans: Map<string, TablePlan>, keyed: Keyed, ruleCount: number) {
    this.plans = plans;
    this.keyed = keyed;
    this.stats = newStats(ruleCount);
    this.splitter = new LineSplitter((buf, start, end) => this.line(buf, start, end));
  }

  push(chunk: Uint8Array): Uint8Array[] {
    return this.splitter.push(chunk);
  }

  /**
   * The last line; and a dump that ends inside a comment, a string or a
   * statement stops the copy: the reader lost its place somewhere, and rows
   * it took for something else may have gone through as they were.
   */
  end(): Uint8Array[] {
    const out = this.splitter.end();
    if (this.lex.block || this.lex.quote || this.lex.open) {
      throw new DumpFormatError("Il dump finisce a metà di un'istruzione: non so dove cominciano le righe, e la copia si ferma.");
    }
    return out;
  }

  private line(buf: Uint8Array, start: number, end: number): LineVerdict {
    const st = this.lex;
    const atStatement = !st.block && !st.quote && !st.open;
    if (atStatement && startsWithAscii(buf, start, end, "INSERT INTO ")) return this.insert(buf, start, end);
    if (atStatement && startsWithAscii(buf, start, end, "DELIMITER ")) {
      const delimiter = fromUtf8(buf, start + 10, end).trim();
      if (!delimiter) throw new DumpFormatError("Il dump cambia il delimitatore senza dire quale.");
      st.delimiter = utf8(delimiter);
      return "pass";
    }
    // The clause is removed before the line is followed: it never opens or closes anything.
    const stripped = withoutDefiner(buf, start, end);
    if (stripped) {
      scanMysqlLine(st, stripped, 0, stripped.length);
      return stripped;
    }
    scanMysqlLine(st, buf, start, end);
    return "pass";
  }

  private insert(buf: Uint8Array, start: number, end: number): LineVerdict {
    const header = parseInsertHeader(buf, start, end);
    if (!header) throw new DumpFormatError("Il dump ha un INSERT che non so leggere.");
    const plan = this.plans.get(tableKey("", header.table)) ?? null;
    const count = tableCount(this.stats, "", header.table);

    if (plan && !header.columns && (plan.columns.size > 0 || plan.removeWhere.length > 0)) {
      throw new DumpFormatError(`Le righe di ${header.table} arrivano senza i nomi delle colonne: serve un dump con --complete-insert.`);
    }
    const width = header.columns?.length ?? -1;
    const columns: [number, ColumnPlan][] = [];
    const conditions: [number, RemovePlan][] = [];
    if (plan && header.columns) {
      header.columns.forEach((name, index) => {
        const column = plan.columns.get(name);
        if (column) columns.push([index, column]);
      });
      for (const condition of plan.removeWhere) {
        const index = header.columns.indexOf(condition.column);
        if (index < 0) throw new DumpFormatError(`La condizione su ${header.table}.${condition.column} nomina una colonna che il dump non ha.`);
        conditions.push([index, condition]);
      }
    }
    const removeAll = plan?.removeAll ?? null;
    const rewrite = removeAll !== null || columns.length > 0 || conditions.length > 0;

    const rows: Uint8Array[] = [];
    let kept = 0;
    let changed = false;
    let at = header.values;
    for (;;) {
      if (buf[at] !== OPEN) throw new DumpFormatError(`Una riga di ${header.table} non comincia con una parentesi.`);
      const rowStart = at;
      const values: ValueToken[] = [];
      at++;
      for (;;) {
        const token = readValue(buf, at, end);
        values.push(token);
        at = skipSpaces(buf, token.end, end);
        if (buf[at] === COMMA) {
          at++;
          continue;
        }
        if (buf[at] === CLOSE) {
          at++;
          break;
        }
        throw new DumpFormatError(`Una riga di ${header.table} non si chiude come dovrebbe.`);
      }
      const rowEnd = at;
      if (width >= 0 && values.length !== width) {
        throw new DumpFormatError(`Una riga di ${header.table} ha ${values.length} valori invece di ${width}: il dump non è come me lo aspetto.`);
      }

      let keep = true;
      if (removeAll !== null) {
        this.stats.rules[removeAll]++;
        keep = false;
      } else {
        for (const [index, condition] of conditions) {
          const token = values[index];
          if (isNullToken(buf, token)) continue;
          const value = decodeValue(buf, token);
          const equal = bytesEqual(value, 0, value.length, condition.value);
          if (condition.op === "=" ? equal : !equal) {
            this.stats.rules[condition.rule]++;
            keep = false;
            break;
          }
        }
      }

      if (!keep) {
        count.removed++;
        changed = true;
      } else {
        count.rows++;
        kept++;
        if (rewrite) {
          const parts: Uint8Array[] = [];
          let from = rowStart;
          for (const [index, column] of columns) {
            const token = values[index];
            if (isNullToken(buf, token)) continue;
            parts.push(buf.subarray(from, token.start), mysqlReplacement(column, decodeValue(buf, token), this.keyed));
            this.stats.rules[column.rule]++;
            from = token.end;
            changed = true;
          }
          parts.push(buf.subarray(from, rowEnd));
          rows.push(parts.length === 1 ? parts[0] : concatBytes(parts));
        }
      }

      at = skipSpaces(buf, at, end);
      if (buf[at] === COMMA) {
        at = skipSpaces(buf, at + 1, end);
        continue;
      }
      if (buf[at] === SEMICOLON) {
        at = skipSpaces(buf, at + 1, end);
        if (at !== end) throw new DumpFormatError(`Dopo le righe di ${header.table} c'è dell'altro sulla stessa riga.`);
        break;
      }
      throw new DumpFormatError(`Le righe di ${header.table} non finiscono con un punto e virgola.`);
    }

    if (!changed) return "pass";
    if (kept === 0) return null;
    const out: Uint8Array[] = [buf.subarray(start, header.values)];
    rows.forEach((row, index) => {
      if (index > 0) out.push(utf8(","));
      out.push(row);
    });
    out.push(utf8(";"));
    return concatBytes(out);
  }
}
