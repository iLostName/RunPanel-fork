import fs from "fs";
import path from "path";
import { getDb } from "@/lib/db";
import { getEnv } from "@/lib/env";
import { panelBaseUrl } from "@/lib/panel-url";
import { buildDsn } from "@/lib/error-envelope";
import { appOrigin, browserKeyFor, browserOrigin, environmentName, type BrowserKey } from "@/lib/error-rules";
import { environmentKindOf } from "@/lib/environments";
import type { EnvPair } from "@/lib/env-refs";
import type { ConnectionOrigin } from "@/lib/service-env";
import { readSource, settingsOf } from "./store";

/**
 * What the panel hands an app so that its SDK of Sentry reports here — see
 * lib/error-rules.ts for which address, and `services/project-env.ts`, which
 * puts these under every other layer: a `SENTRY_DSN` the project or one of
 * its groups sets always wins.
 *
 *   SENTRY_DSN           where the app posts, as seen from where it runs
 *   SENTRY_RELEASE       the commit online (a deploy puts its own), or the
 *                        deploy's id for a project from a ZIP
 *   SENTRY_ENVIRONMENT   production, staging, or preview-<n>
 *   <browser key>        the DSN for the browser's build, when one is chosen
 *                        and the panel has a public HTTPS address (or the tunnel)
 *
 * Nothing at all unless the collection and «Passa SENTRY_DSN all'app» are
 * both on for the project's production.
 */

/** The port the panel listens on: what Next records once it listens beats `PORT`, as in services/proxy. */
export function panelPort(): number {
  const origin = process.env.__NEXT_PRIVATE_ORIGIN;
  if (origin && URL.canParse(origin)) {
    const url = new URL(origin);
    const port = url.port ? Number(url.port) : url.protocol === "https:" ? 443 : 80;
    if (Number.isInteger(port) && port > 0 && port < 65536) return port;
  }
  return getEnv().port;
}

/** The panel's public address, when the owner set one (Impostazioni › Generale); never guessed. */
export async function publicOrigin(): Promise<string | null> {
  try {
    return (await panelBaseUrl())?.origin ?? null;
  } catch {
    return null;
  }
}

export interface AppAddresses {
  public: string | null;
  port: number;
}

export async function appAddresses(): Promise<AppAddresses> {
  return { public: await publicOrigin(), port: panelPort() };
}

interface ProjectRow {
  id: string;
  environment_of: string | null;
  environment: string | null;
}

/** The environment the panel names a project: production, staging, or the preview of its pull request. */
export async function environmentOfProject(project: ProjectRow): Promise<string> {
  const kind = environmentKindOf(project);
  if (kind === "preview") {
    const db = await getDb();
    const row = await db.selectFrom("project_previews").select("pr_number").where("project_id", "=", project.id).executeTakeFirst();
    return environmentName("preview", row?.pr_number ?? null);
  }
  return environmentName(kind ?? "production", null);
}

/** The release online: the last deploy that worked, by its commit, or by its id for a ZIP. */
async function onlineRelease(projectId: string): Promise<string | null> {
  const db = await getDb();
  const row = await db
    .selectFrom("deployments")
    .select(["id", "commit_sha"])
    .where("project_id", "=", projectId)
    .where("status", "in", ["running", "superseded"])
    .orderBy("started_at", "desc")
    .limit(1)
    .executeTakeFirst();
  return row ? (row.commit_sha ?? row.id) : null;
}

export type ErrorEnvLayer = Record<ConnectionOrigin, EnvPair[]>;

const EMPTY: ErrorEnvLayer = { host: [], container: [] };

/** The `SENTRY_*` a project's app receives from the panel, per viewpoint; empty unless switched on. */
export async function errorEnvLayer(project: ProjectRow | undefined): Promise<ErrorEnvLayer> {
  if (!project) return EMPTY;
  const source = await readSource(project.environment_of ?? project.id);
  const settings = settingsOf(source);
  if (!source || !settings.enabled || !settings.injectEnv) return EMPTY;

  const addresses = await appAddresses();
  const [release, environment] = await Promise.all([onlineRelease(project.id), environmentOfProject(project)]);
  const key = source.public_key;
  const dsnId = String(source.dsn_id);
  const common: EnvPair[] = [{ key: "SENTRY_ENVIRONMENT", value: environment }];
  if (release) common.push({ key: "SENTRY_RELEASE", value: release });
  if (settings.browserKey) {
    const origin = browserOrigin(addresses, settings.tunnel);
    if (origin) common.push({ key: settings.browserKey, value: buildDsn(origin, key, dsnId) });
  }
  const layer = (origin: ConnectionOrigin): EnvPair[] => {
    const at = appOrigin(settings.dsnAddress, addresses, origin);
    return [...(at ? [{ key: "SENTRY_DSN", value: buildDsn(at, key, dsnId) }] : []), ...common];
  };
  return { host: layer("host"), container: layer("container") };
}

/**
 * The browser variable to propose for a project: what its `package.json`
 * says the framework reads, or null. Read from the version online.
 */
export function suggestedBrowserKey(appDir: string | null): BrowserKey | null {
  if (!appDir) return null;
  try {
    const pkg = JSON.parse(fs.readFileSync(path.join(appDir, "package.json"), "utf8")) as Record<string, unknown>;
    const deps = { ...(pkg.dependencies as object | undefined), ...(pkg.devDependencies as object | undefined) } as Record<string, unknown>;
    return browserKeyFor(deps);
  } catch {
    return null;
  }
}
