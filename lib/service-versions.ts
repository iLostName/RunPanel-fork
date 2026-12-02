/**
 * The database engines the panel runs: which versions of each it offers, and
 * everything else that changes from one engine to the next.
 *
 * There used to be two lists. `availableVersions` on each service template said
 * one thing, `DATABASE_OPTIONS` in the wizard's catalogue said another, and they
 * had drifted — PostgreSQL 13 was offered by the template and not by the form —
 * because nothing in the repository ever read the template's copy. A list that
 * is never read cannot be wrong in a way anyone notices, which is exactly how it
 * ends up wrong. So there is one list now, and both sides import it.
 *
 * The same went for the engines themselves. Their names were written out in
 * several places that had to agree — the schema's type, the request schema, the
 * form, the wizard — and every call into a container named its client by hand:
 * `mysql`, `mysqladmin`, `redis-cli`. MariaDB and Valkey speak MySQL's and
 * Redis's protocols, but MariaDB 11 images no longer ship the `mysql*` names and
 * Valkey's are `valkey-*`. So there is one table of engines as well,
 * `SERVICE_ENGINES`: a call asks for the engine's *family*, and which program to
 * run is read from the table, never typed again.
 *
 * Zero imports, deliberately, and for three reasons at once: the wizard's
 * catalogue is bundled for the browser, the templates run on the server, and the
 * standalone test suite loads this file directly by URL — where Node resolves
 * neither the `@/` alias nor an extensionless relative specifier.
 *
 * **What goes in the list.** Every major the official image currently supports,
 * minus the preview and short-cadence channels: PostgreSQL 19 is still beta,
 * MySQL 26 is an Innovation release supported for about a quarter, and MongoDB
 * 8.3 is a rapid release maintained only until the next one. None of those is a
 * thing to put a database on. `default` is the newest stable major and is always
 * `available[0]`.
 */

/**
 * Every engine, in the order the form lists them: the four the panel has
 * always had, then the two under «Altri motori». The request schema's enum, the
 * TypeScript type and the form all come from here.
 */
export const SERVICE_TYPES = ["postgresql", "mysql", "redis", "mongodb", "mariadb", "valkey"] as const;

export type ServiceType = (typeof SERVICE_TYPES)[number];

/**
 * What an engine speaks, and so how the panel talks to it. MariaDB is in
 * MySQL's family and Valkey in Redis's: the same URL, the same variable, the
 * same flags — only the programs have other names.
 */
export type ServiceFamily = "postgresql" | "mysql" | "redis" | "mongodb";

export interface ServiceVersions {
  /** Offered first, and preselected. Always `available[0]`. */
  readonly default: string;
  /** Newest first — the wizard renders them in this order. */
  readonly available: readonly string[];
}

export const SERVICE_VERSIONS: Record<ServiceType, ServiceVersions> = {
  /** 13 is gone: the official image stopped listing it among supported tags. */
  postgresql: { default: "18", available: ["18", "17", "16", "15", "14"] },
  /** `9` is 9.7 LTS and `8` is 8.4 LTS. 5.7 went out of support in 2023. */
  mysql: { default: "9", available: ["9", "8"] },
  redis: { default: "8", available: ["8", "7", "6"] },
  /**
   * Minor-qualified on purpose: `mongo` publishes `8.3` and `8.0` but **no bare
   * `8`**, so the obvious `mongo:8` fails to pull. `7` and `7.0` are the same
   * image, so a service already on `7` is unaffected.
   */
  mongodb: { default: "8.0", available: ["8.0", "7.0"] },
  /**
   * The long-term releases only, and minor-qualified like Mongo: the bare `11`
   * follows the newest 11.x, short-term releases included, so a database
   * created on it would move to a release maintained for a year at its next
   * pull. 11.8 is also what the app catalogue's WordPress stack runs.
   */
  mariadb: { default: "11.8", available: ["11.8", "11.4", "10.11"] },
  /** The stable majors of `valkey/valkey`. */
  valkey: { default: "9", available: ["9", "8"] },
};

/** The versions offered for one engine, newest first. */
export function versionsFor(type: ServiceType): readonly string[] {
  return SERVICE_VERSIONS[type].available;
}

/** The version a new service of this engine gets unless one is chosen. */
export function defaultVersionFor(type: ServiceType): string {
  return SERVICE_VERSIONS[type].default;
}

/** The programs the panel runs inside an engine's container. */
export interface EngineBinaries {
  /** Its own client: console, data browser, database list, restore, sign-in check. */
  readonly client: string;
  /** What dumps it. For MySQL, tried in order: images name it differently. */
  readonly dump: readonly string[];
  /** What answers «ready?» while the server starts. */
  readonly admin: string;
  /** The server itself, for an entrypoint that has to be named. */
  readonly server: string;
}

