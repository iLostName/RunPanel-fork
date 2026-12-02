import { createReporter } from "../harness.mjs";
import { registerHooks } from "node:module";
import { existsSync, readFileSync } from "node:fs";
import { fileURLToPath, pathToFileURL } from "node:url";
import { join } from "node:path";

/**
 * The engine table, and everything that has to agree with it.
 *
 * MariaDB and Valkey made the engines a table (`SERVICE_ENGINES` in
 * lib/service-versions.ts): which family each speaks, its image, where its data
 * lives, its port and the programs the panel runs in it. The templates build a
 * container from it, so they are loaded here and their output pinned — for the
 * four engines of before, to the exact strings they always produced, since a
 * volume's name or mount that moved would start a database on an empty one.
 *
 * Then the one place where two engines meet: a Redis backup into a Valkey,
 * decided on the dump's first nine bytes.
 *
 * Standalone: the templates import through `@/` and without extensions, which
 * a hook resolves while they load and then lets go.
 */
export const meta = { name: "service-engines-unit", needsDocker: false, drivers: [], standalone: true };

async function loadTemplates(repoRoot) {
  const fileUrl = (...parts) => pathToFileURL(join(...parts)).href;
  const tsTarget = (base) => [`${base}.ts`, `${base}/index.ts`].find((url) => existsSync(fileURLToPath(url)));
  const hook = registerHooks({
    resolve(specifier, context, nextResolve) {
      if (specifier.startsWith("@/")) return nextResolve(tsTarget(fileUrl(repoRoot, specifier.slice(2))) ?? specifier, context);
      const extensionless = specifier.startsWith(".") && !/\.[a-z]+$/i.test(specifier);
      if (extensionless && context.parentURL?.endsWith(".ts")) {
        const target = tsTarget(new URL(specifier, context.parentURL).href);
        if (target) return nextResolve(target, context);
      }
      return nextResolve(specifier, context);
    },
  });
  try {
    const templates = {};
    for (const type of ["postgresql", "mysql", "redis", "mongodb", "mariadb", "valkey"]) {
      const module = await import(fileUrl(repoRoot, "services", "service-templates", `${type}.ts`));
      templates[type] = module[`${type}Template`];
    }
    return templates;
  } finally {
    hook.deregister();
  }
}

