/**
 * PostgreSQL's plain dump, anonymised on its way through.
 *
 * `pg_dump --format=plain` writes the schema as SQL and every table's rows as
 * a `COPY … FROM stdin;` block: one row per line, columns separated by tabs,
 * `\N` for NULL, and a backslash before every tab, newline, carriage return
 * and backslash inside a value. The block ends at a line that is exactly `\.`.
 * Only the rows of a table with rules are taken apart; everything else goes
 * through byte for byte.
 *
 * Telling a real COPY from text that looks like one — a line inside a comment
 * or a function body that starts with `COPY` — matters more than it seems: a
 * false start would read the following lines as rows, up to the next `\.`,
 * and the real block behind it would go through untouched. So the SQL between
 * the blocks is followed by a small lexer (strings, quoted names, dollar
 * quotes, comments), and a block starts only on a line that begins outside
 * all of them. A row with the wrong number of columns stops the copy.
 *
 * Imports only its siblings, which have none: the unit suite loads it through
 * its own resolver.
 */

import { fakeValue, type Keyed } from "./fake";
import { DumpFormatError, LineSplitter, bytesEqual, concatBytes, fromUtf8, startsWithAscii, utf8, type LineVerdict } from "./lines";
import { newStats, tableCount, type ColumnPlan, type RemovePlan, type TableCount, type TablePlan, type TransformStats } from "./plan";
import { tableKey } from "./rules";

const TAB = 0x09;
const BACKSLASH = 0x5c;
const NULL_FIELD = new Uint8Array([BACKSLASH, 0x4e]); // \N

// --- the header ----------------------------------------------------------------------------

/** One identifier as pg_dump writes it: bare and lowercase, or double-quoted with `""` inside. */
function readIdent(text: string, at: number): { name: string; next: number } | null {
  if (text[at] === '"') {
    let name = "";
    for (let i = at + 1; i < text.length; i++) {
      if (text[i] === '"') {
        if (text[i + 1] === '"') {
          name += '"';
          i++;
          continue;
        }
        return name ? { name, next: i + 1 } : null;
      }
      name += text[i];
    }
    return null;
  }
  const match = /^[a-z_][a-z0-9_$]*/.exec(text.slice(at));
  return match ? { name: match[0], next: at + match[0].length } : null;
}

/** `COPY public.users (id, email) FROM stdin;` — pg_dump's header, and nothing else. */
export function parseCopyHeader(line: string): { schema: string; table: string; columns: string[] } | null {
  if (!line.startsWith("COPY ")) return null;
  const schema = readIdent(line, 5);
  if (!schema || line[schema.next] !== ".") return null;
  const table = readIdent(line, schema.next + 1);
  if (!table || line[table.next] !== " ") return null;
  let at = table.next + 1;
  const columns: string[] = [];
  if (line[at] === "(") {
    at++;
    for (;;) {
      const column = readIdent(line, at);
      if (!column) return null;
      columns.push(column.name);
      at = column.next;
      if (line.startsWith(", ", at)) {
        at += 2;
        continue;
      }
      if (line[at] === ")") {
        at++;
        break;
      }
      return null;
    }
  }
  return line.slice(at) === " FROM stdin;" ? { schema: schema.name, table: table.name, columns } : null;
}

// --- one value --------------------------------------------------------------------------------

function isNullField(buf: Uint8Array, start: number, end: number): boolean {
  return end - start === 2 && buf[start] === BACKSLASH && buf[start + 1] === 0x4e;
}

const OCTAL = (b: number) => b >= 0x30 && b <= 0x37;
function hexValue(b: number): number {
  if (b >= 0x30 && b <= 0x39) return b - 0x30;
  if (b >= 0x61 && b <= 0x66) return b - 0x57;
  if (b >= 0x41 && b <= 0x46) return b - 0x37;
  return -1;
}