export interface ServiceEngine {
  readonly type: ServiceType;
  readonly family: ServiceFamily;
  /** What the panel calls it on screen. */
  readonly label: string;
  /** The image, without its tag: the tag is the service's version. */
  readonly image: string;
  /** Where the engine keeps its data inside the container, by version: see `postgresVolumePath`. */
  readonly dataDir: (version: string) => string;
  /**
   * The start of the volume's name, `<prefix>-<project>-<name>`. Never changed
   * once given: it is how an existing service finds its data.
   */
  readonly volumePrefix: string;
  /** Where it listens inside its container. */
  readonly port: number;
  readonly binaries: EngineBinaries;
  /**
   * The variables its client reads the password from: named on argv and valued
   * in the environment, see `lib/service-exec.ts`. Valkey gets both names, so
   * its client finds the password under whichever one it reads. MongoDB's tools
   * read none: `mongoToolCall` and `mongoShellCall` hand it over another way.
   */
  readonly passwordEnv: readonly string[];
  /** Its icon in lists and forms: a cylinder for a database, a bolt for a cache. */
  readonly icon: string;
  /** Listed under «Altri motori» rather than among the four. */
  readonly more: boolean;
}

export const SERVICE_ENGINES: Record<ServiceType, ServiceEngine> = {
  postgresql: {
    type: "postgresql",
    family: "postgresql",
    label: "PostgreSQL",
    image: "postgres",
    dataDir: (version) => postgresVolumePath(version),
    volumePrefix: "runpanel-pg",
    port: 5432,
    binaries: { client: "psql", dump: ["pg_dump", "pg_dumpall"], admin: "pg_isready", server: "postgres" },
    passwordEnv: ["PGPASSWORD"],
    icon: "solar:database-linear",
    more: false,
  },
  mysql: {
    type: "mysql",
    family: "mysql",
    label: "MySQL",
    image: "mysql",
    dataDir: () => "/var/lib/mysql",
    volumePrefix: "runpanel-mysql",
    port: 3306,
    // `mariadb-dump` second: the fallback for an image that renamed it, kept
    // from before MariaDB had an engine of its own.
    binaries: { client: "mysql", dump: ["mysqldump", "mariadb-dump"], admin: "mysqladmin", server: "mysqld" },
    passwordEnv: ["MYSQL_PWD"],
    icon: "solar:database-linear",
    more: false,
  },
  redis: {
    type: "redis",
    family: "redis",
    label: "Redis",
    image: "redis",
    dataDir: () => "/data",
    volumePrefix: "runpanel-redis",
    port: 6379,
    binaries: { client: "redis-cli", dump: ["redis-cli"], admin: "redis-cli", server: "redis-server" },
    passwordEnv: ["REDISCLI_AUTH"],
    icon: "solar:bolt-linear",
    more: false,
  },
  mongodb: {
    type: "mongodb",
    family: "mongodb",
    label: "MongoDB",
    image: "mongo",
    dataDir: () => "/data/db",
    volumePrefix: "runpanel-mongo",
    port: 27017,
    binaries: { client: "mongosh", dump: ["mongodump"], admin: "mongosh", server: "mongod" },
    passwordEnv: [],
    icon: "solar:database-linear",
    more: false,
  },
  mariadb: {
    type: "mariadb",
    family: "mysql",
    label: "MariaDB",
    image: "mariadb",
    dataDir: () => "/var/lib/mysql",
    volumePrefix: "runpanel-mariadb",
    port: 3306,
    // Only the `mariadb*` names: MariaDB 11 images dropped the `mysql*` ones,
    // and 10.11 has both.
    binaries: { client: "mariadb", dump: ["mariadb-dump"], admin: "mariadb-admin", server: "mariadbd" },
    // Its client library reads MYSQL_PWD like MySQL's.
    passwordEnv: ["MYSQL_PWD"],
    icon: "solar:database-linear",
    more: true,
  },
  valkey: {
    type: "valkey",
    family: "redis",
    label: "Valkey",
    image: "valkey/valkey",
    dataDir: () => "/data",
    volumePrefix: "runpanel-valkey",
    port: 6379,
    binaries: { client: "valkey-cli", dump: ["valkey-cli"], admin: "valkey-cli", server: "valkey-server" },
    passwordEnv: ["VALKEYCLI_AUTH", "REDISCLI_AUTH"],
    icon: "solar:bolt-linear",
    more: true,
  },
};

export function isServiceType(value: unknown): value is ServiceType {
  return typeof value === "string" && (SERVICE_TYPES as readonly string[]).includes(value);
}

/** The engine of a stored type, or null for one this panel does not know. */
export function serviceEngine(type: string): ServiceEngine | null {
  return isServiceType(type) ? SERVICE_ENGINES[type] : null;
}

/**
 * The family of a stored type. Null for a type this panel does not know — a
 * row written by a newer panel, say — so that a caller branching on it falls
 * through to its «not supported» rather than guessing.
 */