export async function run({ repoRoot }) {
  const r = createReporter("service-engines-unit");
  const load = (...parts) => import(pathToFileURL(join(repoRoot, ...parts)).href);
  const read = (...parts) => readFileSync(join(repoRoot, ...parts), "utf8");

  const engines = await load("lib", "service-versions.ts");
  const {
    SERVICE_TYPES,
    SERVICE_ENGINES,
    SERVICE_VERSIONS,
    serviceEngine,
    serviceFamily,
    isServiceType,
    engineImage,
    engineIcon,
    canRestoreInto,
    rdbVersion,
    rdbIntoValkeyProblem,
    VALKEY_MAX_REDIS_RDB,
    RDB_HEADER_BYTES,
  } = engines;

  // --- one list, one table ---------------------------------------------------------
  {
    r.check("six engines", SERVICE_TYPES.length === 6, SERVICE_TYPES.join(","));
    r.check("the table has exactly them", Object.keys(SERVICE_ENGINES).join(",") === SERVICE_TYPES.join(","));
    r.check("and so has the version list", Object.keys(SERVICE_VERSIONS).join(",") === SERVICE_TYPES.join(","));
    for (const type of SERVICE_TYPES) {
      const engine = SERVICE_ENGINES[type];
      r.check(`${type}: names itself`, engine.type === type);
      r.check(`${type}: belongs to a family`, ["postgresql", "mysql", "redis", "mongodb"].includes(engine.family), engine.family);
      r.check(`${type}: its family is an engine of its own`, SERVICE_ENGINES[engine.family]?.family === engine.family);
      r.check(`${type}: a volume prefix of its own`, Object.values(SERVICE_ENGINES).filter((e) => e.volumePrefix === engine.volumePrefix).length === 1);
      r.check(`${type}: an image without a tag`, /^[a-z0-9]+(?:\/[a-z0-9]+)?$/.test(engine.image), engine.image);
      r.check(`${type}: a data directory`, engine.dataDir(SERVICE_VERSIONS[type].default).startsWith("/"));
    }
    r.check("mariadb is a mysql", serviceFamily("mariadb") === "mysql" && SERVICE_ENGINES.mariadb.port === SERVICE_ENGINES.mysql.port);
    r.check("valkey is a redis", serviceFamily("valkey") === "redis" && SERVICE_ENGINES.valkey.port === SERVICE_ENGINES.redis.port);
    r.check("the four of always are not «Altri motori»", ["postgresql", "mysql", "redis", "mongodb"].every((t) => !SERVICE_ENGINES[t].more));
    r.check("mariadb and valkey are", SERVICE_ENGINES.mariadb.more && SERVICE_ENGINES.valkey.more);
    r.check("a type the panel does not know is none of them", serviceEngine("cassandra") === null && serviceFamily("cassandra") === null && !isServiceType("cassandra"));
    r.check("nor is a key of Object", !isServiceType("constructor") && serviceEngine("toString") === null);
    r.check("images carry the version as their tag", engineImage("mariadb", "11.8") === "mariadb:11.8" && engineImage("valkey", "9") === "valkey/valkey:9");
    r.check("redis's image is what the restore wrote by hand before", engineImage("redis", "7") === "redis:7");
    r.check("caches have a bolt, databases a cylinder", engineIcon("valkey") === "solar:bolt-linear" && engineIcon("mariadb") === "solar:database-linear");
    r.check("an unknown engine gets a cylinder", engineIcon("cassandra") === "solar:database-linear");
  }

  // --- the copies that cannot import the table ----------------------------------------
  {
    const { engineLabel } = await load("lib", "labels.ts");
    const { DATABASE_LABEL } = await load("lib", "new-project-plan.ts");
    for (const type of SERVICE_TYPES) {
      r.check(`${type}: labels.ts says it the same way`, engineLabel(type) === SERVICE_ENGINES[type].label, engineLabel(type));
      r.check(`${type}: so does the wizard`, DATABASE_LABEL[type] === SERVICE_ENGINES[type].label, DATABASE_LABEL[type]);
    }
  }

  // --- the templates build from it ------------------------------------------------------
  {
    const templates = await loadTemplates(repoRoot);
    const config = (type, extra = {}) => ({
      name: "db",
      type,
      version: SERVICE_VERSIONS[type].default,
      port: 0,
      credentials: { user: "runpanel", password: "pw", database: "runpanel_db" },
      projectSlug: "shop",
      ...extra,
    });

    for (const type of SERVICE_TYPES) {
      const engine = SERVICE_ENGINES[type];
      const template = templates[type];
      r.check(`${type}: has a template`, Boolean(template) && template.type === type);
      if (!template) continue;
      const docker = template.getDockerConfig(config(type));
      r.check(`${type}: the template runs the table's image`, docker.image === `${engine.image}:${SERVICE_VERSIONS[type].default}`, docker.image);
      r.check(`${type}: on the table's port`, docker.port === engine.port, String(docker.port));
      r.check(
        `${type}: with the table's volume`,
        docker.volumes.length === 1 && docker.volumes[0] === `${engine.volumePrefix}-shop-db:${engine.dataDir(SERVICE_VERSIONS[type].default)}`,
        docker.volumes.join(" ")
      );
      r.check(`${type}: offers the version the list leads with`, template.defaultVersion === SERVICE_VERSIONS[type].default);
    }

    // What the four engines of before always produced: a name or a mount that
    // moved would start an existing database on an empty volume.
    const pinned = (type, extra) => templates[type].getDockerConfig(config(type, extra));
    r.check("postgres 17: as before", pinned("postgresql", { version: "17" }).volumes[0] === "runpanel-pg-shop-db:/var/lib/postgresql/data" && pinned("postgresql", { version: "17" }).image === "postgres:17");
    r.check("postgres 18: as before", pinned("postgresql", { version: "18" }).volumes[0] === "runpanel-pg-shop-db:/var/lib/postgresql");
    r.check("mysql: as before", pinned("mysql", { version: "8" }).volumes[0] === "runpanel-mysql-shop-db:/var/lib/mysql" && pinned("mysql", { version: "8" }).image === "mysql:8");
    r.check("redis: as before", pinned("redis", { version: "7", name: "cache" }).volumes[0] === "runpanel-redis-shop-cache:/data" && pinned("redis", { version: "7" }).image === "redis:7");
    r.check("mongodb: as before", pinned("mongodb", { version: "7.0" }).volumes[0] === "runpanel-mongo-shop-db:/data/db" && pinned("mongodb", { version: "7.0" }).image === "mongo:7.0");
    r.check("with no project, no slug in the name", pinned("mysql", { projectSlug: undefined }).volumes[0] === "runpanel-mysql-db:/var/lib/mysql");
    r.check(
      "mysql's variables, as before",
      JSON.stringify(pinned("mysql").env) ===
        JSON.stringify({ MYSQL_ROOT_PASSWORD: "pw", MYSQL_DATABASE: "runpanel_db", MYSQL_USER: "runpanel", MYSQL_PASSWORD: "pw" })
    );
    r.check("redis's, none", JSON.stringify(pinned("redis").env) === "{}");

    const maria = pinned("mariadb");
    r.check("mariadb: its volume", maria.volumes[0] === "runpanel-mariadb-shop-db:/var/lib/mysql" && maria.image === "mariadb:11.8");
    r.check(
      "mariadb: its own variables, and the upgrade at start",
      maria.env.MARIADB_ROOT_PASSWORD === "pw" &&
        maria.env.MARIADB_DATABASE === "runpanel_db" &&
        maria.env.MARIADB_USER === "runpanel" &&
        maria.env.MARIADB_PASSWORD === "pw" &&
        maria.env.MARIADB_AUTO_UPGRADE === "1" &&
        !Object.keys(maria.env).some((key) => key.startsWith("MYSQL_")),
      JSON.stringify(Object.keys(maria.env))
    );
    const valkey = pinned("valkey", { name: "cache" });
    r.check("valkey: its volume", valkey.volumes[0] === "runpanel-valkey-shop-cache:/data" && valkey.image === "valkey/valkey:9");
    r.check("valkey: no variables, its password is set as Redis's is", JSON.stringify(valkey.env) === "{}");

    const provisioner = read("services", "service-provisioner.ts");
    r.check("the provisioner knows all six", SERVICE_TYPES.every((type) => provisioner.includes(`${type}: ${type}Template`)));
    r.check(
      "a password-protected Valkey starts its own server",
      provisioner.includes("exec docker-entrypoint.sh ${engine.binaries.server} --requirepass") && provisioner.includes('engine?.family === "redis"')
    );
    r.check("credentials by family: a Valkey has no user either", provisioner.includes('serviceFamily(type) === "redis"'));
  }

  // --- a backup into another engine ----------------------------------------------------------
  {
    for (const type of SERVICE_TYPES) r.check(`${type} into itself`, canRestoreInto(type, type));
    r.check("redis into valkey", canRestoreInto("redis", "valkey"));
    r.check("not valkey into redis", !canRestoreInto("valkey", "redis"));
    r.check("not mysql into mariadb: their full dumps carry their own system tables", !canRestoreInto("mysql", "mariadb"));
    r.check("nor mariadb into mysql", !canRestoreInto("mariadb", "mysql"));
    r.check("nor across families", !canRestoreInto("redis", "mysql") && !canRestoreInto("postgresql", "mariadb"));

    const header = (text) => new Uint8Array(Buffer.from(text, "latin1"));
    r.check("nine bytes are read", RDB_HEADER_BYTES === 9);
    r.check("Redis 7.2 writes 11", rdbVersion(header("REDIS0011\xfa\x09redis-ver")) === 11);
    r.check("Redis 6 writes 9", rdbVersion(header("REDIS0009")) === 9);
    r.check("Redis 8 writes 12", rdbVersion(header("REDIS0012")) === 12);
    r.check("Valkey's own header is not Redis's", rdbVersion(header("VALKEY080")) === null);
    r.check("too short is nothing", rdbVersion(header("REDIS001")) === null && rdbVersion(new Uint8Array(0)) === null);
    r.check("letters where the version goes are nothing", rdbVersion(header("REDIS00x1")) === null);

    r.check("valkey reads up to 11", VALKEY_MAX_REDIS_RDB === 11);
    r.check("a Redis 7.2 dump goes into Valkey", rdbIntoValkeyProblem(header("REDIS0011")) === null);
    r.check("so does an older one", rdbIntoValkeyProblem(header("REDIS0010")) === null && rdbIntoValkeyProblem(header("REDIS0006")) === null);
    const newer = rdbIntoValkeyProblem(header("REDIS0012"));
    r.check("a Redis 8 dump is refused, saying why", typeof newer === "string" && newer.includes("12") && newer.includes("7.2") && newer.includes("Niente è stato toccato"), newer);
    r.check("so is anything that is not a dump", typeof rdbIntoValkeyProblem(header("<html>...")) === "string");

    const restore = read("services", "backup", "restore.ts");
    const check = restore.indexOf("await refuseUnloadableDumps(");
    r.check("the dump is read in the restore", check !== -1);
    r.check("before the safety copy", check < restore.indexOf("await takeSafetyBackup(planned"));
    r.check("before anything is held or stopped", check < restore.indexOf("await holdTargets(planned"));
    r.check("the target's engine is checked with the same rule", restore.includes("!canRestoreInto(expectedType, service.type)"));
    r.check("the throwaway container runs the service's own image", restore.includes("engineImage(service.type, service.version)") && !restore.includes('"redis:" + service.version'));
  }

  return r.result();
}
