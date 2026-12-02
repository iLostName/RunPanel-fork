/**
 * Where a copy of production's data may go, decided once and asked three
 * times: by the preview, by the route that starts the copy, and by the copy
 * itself right before it empties anything.
 *
 * The one rule behind all of them: **nothing is ever written into a database
 * of production.** The destination belongs to the environment the copy is
 * started from — never to production, never to no project — and the source
 * belongs to that environment's production. The commands that write are built
 * from the destination alone (`lib/data-copy/commands.ts`).
 *
 * Zero imports: the unit suite loads this file directly, and the dialog runs
 * it to grey out what cannot be chosen.
 */

export interface GuardProject {
  id: string;
  environment_of: string | null;
  trashed_at: string | null;
}

export interface GuardService {
  id: string;
  project_id: string | null;
  type: string;
  version: string;
  container_name: string;
  trashed_at: string | null;
}

/** Each engine's family, as in lib/service-versions.ts — repeated here to keep this file free of imports. */
const FAMILY: Record<string, string> = {
  postgresql: "postgresql",
  mysql: "mysql",
  mariadb: "mysql",
  redis: "redis",
  valkey: "redis",
  mongodb: "mongodb",
};

const ENGINE_LABEL: Record<string, string> = {
  postgresql: "PostgreSQL",
  mysql: "MySQL",
  mariadb: "MariaDB",
  redis: "Redis",
  valkey: "Valkey",
  mongodb: "MongoDB",
};

export function engineFamily(type: string): string | null {
  return FAMILY[type] ?? null;
}

function label(type: string): string {
  return ENGINE_LABEL[type] ?? type;
}

/**
 * Two versions as the panel writes them — `17`, `11.8`, `8.0` — compared
 * number by number. Null when either is not made of numbers.
 */
export function compareVersions(a: string, b: string): number | null {
  const parse = (v: string) => (/^\d+(\.\d+)*$/.test(v.trim()) ? v.trim().split(".").map(Number) : null);
  const left = parse(a);
  const right = parse(b);
  if (!left || !right) return null;
  for (let i = 0; i < Math.max(left.length, right.length); i++) {
    const diff = (left[i] ?? 0) - (right[i] ?? 0);
    if (diff !== 0) return diff < 0 ? -1 : 1;
  }
  return 0;
}

/**
 * Why a copy from one engine and version cannot go into another, or null.
 *
 * The same engine, at the same version or a newer one: a dump made by a newer
 * server is written for it, and an older one stops on the first thing it does
 * not know. One pair crosses engines, as in a restore: Redis into Valkey,
 * which reads Redis's format up to 7.2 — the dump's first bytes say which,
 * and they are read before anything is touched. MySQL and MariaDB look
 * interchangeable and their dumps are not: MySQL 8 writes collations MariaDB
 * does not know, and MariaDB syntax MySQL refuses.
 */
export function enginePairProblem(source: { type: string; version: string }, target: { type: string; version: string }): string | null {
  const family = engineFamily(source.type);
  if (!family || family !== engineFamily(target.type)) {
    return `L'origine è un ${label(source.type)} e la destinazione un ${label(target.type)}: i dati si copiano tra database dello stesso tipo.`;
  }
  if (source.type !== target.type) {
    if (source.type === "redis" && target.type === "valkey") return null;
    return `L'origine è un ${label(source.type)} e la destinazione un ${label(target.type)}: si somigliano, ma i loro dump non sono compatibili. Crea per l'ambiente un ${label(source.type)}.`;
  }
  const order = compareVersions(target.version, source.version);
  if (order === null) {
    return `Non riesco a confrontare le versioni (${source.version} e ${target.version}): usa per l'ambiente la stessa versione della produzione.`;
  }
  if (order < 0) {
    return `La produzione usa ${label(source.type)} ${source.version} e l'ambiente ${target.version}: la destinazione deve avere la stessa versione o una più nuova.`;
  }
  return null;
}

/** Why the project cannot receive a copy, before any database is looked at. */
export function environmentProblem(environment: GuardProject, production: GuardProject | null): string | null {
  if (!environment.environment_of) {
    return "La copia dei dati di produzione si fa da uno staging o da un'anteprima, mai dalla produzione.";
  }
  if (environment.trashed_at) return "L'ambiente è nel cestino: ripristinalo prima.";
  if (!production || production.id !== environment.environment_of || production.environment_of) {
    return "La produzione di questo ambiente non c'è più.";
  }
  if (production.trashed_at) return "La produzione è nel cestino: non c'è niente da copiare.";
  return null;
}

/**
 * Why this copy cannot happen, or null. The destination is the environment's
 * own database and nothing else; the source is its production's.
 */
export function copyBlocker(input: {
  environment: GuardProject;
  production: GuardProject | null;
  source: GuardService;
  target: GuardService;
}): string | null {
  const { environment, production, source, target } = input;
  const problem = environmentProblem(environment, production);
  if (problem) return problem;
  if (!production) return "La produzione di questo ambiente non c'è più.";

  if (target.project_id === null) {
    return "La destinazione è un database senza progetto: si scrive solo in un database dell'ambiente.";
  }
  if (target.project_id === production.id) {
    return "La destinazione è un database della produzione: la copia non scrive mai in produzione.";
  }
  if (target.project_id !== environment.id) {
    return "La destinazione non è un database di questo ambiente.";
  }
  if (source.project_id !== production.id) {
    return "L'origine non è un database della produzione di questo ambiente.";
  }
  if (source.id === target.id || source.container_name === target.container_name) {
    return "Origine e destinazione sono lo stesso database.";
  }
  if (source.trashed_at) return "Il database della produzione è nel cestino.";
  if (target.trashed_at) return "Il database dell'ambiente è nel cestino.";
  return enginePairProblem(source, target);
}

/** A database's name as the copy passes it around: what the panel itself lets a service be created with. */
const DATABASE_NAME = /^[A-Za-z0-9_]{1,63}$/;

/** Names an engine keeps for itself, emptied by nobody. */
const SYSTEM_DATABASES: Record<string, readonly string[]> = {
  postgresql: ["postgres", "template0", "template1"],
  mysql: ["mysql", "sys", "information_schema", "performance_schema"],
  mongodb: ["admin", "local", "config"],
};

/** Why a logical database cannot be read from or written to by a copy, or null. Redis and Valkey have none. */
export function databaseNameProblem(family: string, name: string | null, role: "source" | "target"): string | null {
  if (family === "redis") return null;
  if (!name) return role === "source" ? "Scegli il database della produzione da copiare." : "Scegli il database dell'ambiente in cui scrivere.";
  if (!DATABASE_NAME.test(name)) return `Il nome «${name}» non è quello di un database che il pannello sa gestire.`;
  if ((SYSTEM_DATABASES[family] ?? []).includes(name)) {
    return `«${name}» è un database di sistema: ${role === "source" ? "non si copia" : "non si svuota"}.`;
  }
  return null;
}