/** A field's bytes as the value they stand for: COPY's escapes undone. Not for `\N`. */
export function decodeCopyField(buf: Uint8Array, start: number, end: number): Uint8Array {
  if (buf.subarray(start, end).indexOf(BACKSLASH) < 0) return buf.slice(start, end);
  const out: number[] = [];
  for (let i = start; i < end; i++) {
    const b = buf[i];
    if (b !== BACKSLASH || i + 1 >= end) {
      out.push(b);
      continue;
    }
    const c = buf[++i];
    switch (c) {
      case 0x62: out.push(0x08); break; // \b
      case 0x66: out.push(0x0c); break; // \f
      case 0x6e: out.push(0x0a); break; // \n
      case 0x72: out.push(0x0d); break; // \r
      case 0x74: out.push(0x09); break; // \t
      case 0x76: out.push(0x0b); break; // \v
      case 0x78: {
        // \xh or \xhh
        const h1 = i + 1 < end ? hexValue(buf[i + 1]) : -1;
        if (h1 < 0) {
          out.push(c);
          break;
        }
        const h2 = i + 2 < end ? hexValue(buf[i + 2]) : -1;
        if (h2 < 0) {
          out.push(h1);
          i += 1;
        } else {
          out.push(h1 * 16 + h2);
          i += 2;
        }
        break;
      }
      default:
        if (OCTAL(c)) {
          let value = c - 0x30;
          let digits = 1;
          while (digits < 3 && i + 1 < end && OCTAL(buf[i + 1])) {
            value = value * 8 + (buf[++i] - 0x30);
            digits++;
          }
          out.push(value & 0xff);
        } else {
          out.push(c);
        }
    }
  }
  return Uint8Array.from(out);
}

/** A value written as a COPY field: backslash, tab, newline and carriage return escaped. */
export function encodeCopyField(value: Uint8Array | null): Uint8Array {
  if (value === null) return NULL_FIELD;
  let extra = 0;
  for (const b of value) if (b === BACKSLASH || b === 0x0a || b === 0x0d || b === TAB) extra++;
  if (extra === 0) return value;
  const out = new Uint8Array(value.length + extra);
  let o = 0;
  for (const b of value) {
    if (b === BACKSLASH) {
      out[o++] = BACKSLASH;
      out[o++] = BACKSLASH;
    } else if (b === 0x0a) {
      out[o++] = BACKSLASH;
      out[o++] = 0x6e;
    } else if (b === 0x0d) {
      out[o++] = BACKSLASH;
      out[o++] = 0x72;
    } else if (b === TAB) {
      out[o++] = BACKSLASH;
      out[o++] = 0x74;
    } else {
      out[o++] = b;
    }
  }
  return out;
}

/** What a rule writes in place of a value that is not NULL. */
export function replacement(plan: ColumnPlan, value: Uint8Array, keyed: Keyed): Uint8Array | null {
  switch (plan.action) {
    case "null":
      return null;
    case "fixed":
      return plan.fixed ?? new Uint8Array(0);
    default:
      return utf8(fakeValue(plan.action, keyed(value), plan.maxLength));
  }
}

// --- the SQL between the blocks ----------------------------------------------------------------

type LexMode = "normal" | "quote" | "equote" | "ident" | "dollar" | "block";

/** Where the lexer is at the end of a line: inside a string, a quoted name, a dollar quote or a comment. */
export interface PgLexState {
  mode: LexMode;
  tag: Uint8Array;
  depth: number;
}

function identByte(b: number | undefined): boolean {
  if (b === undefined) return false;
  return (b >= 0x30 && b <= 0x39) || (b >= 0x41 && b <= 0x5a) || (b >= 0x61 && b <= 0x7a) || b === 0x5f || b === 0x24 || b >= 0x80;
}

/** `$tag$` or `$$` at `at`, as bytes, or null. A tag does not start with a digit: `$1` is a parameter. */
function dollarTag(buf: Uint8Array, at: number, end: number): Uint8Array | null {
  let i = at + 1;
  if (i < end && buf[i] >= 0x30 && buf[i] <= 0x39) return null;
  while (i < end && buf[i] !== 0x24) {
    const b = buf[i];
    if (!((b >= 0x30 && b <= 0x39) || (b >= 0x41 && b <= 0x5a) || (b >= 0x61 && b <= 0x7a) || b === 0x5f || b >= 0x80)) return null;
    i++;
  }
  return i < end ? buf.slice(at, i + 1) : null;
}