export function serviceFamily(type: string): ServiceFamily | null {
  return serviceEngine(type)?.family ?? null;
}

/** «MariaDB», «Valkey»…; a type this panel does not know keeps its own name. */
export function engineName(type: string): string {
  return serviceEngine(type)?.label ?? type;
}

/** The icon of a stored type; a database's for one this panel does not know. */
export function engineIcon(type: string): string {
  return serviceEngine(type)?.icon ?? "solar:database-linear";
}

/** `mariadb:11.8`, `valkey/valkey:9`: the image a service of this engine runs. */
export function engineImage(type: string, version: string): string | null {
  const engine = serviceEngine(type);
  return engine ? `${engine.image}:${version}` : null;
}

/**
 * What a client is handed to sign in, by name, for `execArgs` and the docker
 * call together. Exactly what each call wrote before there was a table: MySQL's
 * client gets its variable even when the password is empty, Redis's only when
 * there is one.
 */
export function clientAuthEnv(type: string, password: string): Record<string, string> {
  const engine = serviceEngine(type);
  if (!engine) return {};
  if (engine.family === "redis" && !password) return {};
  return Object.fromEntries(engine.passwordEnv.map((name) => [name, password]));
}

/**
 * Whether a backup of one engine may be put into a service of another.
 *
 * Only into the same engine, with one exception. MySQL and MariaDB look
 * interchangeable and their full dumps are not: each carries its own system
 * tables. A Redis dump can go into a Valkey, which reads Redis's format — up to
 * a point only the dump itself can tell: `rdbIntoValkeyProblem`.
 */
export function canRestoreInto(backupEngine: string, targetType: string): boolean {
  if (backupEngine === targetType) return true;
  return backupEngine === "redis" && targetType === "valkey";
}

/** The newest RDB format Valkey reads from Redis: 11, what Redis 7.2 writes. */
export const VALKEY_MAX_REDIS_RDB = 11;

/** How many bytes `rdbVersion` reads: `REDIS` and four digits. */
export const RDB_HEADER_BYTES = 9;

/**
 * The format version in a Redis dump's first nine bytes, `REDIS0011`. Null for
 * anything else, Valkey's own `VALKEY…` header included.
 */
export function rdbVersion(header: Uint8Array): number | null {
  if (header.length < RDB_HEADER_BYTES) return null;
  const magic = String.fromCharCode(...header.subarray(0, 5));
  const digits = String.fromCharCode(...header.subarray(5, RDB_HEADER_BYTES));
  if (magic !== "REDIS" || !/^\d{4}$/.test(digits)) return null;
  return Number.parseInt(digits, 10);
}

/**
 * Why a dump made by Redis cannot go into a Valkey, or null when it can.
 *
 * Valkey reads Redis's format up to version 11, which Redis 7.2 writes. Redis
 * 7.4 and 8 write 12, which Valkey refuses when it starts — after the restore
 * has already replaced its data. So the dump's first bytes are read before
 * anything is stopped.
 */
export function rdbIntoValkeyProblem(header: Uint8Array): string | null {
  const version = rdbVersion(header);
  if (version === null) return "Il file non sembra un backup di Redis. Niente è stato toccato.";
  if (version > VALKEY_MAX_REDIS_RDB) {
    return (
      `Il backup viene da Redis 7.4 o da una versione più recente (formato RDB ${version}), e Valkey legge i backup ` +
      `di Redis solo fino alla 7.2 (formato ${VALKEY_MAX_REDIS_RDB}). Ripristinalo in un Redis. Niente è stato toccato.`
    );
  }
  return null;
}

/**
 * Where PostgreSQL keeps its data, which as of 18 is not where it used to be.
 *
 * The official image made `PGDATA` version-specific in 18 — `/var/lib/postgresql/18/docker`,
 * with the number tracking the major — and moved its declared `VOLUME` from
 * `/var/lib/postgresql/data` up to `/var/lib/postgresql`.
 *
 * That turns the old mount into a trap rather than an error. A volume mounted at
 * `/var/lib/postgresql/data` under 18 is a directory nothing writes to: the
 * server initialises happily one level up, inside an anonymous volume, and the
 * database works perfectly right until the container is recreated — at which
 * point it comes back empty. Recreating a container is not rare here; it is what
 * changing the access restriction does.
 *
 * So the mount follows the major, which is what the image's own documentation
 * says to do. Mounting exactly at the declared `VOLUME` also avoids the stray
 * anonymous volume that a sub-path mount would leave behind on every run.
 */
export function postgresVolumePath(version: string): string {
  const major = Number.parseInt(version, 10);
  // An unparseable version takes the pre-18 path: it is where every existing
  // service already is, and guessing the new layout for a value we do not
  // understand is how you lose a database.
  return Number.isFinite(major) && major >= 18 ? "/var/lib/postgresql" : "/var/lib/postgresql/data";
}