function matchesAt(buf: Uint8Array, at: number, end: number, tag: Uint8Array): boolean {
  if (end - at < tag.length) return false;
  for (let i = 0; i < tag.length; i++) if (buf[at + i] !== tag[i]) return false;
  return true;
}

export function newPgLex(): PgLexState {
  return { mode: "normal", tag: new Uint8Array(0), depth: 0 };
}

/** Follow one line of SQL, carrying what is still open into the next. */
export function scanPgLine(st: PgLexState, buf: Uint8Array, start: number, end: number): void {
  let i = start;
  while (i < end) {
    const c = buf[i];
    switch (st.mode) {
      case "normal":
        if (c === 0x27) {
          const prev = i > start ? buf[i - 1] : undefined;
          const before = i - 1 > start ? buf[i - 2] : undefined;
          st.mode = (prev === 0x45 || prev === 0x65) && !identByte(before) ? "equote" : "quote";
        } else if (c === 0x22) {
          st.mode = "ident";
        } else if (c === 0x2d && buf[i + 1] === 0x2d && i + 1 < end) {
          return; // a comment to the end of the line
        } else if (c === 0x2f && i + 1 < end && buf[i + 1] === 0x2a) {
          st.mode = "block";
          st.depth = 1;
          i += 2;
          continue;
        } else if (c === 0x24 && !(i > start && identByte(buf[i - 1]))) {
          const tag = dollarTag(buf, i, end);
          if (tag) {
            st.mode = "dollar";
            st.tag = tag;
            i += tag.length;
            continue;
          }
        }
        i++;
        break;
      case "quote":
      case "ident": {
        const close = st.mode === "quote" ? 0x27 : 0x22;
        if (c === close) {
          if (i + 1 < end && buf[i + 1] === close) {
            i += 2;
            continue;
          }
          st.mode = "normal";
        }
        i++;
        break;
      }
      case "equote":
        if (c === BACKSLASH) {
          i += 2;
          continue;
        }
        if (c === 0x27) {
          if (i + 1 < end && buf[i + 1] === 0x27) {
            i += 2;
            continue;
          }
          st.mode = "normal";
        }
        i++;
        break;
      case "dollar":
        if (c === 0x24 && matchesAt(buf, i, end, st.tag)) {
          i += st.tag.length;
          st.mode = "normal";
          continue;
        }
        i++;
        break;
      case "block":
        if (c === 0x2f && i + 1 < end && buf[i + 1] === 0x2a) {
          st.depth++;
          i += 2;
          continue;
        }
        if (c === 0x2a && i + 1 < end && buf[i + 1] === 0x2f) {
          st.depth--;
          i += 2;
          if (st.depth === 0) st.mode = "normal";
          continue;
        }
        i++;
        break;
    }
  }
}

// --- the transformer -----------------------------------------------------------------------------

interface OpenCopy {
  count: TableCount;
  plan: TablePlan | null;
  width: number;
  /** Column index → its plan. */
  columns: [number, ColumnPlan][];
  conditions: [number, RemovePlan][];
}

/**
 * Push chunks of the dump in, take chunks of the anonymised dump out. `stats`
 * counts per rule the values it changed or the rows it removed, and per table
 * the rows that went on — what the copy checks the destination against.
 */
export class PgCopyTransformer {
  readonly stats: TransformStats;
  private readonly plans: Map<string, TablePlan>;
  private readonly keyed: Keyed;
  private readonly splitter: LineSplitter;
  private readonly lex: PgLexState = newPgLex();
  private open: OpenCopy | null = null;

  constructor(plans: Map<string, TablePlan>, keyed: Keyed, ruleCount: number) {
    this.plans = plans;
    this.keyed = keyed;
    this.stats = newStats(ruleCount);
    this.splitter = new LineSplitter((buf, start, end) => this.line(buf, start, end));
  }

  push(chunk: Uint8Array): Uint8Array[] {
    return this.splitter.push(chunk);
  }

  end(): Uint8Array[] {
    const out = this.splitter.end();
    if (this.open) {
      throw new DumpFormatError(
        `Il dump finisce a metà della tabella ${this.open.count.schema}.${this.open.count.table}: è stato interrotto.`
      );
    }
    // Inside a string, a dollar quote or a comment at the very end: the reader
    // lost its place somewhere, and a COPY it took for text went through as it was.
    if (this.lex.mode !== "normal") {
      throw new DumpFormatError("Il dump finisce dentro una stringa o un commento: non so dove cominciano le righe, e la copia si ferma.");
    }
    return out;
  }

  private line(buf: Uint8Array, start: number, end: number): LineVerdict {
    if (this.open) return this.row(buf, start, end);
    if (this.lex.mode === "normal" && startsWithAscii(buf, start, end, "COPY ")) {
      const text = fromUtf8(buf, start, buf[end - 1] === 0x0d ? end - 1 : end);
      const header = parseCopyHeader(text);
      if (!header) throw new DumpFormatError(`Il dump ha un COPY che non so leggere: ${text.slice(0, 120)}`);
      this.begin(header);
      return "pass";
    }
    scanPgLine(this.lex, buf, start, end);
    return "pass";
  }

  private begin(header: { schema: string; table: string; columns: string[] }): void {
    const plan = this.plans.get(tableKey(header.schema, header.table)) ?? null;
    const columns: [number, ColumnPlan][] = [];
    const conditions: [number, RemovePlan][] = [];
    if (plan) {
      header.columns.forEach((name, index) => {
        const column = plan.columns.get(name);
        if (column) columns.push([index, column]);
      });
      for (const condition of plan.removeWhere) {
        const index = header.columns.indexOf(condition.column);
        if (index < 0) {
          throw new DumpFormatError(`La condizione su ${header.table}.${condition.column} nomina una colonna che il dump non ha.`);
        }
        conditions.push([index, condition]);
      }
    }
    this.open = {
      count: tableCount(this.stats, header.schema, header.table),
      plan,
      width: header.columns.length,
      columns,
      conditions,
    };
  }

  private row(buf: Uint8Array, start: number, end: number): LineVerdict {
    const open = this.open as OpenCopy;
    if (end - start === 2 && buf[start] === BACKSLASH && buf[start + 1] === 0x2e) {
      this.open = null;
      return "pass";
    }
    if (open.plan?.removeAll !== null && open.plan?.removeAll !== undefined) {
      this.stats.rules[open.plan.removeAll]++;
      open.count.removed++;
      return null;
    }
    if (open.columns.length === 0 && open.conditions.length === 0) {
      open.count.rows++;
      return "pass";
    }

    // Where each field starts and ends.
    const bounds: number[] = [start];
    for (let i = start; i < end; i++) if (buf[i] === TAB) bounds.push(i + 1);
    if (bounds.length !== open.width) {
      throw new DumpFormatError(
        `Una riga di ${open.count.table} ha ${bounds.length} colonne invece di ${open.width}: il dump non è come me lo aspetto.`
      );
    }
    const fieldEnd = (index: number) => (index + 1 < bounds.length ? bounds[index + 1] - 1 : end);

    for (const [index, condition] of open.conditions) {
      const s = bounds[index];
      const e = fieldEnd(index);
      if (isNullField(buf, s, e)) continue;
      const value = decodeCopyField(buf, s, e);
      const equal = bytesEqual(value, 0, value.length, condition.value);
      if (condition.op === "=" ? equal : !equal) {
        this.stats.rules[condition.rule]++;
        open.count.removed++;
        return null;
      }
    }

    open.count.rows++;
    if (open.columns.length === 0) return "pass";

    const parts: Uint8Array[] = [];
    let from = start;
    let changed = false;
    for (const [index, plan] of open.columns) {
      const s = bounds[index];
      const e = fieldEnd(index);
      if (isNullField(buf, s, e)) continue;
      const next = encodeCopyField(replacement(plan, decodeCopyField(buf, s, e), this.keyed));
      this.stats.rules[plan.rule]++;
      parts.push(buf.subarray(from, s), next);
      from = e;
      changed = true;
    }
    if (!changed) return "pass";
    parts.push(buf.subarray(from, end));
    return concatBytes(parts);
  }
}
