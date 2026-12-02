import crypto from "crypto";
import dns from "dns";
import fs from "fs";
import http from "http";
import path from "path";
import { getDb, nowIso } from "@/lib/db";
import { getEnv } from "@/lib/env";
import { getSetting } from "@/lib/settings";
import { PANEL_PUBLIC_URL_SETTING } from "@/lib/panel-url";
import { generateId } from "@/lib/utils";
import { readAccess, upstreamPort as upstreamPortOf } from "@/lib/access-columns";
import { compileRules } from "@/lib/ip-access";
import { checkDns, routingCouldHelp, unmatchedAddresses, type DnsCheck, type DnsState } from "@/lib/dns-check";
import { isInstantHostname, isPanelAddress } from "@/lib/proxy-names";
import type { PanelHostsTable, ProjectHostStatus, ProjectHostsTable } from "@/lib/db/schema";
import { certificateState, explainCertificateError } from "./certificate";
import { loadPanelHost, panelDomain, panelHostById, setPanelHost } from "./panel-store";
import { isCloudflareAddress, isPublicAddress, resolvePublicly, serverAddresses, type KnownAddresses } from "./dns";
import {
  PREVIOUS_SITES_DIR,
  STAGED_SITES_DIR,
  certbot,
  nginx,
  proxyProbeCache,
  recoverInterruptedSwap,
  setUpAsRoot,
  type ProxyProbe,
} from "./host";
import {
  CERTBOT_DIR,
  CHECK_PATH,
  CLOUDFLARE_HOOK_PATH,
  CLOUDFLARE_TOKEN_ENV,
  LOGS_DIR,
  SITES_DIR,
  blamedNames,
  certbotDeleteArgs,
  certbotFailure,
  certbotIssueArgs,
  certbotRenewArgs,
  certificatePaths,
  conflictingNames,
  htpasswdFileName,
  logPathBlamed,
  maintenanceFileName,
  panelHstsMaxAge,
  renderCloudflareHook,
  renderHtpasswd,
  renderPanelSite,
  renderSite,
  renewalChallenge,
  renewalConfPath,
  retargetUpstream,
  siteFileName,
  type Challenge,
  type PanelSiteInput,
  type SiteInput,
  type SiteErrorsTunnel,
  type SiteSleep,
  type SiteTraffic,
} from "./render";
import { tunnelProjects } from "@/services/errors/store";
import { cloudflareToken, cloudflareZones, linkDomains, type CloudflareZone } from "./cloudflare";
import { loadAllMaintenance, sitePageFor, type SitePage } from "@/services/maintenance";
import { loadTrafficSettings, saveTrafficSettings, trafficAvailability } from "@/services/traffic/settings";
import { loadWakeTargets } from "@/services/sleep/store";

export { publicAddresses, serverAddresses } from "./dns";

/**
 * Domains, end to end: the store says which names exist, this makes nginx and
 * certbot agree.
 *
 * Every change is applied the same way — render every block from the store,
 * swap the whole directory, `nginx -t`, reload, or put the previous directory
 * back. Nothing is edited in place, so a name that was deleted cannot linger
 * and a half-written file can never be what nginx loads.
 */

export const ACME_EMAIL_SETTING = "proxy_acme_email";

/** The last DNS verdict taken for a name, by the page or by the sweep. */
interface DnsSeen {
  state: DnsState;
  ready: boolean;
  at: number;
}

const globalRef = globalThis as typeof globalThis & {
  __runpanelProxyChain?: Promise<unknown>;
  /** The panel's name and HSTS as the last apply tried to write them — see `sweepWaiting`. */
  __runpanelPanelHstsTried?: { hostname: string; maxAge: number | null } | null;
  __runpanelProxyIssuing?: Set<string>;
  __runpanelProxyDnsSeen?: Map<string, DnsSeen>;
  __runpanelProxyDnsChecks?: Map<string, Promise<HostDnsReport>>;
  __runpanelProxyRenewTimer?: NodeJS.Timeout;
  __runpanelProxyRenewFirst?: NodeJS.Timeout;
  __runpanelProxyDnsTimer?: NodeJS.Timeout;
  /** When nginx last reloaded on the panel's word: it reopens every log then. */
  __runpanelProxyReloadedAt?: number;
  /** The projects whose names the last successful apply wrote with the wake: only they may sleep. */
  __runpanelProxySleepApplied?: Set<string>;
};

/** certbot only renews what is within 30 days of expiry; twice a day is what its own timer does. */
const RENEW_EVERY_MS = 12 * 60 * 60 * 1000;
const RENEW_FIRST_MS = 5 * 60 * 1000;

/**
 * How often a name still waiting for its record is looked up again: often
 * while it is new and someone is probably at their DNS provider, then less, so
 * a name nobody finished setting up costs two queries an hour, not thirty.
 */
const DNS_SWEEP_MS = 2 * 60 * 1000;
const MINUTE_MS = 60 * 1000;

function dnsRecheckAfter(ageMs: number): number {
  if (ageMs < 60 * MINUTE_MS) return 2 * MINUTE_MS;
  if (ageMs < 24 * 60 * MINUTE_MS) return 10 * MINUTE_MS;
  return 60 * MINUTE_MS;
}

const issuing = (globalRef.__runpanelProxyIssuing ??= new Set<string>());
const dnsSeen = (globalRef.__runpanelProxyDnsSeen ??= new Map<string, DnsSeen>());
const dnsChecks = (globalRef.__runpanelProxyDnsChecks ??= new Map<string, Promise<HostDnsReport>>());

/**
 * One apply at a time. Two overlapping ones would rename the same directory
 * under each other, and the loser's `nginx -t` would test the winner's files.
 */
function serialised<T>(task: () => Promise<T>): Promise<T> {
  const previous = globalRef.__runpanelProxyChain ?? Promise.resolve();
  const next = previous.catch(() => undefined).then(task);
  globalRef.__runpanelProxyChain = next.catch(() => undefined);
  return next;
}

export function newCheckToken(): string {
  return crypto.randomBytes(18).toString("base64url");
}

export function proxyProbe(fresh = false): Promise<ProxyProbe> {
  return proxyProbeCache.get({ fresh });
}

/** Whether nginx can take a configuration. Without certbot it serves HTTP only. */
export function canApply(found: ProxyProbe): boolean {
  return found.state === "ready" || found.state === "no-certbot";
}

export function isIssuing(hostId: string): boolean {
  return issuing.has(hostId);
}

/** One name as the pages show it. */
export function hostView(row: ProjectHostsTable & { project_name?: string }) {
  // A request in flight in this process outranks whatever the row says.
  const status = issuing.has(row.id) ? "issuing" : row.status;
  const certificate = certificateState(status, row.cert_expires_at);
  const seen = status === "pending" ? dnsSeen.get(row.id) : undefined;
  return {
    id: row.id,
    hostname: row.hostname,
    subdomain: row.subdomain,
    domainId: row.domain_id,
    projectId: row.project_id,
    projectName: row.project_name ?? null,
    status,
    /** `status` and the expiry read together: what a badge next to the name says. */
    certificate: certificate.state,
    certificateDaysLeft: certificate.daysLeft,
    lastError: row.last_error,
    /** `lastError` in plain words, when Let's Encrypt's own have a better reading. */
    explanation: status === "error" ? explainCertificateError(row.last_error) : null,
    applyError: row.apply_error,
    certExpiresAt: row.cert_expires_at,
    publicAccess: row.public_access === 1,
    // Who the password is for; the hash never leaves the server.
    authUser: row.auth_hash ? row.auth_user : null,
    /** The name it sends its visitors on to — the www twin of another of the project's names — or null. */
    redirectTo: row.redirect_to,
    /** What the last look at its DNS found, while it waits for a certificate. */
    dns: seen ? { state: seen.state, ready: seen.ready } : null,
    createdAt: row.created_at,
  };
}

export type HostView = ReturnType<typeof hostView>;

/** The panel's own name as its settings section shows it: the same certificate states as a project's. */
export function panelHostView(row: PanelHostsTable) {
  const status = issuing.has(row.id) ? "issuing" : row.status;
  const certificate = certificateState(status, row.cert_expires_at);
  const seen = status === "pending" ? dnsSeen.get(row.id) : undefined;
  return {
    id: row.id,
    hostname: row.hostname,
    status,
    certificate: certificate.state,
    certificateDaysLeft: certificate.daysLeft,
    lastError: row.last_error,
    explanation: status === "error" ? explainCertificateError(row.last_error) : null,
    applyError: row.apply_error,
    certExpiresAt: row.cert_expires_at,
    dns: seen ? { state: seen.state, ready: seen.ready } : null,
    /**
     * What nginx answers at `/.well-known/runpanel-check` for this name — on
     * port 80 to anyone already — so the owner's browser can tell it reached
     * this server and not another one.
     */
    checkToken: row.check_token,
    createdAt: row.created_at,
  };
}

export type PanelHostView = ReturnType<typeof panelHostView>;

/**
 * Why a name cannot be given to a project, or null. Which project holds it is
 * not said: it may be one the account cannot see.
 */
export async function addressProblem(hostname: string): Promise<string | null> {
  const db = await getDb();
  if (await db.selectFrom("project_hosts").select("id").where("hostname", "=", hostname).executeTakeFirst()) {
    return `${hostname} è già assegnato.`;
  }
  if (await db.selectFrom("panel_hosts").select("id").where("hostname", "=", hostname).executeTakeFirst()) {
    return `${hostname} è l'indirizzo HTTPS del pannello.`;
  }
  const panelUrl = await getSetting(PANEL_PUBLIC_URL_SETTING);
  if (panelUrl && URL.canParse(panelUrl) && new URL(panelUrl).hostname.toLowerCase() === hostname) {
    return `${hostname} è l'indirizzo del pannello.`;
  }
  return null;
}

/**
 * Why a name cannot be the panel's own, or null. Unlike a project's, the
 * panel's current public address is no reason: moving from
 * `http://pannello.esempio.it:3000` to `https://pannello.esempio.it` is the
 * very thing this is for.
 */
export async function panelAddressProblem(hostname: string): Promise<string | null> {
  if (isInstantHostname(hostname)) {
    return "Per il pannello serve un tuo dominio: gli indirizzi di prova come sslip.io restano senza HTTPS.";
  }
  const db = await getDb();
  if (await db.selectFrom("project_hosts").select("id").where("hostname", "=", hostname).executeTakeFirst()) {
    return `${hostname} è già l'indirizzo di un progetto: scegline un altro, o toglilo prima dal progetto.`;
  }
  return null;
}

/** A new name as the store keeps it: pending, with its own token, and no password. */
export function newHostRow(input: {
  projectId: string;
  domainId: string;
  subdomain: string;
  hostname: string;
  publicAccess: boolean;
  redirectTo?: string | null;
}): ProjectHostsTable {
  const now = nowIso();
  return {
    id: generateId(),
    project_id: input.projectId,
    domain_id: input.domainId,
    subdomain: input.subdomain,
    hostname: input.hostname,
    public_access: input.publicAccess ? 1 : 0,
    check_token: newCheckToken(),
    status: "pending",
    last_error: null,
    apply_error: null,
    cert_expires_at: null,
    auth_user: null,
    auth_hash: null,
    redirect_to: input.redirectTo ?? null,
    created_at: now,
    updated_at: now,
  };
}

/**
 * After names were added: their certificates once their DNS is right, or —
 * with nginx up but no certbot — at least their blocks, served over HTTP.
 * Without nginx they wait for the Domains page, whose setup asks for them.
 */
export async function serveNewHosts(hostIds: string[]): Promise<ProxyProbe> {
  const found = await proxyProbe();
  if (found.state === "ready") issueWhenReady(hostIds);
  else if (canApply(found)) applyProxySoon();
  return found;
}

function lastLines(output: string, count = 3): string {
  return output.split(/\r?\n/).filter(Boolean).slice(-count).join(" ").slice(0, 400);
}

async function loadHosts() {
  const db = await getDb();
  return db
    .selectFrom("project_hosts")
    .innerJoin("projects", "projects.id", "project_hosts.project_id")
    .innerJoin("domains", "domains.id", "project_hosts.domain_id")
    .select([
      "project_hosts.id",
      "project_hosts.hostname",
      "project_hosts.public_access",
      "project_hosts.auth_user",
      "project_hosts.auth_hash",
      "project_hosts.check_token",
      "project_hosts.status",
      "project_hosts.project_id",
      "project_hosts.redirect_to",
      "projects.port",
      "projects.access_mode",
      "projects.access_allow",
      "projects.access_port",
      "projects.live_port",
      "domains.cloudflare",
    ])
    // A project in the trash has given its names back; one left behind by a
    // trash cut short is still never served.
    .where("projects.trashed_at", "is", null)
    .orderBy("project_hosts.hostname")
    .execute();
}

type HostRow = Awaited<ReturnType<typeof loadHosts>>[number];

/**
 * Who else listens on each port: the panel, every service, every project, by
 * its public port and by the loopback one its gate moved it to.
 *
 * `port` is a number the project's `settings` grant may set to anything, and
 * nginx proxies to it with a valid certificate. Without this a name could
 * publish the panel itself, or another project's real listener past its allow
 * list. The value is the owning project, null for the panel and services.
 */
export async function claimedPorts(): Promise<Map<number, string | null>> {
  const db = await getDb();
  const [projects, services] = await Promise.all([
    db
      .selectFrom("projects")
      // The trash too: its ports stay taken, and a name may not proxy to one.
      .select(["id", "port", "access_port", "live_port"])
      .execute(),
    db
      .selectFrom("services")
      // The trash too: as above.
      .select(["port", "access_port"])
      .execute(),
  ]);
  const claimed = new Map<number, string | null>();
  const claim = (port: number | null, owner: string | null) => {
    if (!port) return;
    // A port two owners share is nobody's to proxy to.
    claimed.set(port, claimed.has(port) && claimed.get(port) !== owner ? null : owner);
  };
  claim(getEnv().port, null);
  claim(panelListenPort(), null);
  for (const service of services) {
    claim(service.port, null);
    claim(service.access_port, null);
  }
  for (const project of projects) {
    claim(project.port, project.id);
    claim(project.access_port, project.id);
    // Where a project deployed without downtime is published: nginx's upstream for it.
    claim(project.live_port, project.id);
  }
  return claimed;
}

/** Why a project may not be proxied to `port`, or null when the port is its own. */
export function upstreamConflict(claimed: Map<number, string | null>, projectId: string, port: number): string | null {
  if (!claimed.has(port) || claimed.get(port) === projectId) return null;
  return port === getEnv().port || port === panelListenPort()
    ? "La porta del progetto è quella del pannello: un nome non può pubblicarlo."
    : `La porta ${port} appartiene a un altro progetto o servizio: un nome può servire solo il proprio.`;
}

/**
 * The port the panel really listens on, which its own name is proxied to.
 *
 * Next records it once it is listening, and that beats `PORT`: a panel started
 * with `next start -p 4000` and no `PORT` would otherwise send nginx to 3000.
 */
export function panelListenPort(): number {
  const origin = process.env.__NEXT_PRIVATE_ORIGIN;
  if (origin && URL.canParse(origin)) {
    const url = new URL(origin);
    const port = url.port ? Number(url.port) : url.protocol === "https:" ? 443 : 80;
    if (Number.isInteger(port) && port > 0 && port < 65536) return port;
  }
  return getEnv().port;
}

function certificateOnDisk(hostname: string): { fullchain: string; privkey: string } | null {
  const paths = certificatePaths(hostname);
  return fs.existsSync(paths.fullchain) && fs.existsSync(paths.privkey) ? paths : null;
}

function certificateExpiry(fullchain: string): string | null {
  try {
    return new Date(new crypto.X509Certificate(fs.readFileSync(fullchain)).validTo).toISOString();
  } catch {
    return null;
  }
}

/**
 * The block for one name, or why there is none.
 *
 * The upstream is the app's real listener, not the port the gate holds: nginx
 * talks to it over loopback, which the gate would let through anyway, and
 * going straight there keeps the sites up while the panel restarts. So the
 * allow list has to be nginx's job — otherwise a restricted project would be
 * one domain away from open to everyone.
 *
 * A twin that only redirects gets neither the allow list nor the password:
 * it hands out nothing but the other name, which applies both — nor a log of
 * its own: its visitors are counted where it sends them.
 */
function siteFor(
  found: ProxyProbe,
  row: HostRow,
  withoutCertificate: boolean,
  claimed: Map<number, string | null>,
  redirect: SiteInput["redirect"] = null,
  page: SitePage | null = null,
  traffic: SiteTraffic | null = null,
  sleep: SiteSleep | null = null,
  errorsTunnel: SiteErrorsTunnel | null = null
): SiteInput | string {
  if (!row.port) return "Il progetto non ha una porta: non c'è niente da servire.";
  const access = readAccess(row);
  const allow =
    access.mode === "restricted" && !row.public_access && !redirect
      ? compileRules(access.allow).map((rule) => rule.text)
      : null;
  // A project deployed without downtime is on the loopback port of its live
  // container, which moves at every deploy (lib/zero-downtime.ts).
  const upstreamPort = upstreamPortOf(row, row.port);
  const conflict = upstreamConflict(claimed, row.project_id, upstreamPort);
  if (conflict) return conflict;

  return {
    hostname: row.hostname,
    upstreamPort,
    allow,
    certificate: withoutCertificate ? null : certificateOnDisk(row.hostname),
    checkToken: row.check_token,
    ipv6: found.ipv6,
    http2: found.nginx.http2,
    cloudflare: row.cloudflare === 1,
    auth: row.auth_user && row.auth_hash && !redirect ? { user: row.auth_user, hash: row.auth_hash } : null,
    redirect,
    // A twin only sends its visitors on: the page is the other name's business.
    maintenance: page && !redirect ? { planned: page.planned, bypassToken: page.bypassToken } : null,
    traffic: traffic && !redirect ? traffic : null,
    // The wake hands the request to the panel on this machine: a twin only redirects to a name that has it.
    sleep: sleep && !redirect ? sleep : null,
    // So does the tunnel of the app's errors (services/errors/ingest.ts).
    errorsTunnel: errorsTunnel && !redirect ? errorsTunnel : null,
  };
}

/** Whether the names of a project were last written with the wake, so nothing it sleeps through is unreachable. */
export function wakeApplied(projectId: string): boolean {
  return globalRef.__runpanelProxySleepApplied?.has(projectId) ?? false;
}

/**
 * The traffic statistics as this apply writes them, or null for blocks as
 * they were before them. Their directory first: the panel owns it, 0700, and
 * nginx's master (root) creates the files in it.
 */
async function trafficForApply(found: ProxyProbe): Promise<{ traffic: SiteTraffic | null; refused: string | null }> {
  const settings = await loadTrafficSettings();
  if (!settings.enabled || !trafficAvailability(found).supported) return { traffic: null, refused: null };
  try {
    fs.mkdirSync(LOGS_DIR, { recursive: true, mode: 0o700 });
    fs.chmodSync(LOGS_DIR, 0o700);
  } catch (err) {
    return { traffic: null, refused: `il pannello non può creare ${LOGS_DIR} (${err instanceof Error ? err.message : String(err)})` };
  }
  return { traffic: { copyToNginxLog: settings.copyToNginxLog }, refused: null };
}

/**
 * nginx would not write the logs, or their directory could not be made: the
 * statistics go off by themselves and say why, so the next apply — any
 * change at all — is not refused for the same reason.
 */
async function refuseTraffic(reason: string): Promise<string> {
  const settings = await loadTrafficSettings();
  const problem = `Statistiche del traffico spente: ${reason}`;
  await saveTrafficSettings({ ...settings, enabled: false, problem });
  return problem;
}

function markReloaded(): void {
  globalRef.__runpanelProxyReloadedAt = Date.now();
}

/** When nginx last reloaded on the panel's word (0: not since this process started). */
export function lastProxyReload(): number {
  return globalRef.__runpanelProxyReloadedAt ?? 0;
}

/** Write the new set beside the live one and swap them; the old one stays until committed. */
function stage(files: Map<string, string>): { commit: () => void; rollback: () => void } {
  // Before anything is removed: after a swap cut short, the previous set is the only copy.
  recoverInterruptedSwap();
  fs.rmSync(STAGED_SITES_DIR, { recursive: true, force: true });
  fs.rmSync(PREVIOUS_SITES_DIR, { recursive: true, force: true });
  fs.mkdirSync(STAGED_SITES_DIR, { mode: 0o755 });
  for (const [name, content] of files) {
    fs.writeFileSync(path.join(STAGED_SITES_DIR, name), content, { mode: 0o644 });
  }
  fs.renameSync(SITES_DIR, PREVIOUS_SITES_DIR);
  fs.renameSync(STAGED_SITES_DIR, SITES_DIR);

  return {
    commit() {
      fs.rmSync(PREVIOUS_SITES_DIR, { recursive: true, force: true });
    },
    rollback() {
      fs.rmSync(SITES_DIR, { recursive: true, force: true });
      fs.renameSync(PREVIOUS_SITES_DIR, SITES_DIR);
    },
  };
}

export interface ApplyResult {
  ok: boolean;
  message: string;
  /** The traffic statistics were on and this apply turned them off: why. */
  trafficRefused?: string;
}

/** The panel's own name as the apply needs it. */
interface PanelSite {
  row: PanelHostsTable;
  cloudflare: boolean;
  /** It is the panel's public address: HSTS goes on. */
  adopted: boolean;
}

async function loadPanelSite(): Promise<PanelSite | null> {
  const row = await loadPanelHost();
  if (!row) return null;
  const [domain, publicUrl] = await Promise.all([panelDomain(row.hostname), getSetting(PANEL_PUBLIC_URL_SETTING)]);
  return { row, cloudflare: domain?.cloudflare ?? false, adopted: isPanelAddress(publicUrl, row.hostname) };
}

/**
 * The panel's block. No allow list and no password: the panel's sign-in is
 * the gate, exactly as on its own port — a second gate here would only be one
 * more way to lock its owner out.
 */
function panelSiteFor(found: ProxyProbe, panel: PanelSite, withoutCertificate: boolean): PanelSiteInput {
  return {
    hostname: panel.row.hostname,
    upstreamPort: panelListenPort(),
    certificate: withoutCertificate ? null : certificateOnDisk(panel.row.hostname),
    checkToken: panel.row.check_token,
    ipv6: found.ipv6,
    http2: found.nginx.http2,
    cloudflare: panel.cloudflare,
    hstsMaxAge: panelHstsMaxAge(panel.adopted, panel.row.adopted_at),
  };
}

const PANEL_TAKEN = "È l'indirizzo HTTPS del pannello: scegline un altro per il progetto.";

async function writeAndReload(found: ProxyProbe): Promise<ApplyResult> {
  const [allRows, claimed, panel, maintenance, logs, wakeTargets, tunnels] = await Promise.all([
    loadHosts(),
    claimedPorts(),
    loadPanelSite(),
    loadAllMaintenance(),
    trafficForApply(found),
    loadWakeTargets(),
    tunnelProjects(),
  ]);
  const panelPort = panelListenPort();
  const sleepOf = (projectId: string): SiteSleep | null => {
    const target = wakeTargets.get(projectId);
    return target ? { panelPort, token: target.token } : null;
  };
  const tunnelOf = (projectId: string): SiteErrorsTunnel | null => (tunnels.has(projectId) ? { panelPort } : null);
  let traffic = logs.traffic;
  let trafficRefused = logs.refused ? await refuseTraffic(logs.refused) : undefined;
  // One page per project, rendered once whatever the number of its names and of attempts below.
  const pages = new Map<string, SitePage | null>();
  const pageOf = (projectId: string): SitePage | null => {
    if (!pages.has(projectId)) pages.set(projectId, sitePageFor(maintenance.get(projectId)));
    return pages.get(projectId) ?? null;
  };
  const panelName = panel?.row.hostname ?? null;
  if (!panel) globalRef.__runpanelPanelHstsTried = null;
  // A project's name that is also the panel's — a restored backup, two
  // requests that crossed — is the project's to give up: the panel's block is
  // a way in, and both would be one file.
  const shadowed = new Set(allRows.filter((row) => row.hostname === panelName).map((row) => row.id));
  const rows = allRows.filter((row) => !shadowed.has(row.id));
  const ours = new Set([...rows.map((row) => row.hostname), ...(panelName ? [panelName] : [])]);
  const byId = new Map(rows.map((row) => [row.id, row]));
  // The names that serve the app first: a twin's block says where it sends
  // visitors, and over which scheme, so it is written after its target's.
  const ordered = [...rows.filter((row) => !row.redirect_to), ...rows.filter((row) => row.redirect_to)];
  /** Not served at all, and why. */
  const left = new Map<string, string>();
  /** Served over HTTP only, because nginx could not load the certificate. */
  const httpOnly = new Map<string, string>();

  // Each failed test that nginx blames on one of these names sets that name
  // aside and tries again, so one broken name cannot hold back the rest. A
  // refusal it blames on nothing of ours is the operator's nginx being broken,
  // and nothing gets applied over it. One more try for the traffic logs, which
  // nginx may refuse for every name at once.
  for (let attempt = 0; attempt <= ours.size + 1; attempt++) {
    const files = new Map<string, string>();
    const written = new Map<string, SiteInput>();
    /** The projects this attempt writes with the wake. */
    const sleeping = new Set<string>();
    if (panel && panelName && !left.has(panelName)) {
      try {
        const site = panelSiteFor(found, panel, httpOnly.has(panelName));
        globalRef.__runpanelPanelHstsTried = { hostname: panelName, maxAge: site.certificate ? site.hstsMaxAge : null };
        files.set(siteFileName(panelName), renderPanelSite(site));
      } catch (err) {
        // A row the renderer refuses must not take every project's name down with it.
        left.set(panelName, `Il blocco del pannello non è valido: ${err instanceof Error ? err.message : String(err)}`);
      }
    }
    for (const row of ordered) {
      if (left.has(row.hostname)) continue;
      let redirect: SiteInput["redirect"] = null;
      if (row.redirect_to) {
        const target = byId.get(row.redirect_to);
        const targetSite = target ? written.get(target.id) : undefined;
        if (!target || !targetSite) {
          // Sending visitors to a name nginx does not serve would be a redirect into nothing.
          left.set(
            row.hostname,
            target
              ? `Rimanda a ${target.hostname}, che ora non è servito: si sistema da solo quando torna.`
              : "Rimandava a un indirizzo che non c'è più: rimuovilo."
          );
          continue;
        }
        redirect = { hostname: target.hostname, https: targetSite.certificate !== null };
      }
      const page = pageOf(row.project_id);
      const site = siteFor(found, row, httpOnly.has(row.hostname), claimed, redirect, page, traffic, sleepOf(row.project_id), tunnelOf(row.project_id));
      if (typeof site === "string") {
        left.set(row.hostname, site);
        continue;
      }
      written.set(row.id, site);
      if (site.sleep) sleeping.add(row.project_id);
      files.set(siteFileName(row.hostname), renderSite(site));
      if (site.auth) files.set(htpasswdFileName(row.hostname), renderHtpasswd(site.auth));
      if (site.maintenance && page) files.set(maintenanceFileName(row.hostname), page.html);
    }

    const swap = stage(files);
    const test = await nginx(found, "test");
    const fresh = (name: string) => ours.has(name) && !left.has(name);
    const conflicts = conflictingNames(test.output).filter(fresh);

    if (test.ok && conflicts.length === 0) {
      const reload = await nginx(found, "reload");
      if (!reload.ok) {
        swap.rollback();
        return { ok: false, message: `nginx non si è ricaricato: ${lastLines(reload.output)}`, trafficRefused };
      }
      swap.commit();
      markReloaded();
      globalRef.__runpanelProxySleepApplied = sleeping;
      await recordApplied(allRows, left, httpOnly, shadowed);
      if (panel) await recordPanelApplied(panel.row, left, httpOnly);
      return {
        ok: true,
        message: left.size === 0 ? "Configurazione applicata." : `Applicata, tranne ${[...left.keys()].join(", ")}.`,
        trafficRefused,
      };
    }

    swap.rollback();
    // The logs' directory, not a name: the statistics go, the names stay.
    if (!test.ok && traffic && logPathBlamed(test.output)) {
      traffic = null;
      trafficRefused = await refuseTraffic(`nginx non può scrivere i log (${lastLines(test.output, 1)})`);
      continue;
    }
    const blamed = test.ok ? { blocks: [], certificates: [] } : blamedNames(test.output);
    const certificates = blamed.certificates.filter((name) => fresh(name) && !httpOnly.has(name));
    const blocks = blamed.blocks.filter(fresh);
    if (conflicts.length === 0 && certificates.length === 0 && blocks.length === 0) {
      return { ok: false, message: `nginx ha rifiutato la configurazione: ${lastLines(test.output)}`, trafficRefused };
    }

    for (const name of conflicts) {
      left.set(name, "Questo indirizzo lo serve già un'altra configurazione di nginx: toglilo da lì o scegline un altro.");
    }
    for (const name of certificates) {
      httpOnly.set(
        name,
        name === panelName
          ? "nginx non riesce a caricare il certificato del pannello: disattiva l'HTTPS del pannello e riattivalo per averne uno nuovo. Il pannello intanto resta sul suo indirizzo di sempre."
          : "nginx non riesce a caricare il certificato di questo indirizzo, quindi è servito in HTTP. Rimuovi l'indirizzo e aggiungilo di nuovo per averne uno nuovo."
      );
    }
    for (const name of blocks) {
      left.set(name, `nginx rifiuta il blocco di questo indirizzo: ${lastLines(test.output, 1)}`);
    }
  }
  return { ok: false, message: "nginx ha rifiutato la configurazione.", trafficRefused };
}

/** What the apply did to each name, and the certificate each one has on disk now. */
async function recordApplied(
  rows: HostRow[],
  left: Map<string, string>,
  httpOnly: Map<string, string>,
  shadowed: ReadonlySet<string> = new Set()
): Promise<void> {
  const db = await getDb();
  const now = nowIso();
  for (const row of rows) {
    const reason = shadowed.has(row.id) ? PANEL_TAKEN : (left.get(row.hostname) ?? httpOnly.get(row.hostname) ?? null);
    const certificate = reason ? null : certificateOnDisk(row.hostname);
    const update: Partial<ProjectHostsTable> = { apply_error: reason, updated_at: now };
    if (certificate) {
      Object.assign(update, { status: "active", last_error: null, cert_expires_at: certificateExpiry(certificate.fullchain) });
    } else if (row.status === "active") {
      // It was served over HTTPS and its files are gone: it needs a new one.
      Object.assign(update, { status: "pending", cert_expires_at: null });
    }
    await db.updateTable("project_hosts").set(update).where("id", "=", row.id).execute();
  }
}

/** The same for the panel's own name. A row turned off meanwhile updates nothing, and its block goes at the next apply. */
async function recordPanelApplied(row: PanelHostsTable, left: Map<string, string>, httpOnly: Map<string, string>): Promise<void> {
  const reason = left.get(row.hostname) ?? httpOnly.get(row.hostname) ?? null;
  const certificate = reason ? null : certificateOnDisk(row.hostname);
  const update: Partial<PanelHostsTable> = { apply_error: reason };
  if (certificate) {
    Object.assign(update, { status: "active", last_error: null, cert_expires_at: certificateExpiry(certificate.fullchain) });
  } else if (row.status === "active") {
    Object.assign(update, { status: "pending", cert_expires_at: null });
  }
  await setPanelHost(row.id, update);
}

/** Make nginx serve exactly what the store says. Safe to call after any change. */
export function applyProxy(): Promise<ApplyResult> {
  return serialised(async () => {
    const found = await proxyProbe();
    if (!canApply(found)) return { ok: false, message: found.detail };
    try {
      return await writeAndReload(found);
    } catch (err) {
      return { ok: false, message: err instanceof Error ? err.message : String(err) };
    }
  });
}

/**
 * nginx opens the names' logs again, after the traffic reader moved them to
 * `.1`: a reload, the one thing the panel may ask of nginx besides `-t`, in
 * the same queue as the applies so it never lands in the middle of one.
 */
export function reopenAccessLogs(): Promise<ApplyResult> {
  return serialised(async () => {
    const found = await proxyProbe();
    if (!canApply(found)) return { ok: false, message: found.detail };
    const reload = await nginx(found, "reload");
    if (!reload.ok) return { ok: false, message: `nginx non si è ricaricato: ${lastLines(reload.output)}` };
    markReloaded();
    return { ok: true, message: "nginx ha riaperto i log." };
  });
}

/**
 * Apply after a change elsewhere — a port, an access rule, a deleted project —
 * without making that change wait for, or fail on, nginx.
 */
export function applyProxySoon(): void {
  void applyProxy().then((result) => {
    if (!result.ok) console.warn(`[proxy] ${result.message}`);
  });
}

/** Every file of the live set, as it is on disk now. */
function readSites(): Map<string, string> {
  const files = new Map<string, string>();
  for (const name of fs.readdirSync(SITES_DIR)) {
    const file = path.join(SITES_DIR, name);
    if (fs.statSync(file).isFile()) files.set(name, fs.readFileSync(file, "utf8"));
  }
  return files;
}

export interface UpstreamSwitch {
  ok: boolean;
  message: string;
  /** nginx took the new upstream, the store could not record it, and nginx could not be put back. */
  stuck?: boolean;
}

/**
 * The switch of a deploy without downtime: every block of the project sent
 * to `port`, and nothing else changed (lib/zero-downtime.ts).
 *
 * Not an ordinary apply. That one renders everything from the store and,
 * when nginx refuses a block, sets the name aside and applies the rest — here
 * that would take the app offline to put a new version online. So the set on
 * disk is copied with only the project's `proxy_pass` lines moved, tested,
 * and reloaded; anything nginx refuses leaves the old set and the old
 * upstream exactly as they were, and the caller removes the new container.
 *
 * `commit` records the new port in the store, and runs inside the apply
 * chain right after the reload: an apply queued meanwhile renders from the
 * store, and must not find the old port there and send nginx back to the
 * container that is about to go. If it fails, nginx is put back too.
 */
export function switchProjectUpstream(projectId: string, port: number, commit: () => Promise<void>): Promise<UpstreamSwitch> {
  return serialised(async () => {
    const found = await proxyProbe();
    if (!canApply(found)) return { ok: false, message: `nginx non è pronto: ${found.detail}` };

    let current: Map<string, string>;
    const next = new Map<string, string>();
    let moved = 0;
    try {
      const db = await getDb();
      const hosts = await db.selectFrom("project_hosts").select("hostname").where("project_id", "=", projectId).execute();
      recoverInterruptedSwap();
      current = readSites();
      for (const [name, content] of current) next.set(name, content);
      for (const { hostname } of hosts) {
        const file = siteFileName(hostname);
        const block = current.get(file);
        if (block === undefined) continue;
        const retargeted = retargetUpstream(block, port);
        // A twin that only redirects has no upstream; one already there needs nothing.
        if (retargeted === null || retargeted === block) continue;
        next.set(file, retargeted);
        moved++;
      }
    } catch (err) {
      return { ok: false, message: `Configurazione di nginx non leggibile: ${err instanceof Error ? err.message : String(err)}` };
    }

    if (moved === 0) {
      // Nothing on disk sends the project anywhere else — no block yet, or
      // every block already on `port`. The store is what the next apply
      // renders from, so recording the port is the whole switch.
      try {
        await commit();
      } catch (err) {
        return { ok: false, message: `Il nuovo stato non è stato salvato: ${err instanceof Error ? err.message : String(err)}` };
      }
      return { ok: true, message: "nginx non aveva blocchi da spostare per questo progetto: il prossimo aggiornamento lo manda sulla nuova versione." };
    }

    const swap = stage(next);
    const test = await nginx(found, "test");
    if (!test.ok) {
      swap.rollback();
      return { ok: false, message: `nginx ha rifiutato il passaggio alla nuova versione: ${lastLines(test.output)}` };
    }
    const reload = await nginx(found, "reload");
    if (!reload.ok) {
      swap.rollback();
      return { ok: false, message: `nginx non si è ricaricato sulla nuova versione: ${lastLines(reload.output)}` };
    }
    swap.commit();
    markReloaded();

    try {
      await commit();
    } catch (err) {
      const why = err instanceof Error ? err.message : String(err);
      const back = stage(current);
      const reverted = await nginx(found, "reload");
      if (reverted.ok) {
        back.commit();
        return { ok: false, message: `Il nuovo stato non è stato salvato (${why}): nginx è tornato sulla versione di prima.` };
      }
      // Leave on disk what nginx is serving: the new upstream.
      back.rollback();
      return { ok: false, stuck: true, message: `Il nuovo stato non è stato salvato (${why}) e nginx non è tornato indietro.` };
    }
    return {
      ok: true,
      message: `nginx ora manda le richieste alla nuova versione (127.0.0.1:${port}): configurazione verificata con nginx -t e ricaricata.`,
    };
  });
}

export interface RoutingCheck {
  reaches: boolean;
  addresses: string[];
  detail: string;
}

/**
 * Does the name reach this nginx? Asked of the name itself, over HTTP, for the
 * token only this server's block answers — which is the one question the
 * operator has, and works the same behind NAT as on a public address.
 *
 * Only advisory: a server that cannot reach its own public address (NAT
 * without hairpinning) fails this and still gets its certificate, because
 * Let's Encrypt asks from outside.
 */
export async function checkRouting(hostname: string, token: string, timeoutMs = 5_000): Promise<RoutingCheck> {
  let addresses: string[] = [];
  try {
    addresses = (await dns.promises.lookup(hostname, { all: true })).map((entry) => entry.address);
  } catch {
    return { reaches: false, addresses, detail: `${hostname} non risolve: manca il record DNS.` };
  }

  try {
    const res = await fetch(`http://${hostname}${CHECK_PATH}`, {
      signal: AbortSignal.timeout(timeoutMs),
      redirect: "manual",
      cache: "no-store",
    });
    const body = (await res.text()).trim();
    if (res.ok && body === token) {
      return { reaches: true, addresses, detail: `${hostname} arriva a questo server.` };
    }
    return {
      reaches: false,
      addresses,
      detail: `${hostname} risolve a ${addresses.join(", ")}, ma lì risponde un altro server.`,
    };
  } catch {
    return {
      reaches: false,
      addresses,
      detail: `${hostname} risolve a ${addresses.join(", ")}, ma da qui non risponde. Se il server è dietro NAT può essere normale.`,
    };
  }
}

export interface HostDnsReport {
  hostId: string;
  hostname: string;
  check: DnsCheck;
  server: KnownAddresses;
  /** Who answered: the public resolvers, or this machine's own when those were out of reach. */
  via: "public" | "system";
  resolvers: string[];
  /** The routing check's answer, when it was asked. */
  reaches: boolean | null;
  checkedAt: string;
}

/** What a look at a name's DNS needs to know about it. */
export interface DnsSubject {
  id: string;
  hostname: string;
  check_token: string;
  apply_error: string | null;
  /** 0 | 1, from its domain. */
  cloudflare: number;
}

/**
 * Whether `address`, asked for `hostname` on port 80 the way Let's Encrypt
 * asks, hands back this nginx's token. One address at a time, rather than a
 * fetch of the name: that would go through this machine's resolver — an
 * `/etc/hosts` line, a split-horizon DNS — and over whichever family it
 * likes, and prove nothing about the address the rest of the internet gets.
 */
export function answersToken(address: string, hostname: string, token: string, timeoutMs: number, port = 80): Promise<boolean> {
  return new Promise((resolve) => {
    const req = http.request(
      {
        host: address,
        port,
        path: CHECK_PATH,
        method: "GET",
        headers: { Host: hostname },
        timeout: timeoutMs,
        signal: AbortSignal.timeout(timeoutMs),
      },
      (res) => {
        let body = "";
        res.setEncoding("utf8");
        res.on("data", (chunk: string) => {
          if (body.length < 256) body += chunk;
        });
        res.on("end", () => resolve(res.statusCode === 200 && body.trim() === token));
        res.on("error", () => resolve(false));
      }
    );
    req.on("timeout", () => req.destroy());
    req.on("error", () => resolve(false));
    req.end();
  });
}

/**
 * Every address the name resolves to that the server does not know as its
 * own, each asked for the token. A private or loopback address never counts:
 * it would answer from here and from nowhere else.
 */
async function everyAddressReaches(addresses: string[], hostname: string, token: string): Promise<boolean> {
  if (addresses.length === 0 || addresses.length > 6) return false;
  if (!addresses.every((address) => isPublicAddress(address, address.includes(":") ? "IPv6" : "IPv4"))) return false;
  const answers = await Promise.all(addresses.map((address) => answersToken(address, hostname, token, 4_000)));
  return answers.every(Boolean);
}

async function takeDnsReport(subject: DnsSubject, found: ProxyProbe, fresh: boolean): Promise<HostDnsReport> {
  const [answers, server] = await Promise.all([resolvePublicly(subject.hostname), serverAddresses(fresh)]);
  const input = {
    a: answers.a,
    aaaa: answers.aaaa,
    server,
    cloudflareLinked: subject.cloudflare === 1,
    isCloudflareAddress,
  };
  let check = checkDns(input);
  let reaches: boolean | null = null;
  // Only a name nginx serves can hand its token back.
  if (routingCouldHelp(check) && canApply(found) && !subject.apply_error) {
    reaches = await everyAddressReaches(unmatchedAddresses(check), subject.hostname, subject.check_token);
    if (reaches) check = checkDns({ ...input, reaches });
  }
  dnsSeen.set(subject.id, { state: check.state, ready: check.ready, at: Date.now() });
  return {
    hostId: subject.id,
    hostname: subject.hostname,
    check,
    server,
    via: answers.via,
    resolvers: answers.servers,
    reaches,
    checkedAt: nowIso(),
  };
}

/**
 * Look a name up now. Two pages polling the same name share one look instead
 * of doubling the queries; nothing is kept once it is answered, so the next
 * question gets a new answer.
 */
export function hostDnsReport(subject: DnsSubject, found: ProxyProbe, fresh = false): Promise<HostDnsReport> {
  const running = dnsChecks.get(subject.id);
  if (running) return running;
  const report = takeDnsReport(subject, found, fresh).finally(() => dnsChecks.delete(subject.id));
  dnsChecks.set(subject.id, report);
  return report;
}

/** These names, or every one still waiting for its first certificate. */
async function loadDnsSubjects(hostIds?: string[]) {
  const db = await getDb();
  let query = db
    .selectFrom("project_hosts")
    .innerJoin("domains", "domains.id", "project_hosts.domain_id")
    .select([
      "project_hosts.id",
      "project_hosts.hostname",
      "project_hosts.check_token",
      "project_hosts.apply_error",
      "project_hosts.status",
      "project_hosts.created_at",
      "domains.cloudflare",
    ]);
  query = hostIds ? query.where("project_hosts.id", "in", hostIds) : query.where("project_hosts.status", "=", "pending");
  return query.execute();
}

/**
 * Ask for these names' certificates once their DNS leads here, in the
 * background. A name that is not ready yet stays pending and the sweep looks
 * again, so adding an address before its record exists no longer spends one
 * of the failed validations Let's Encrypt allows per name and hour.
 */
export function issueWhenReady(hostIds: string[]): void {
  if (hostIds.length === 0) return;
  void (async () => {
    const found = await proxyProbe();
    if (found.state !== "ready") return;
    // The HTTP blocks first: the routing check below needs them live.
    await applyProxy();
    for (const subject of await loadDnsSubjects(hostIds)) {
      // An instant name stays on HTTP: there is no certificate to wait for.
      if (subject.status !== "pending" || issuing.has(subject.id) || isInstantHostname(subject.hostname)) continue;
      const report = await hostDnsReport(subject, found);
      if (report.check.ready) issueCertificate(subject.id);
    }
  })().catch((err) => console.warn(`[proxy] ${err instanceof Error ? err.message : String(err)}`));
}

/** The panel's name as the DNS check needs it, with its domain's Cloudflare link read now. */
export async function panelDnsSubject(row: PanelHostsTable): Promise<DnsSubject> {
  const domain = await panelDomain(row.hostname);
  return {
    id: row.id,
    hostname: row.hostname,
    check_token: row.check_token,
    apply_error: row.apply_error,
    cloudflare: domain?.cloudflare ? 1 : 0,
  };
}

/** The same gate for the panel's own name: its block now, its certificate once its record leads here. */
export function issuePanelWhenReady(): void {
  void (async () => {
    const found = await proxyProbe();
    if (found.state !== "ready") return;
    await applyProxy();
    const row = await loadPanelHost();
    if (!row || row.status !== "pending" || issuing.has(row.id)) return;
    const report = await hostDnsReport(await panelDnsSubject(row), found);
    if (report.check.ready) issuePanelCertificate();
  })().catch((err) => console.warn(`[proxy] ${err instanceof Error ? err.message : String(err)}`));
}

/**
 * Whether a name still waiting is due for another look, and the look: the
 * answer a page took a moment ago is as good as one taken now.
 */
async function lookAgain(subject: DnsSubject, createdAt: string, found: ProxyProbe, now: number): Promise<boolean> {
  const age = now - Date.parse(createdAt);
  const seen = dnsSeen.get(subject.id);
  if (seen && now - seen.at < dnsRecheckAfter(Number.isNaN(age) ? 0 : age)) return seen.ready;
  return (await hostDnsReport(subject, found)).check.ready;
}

/**
 * The panel's HSTS follows its public address setting, which can also change
 * from the settings form or the API without anything here being told — and
 * steps up a week after adoption. Whenever what the block would say now is
 * not what the last apply tried to write, apply again: within one sweep.
 * Compared with what was tried rather than what succeeded, so an nginx that
 * refuses every apply is not asked again every two minutes.
 */
async function syncPanelHsts(found: ProxyProbe): Promise<void> {
  const panel = await loadPanelSite();
  // Set aside by the last apply — its certificate unreadable, its name served elsewhere: another changes nothing.
  if (!panel || panel.row.apply_error) return;
  const site = panelSiteFor(found, panel, false);
  const want = site.certificate ? site.hstsMaxAge : null;
  const tried = globalRef.__runpanelPanelHstsTried;
  if (!tried || tried.hostname !== panel.row.hostname || tried.maxAge !== want) applyProxySoon();
}

/** Every name waiting for its first certificate, looked at when it is due. */
async function sweepWaiting(): Promise<void> {
  const found = await proxyProbe();
  if (canApply(found)) await syncPanelHsts(found).catch(() => undefined);
  if (found.state !== "ready") return;
  const now = Date.now();
  for (const [id, seen] of dnsSeen) {
    if (now - seen.at > 24 * 60 * MINUTE_MS) dnsSeen.delete(id);
  }
  for (const subject of await loadDnsSubjects()) {
    if (subject.status !== "pending" || subject.apply_error || issuing.has(subject.id)) continue;
    // Nothing to wait for, and sslip.io need not be asked about it every hour.
    if (isInstantHostname(subject.hostname)) continue;
    if (await lookAgain(subject, subject.created_at, found, now)) issueCertificate(subject.id);
  }
  const panel = await loadPanelHost();
  if (panel && panel.status === "pending" && !panel.apply_error && !issuing.has(panel.id)) {
    if (await lookAgain(await panelDnsSubject(panel), panel.created_at, found, now)) issuePanelCertificate();
  }
}

async function setHost(hostId: string, values: Partial<ProjectHostsTable>): Promise<void> {
  const db = await getDb();
  await db
    .updateTable("project_hosts")
    .set({ ...values, updated_at: nowIso() })
    .where("id", "=", hostId)
    .execute();
}

/**
 * What certbot needs for a domain on Cloudflare: its hook, written again, and
 * the token for its environment. Null without a token the panel can read.
 */
async function cloudflareEnv(): Promise<Record<string, string> | null> {
  const token = await cloudflareToken();
  if (!token) return null;
  fs.mkdirSync(CERTBOT_DIR, { recursive: true, mode: 0o700 });
  fs.writeFileSync(CLOUDFLARE_HOOK_PATH, renderCloudflareHook(), { mode: 0o600 });
  return { [CLOUDFLARE_TOKEN_ENV]: token };
}

function readText(file: string): string {
  try {
    return fs.readFileSync(file, "utf8");
  } catch {
    return "";
  }
}

/**
 * What a certificate request needs to know of, and do to, the name it is for:
 * a project's, or the panel's own. One request, two stores.
 */
interface IssueTarget {
  id: string;
  /** The name as it is now, with its domain's Cloudflare link; null once it is gone. */
  load(): Promise<{ hostname: string; check_token: string; cloudflare: number } | null>;
  /** Why the last apply left it out: null when it is served, undefined when it is gone. */
  applyError(): Promise<string | null | undefined>;
  set(values: { status: ProjectHostStatus; last_error: string | null }): Promise<void>;
}

function projectTarget(hostId: string): IssueTarget {
  return {
    id: hostId,
    async load() {
      const db = await getDb();
      const row = await db
        .selectFrom("project_hosts")
        .innerJoin("domains", "domains.id", "project_hosts.domain_id")
        .select(["project_hosts.hostname", "project_hosts.check_token", "domains.cloudflare"])
        .where("project_hosts.id", "=", hostId)
        .executeTakeFirst();
      return row ?? null;
    },
    async applyError() {
      const db = await getDb();
      const row = await db.selectFrom("project_hosts").select("apply_error").where("id", "=", hostId).executeTakeFirst();
      return row ? row.apply_error : undefined;
    },
    set: (values) => setHost(hostId, values),
  };
}

function panelTarget(id: string): IssueTarget {
  return {
    id,
    async load() {
      const row = await panelHostById(id);
      if (!row) return null;
      const domain = await panelDomain(row.hostname);
      return { hostname: row.hostname, check_token: row.check_token, cloudflare: domain?.cloudflare ? 1 : 0 };
    },
    async applyError() {
      const row = await panelHostById(id);
      return row ? row.apply_error : undefined;
    },
    set: (values) => setPanelHost(id, values),
  };
}

async function issue(target: IssueTarget): Promise<void> {
  const row = await target.load();
  if (!row) return;
  // Under a shared service no certificate is asked for — see `isInstantHostname`.
  // Back to pending, which is what the page reads as "HTTP only".
  if (isInstantHostname(row.hostname)) {
    await target.set({ status: "pending", last_error: null });
    return;
  }

  const found = await proxyProbe();
  if (found.state !== "ready") {
    await target.set({ status: "error", last_error: found.detail });
    return;
  }
  await target.set({ status: "issuing", last_error: null });

  // The HTTP block has to be live before Let's Encrypt comes for the challenge.
  const applied = await applyProxy();
  const served = await target.applyError();
  if (served === undefined) return;
  if (!applied.ok || served) {
    await target.set({ status: "error", last_error: served ?? applied.message });
    return;
  }

  // On Cloudflare the proof is a TXT record, so the name does not have to reach
  // this server for it — and behind Cloudflare's proxy it would not.
  const challenge: Challenge = row.cloudflare === 1 ? "cloudflare" : "http";
  const env = challenge === "cloudflare" ? await cloudflareEnv() : null;
  if (challenge === "cloudflare" && !env) {
    await target.set({
      status: "error",
      last_error: "Il dominio è su Cloudflare, ma il pannello non ha più il token: ricollegalo dalla pagina Domini.",
    });
    return;
  }
  const routing = challenge === "http" ? await checkRouting(row.hostname, row.check_token) : null;
  const email = (await getSetting(ACME_EMAIL_SETTING))?.trim() || null;
  const result = await certbot(found, certbotIssueArgs(row.hostname, email, challenge), env ?? undefined);

  // Gone, or the panel's name turned off and another chosen, while certbot was working.
  const still = await target.load();
  if (!still || still.hostname !== row.hostname) {
    // Nothing is left to use what it issued — unless the same name was given back meanwhile, which this checks.
    if (result.ok) forgetCertificate(row.hostname);
    return;
  }
  if (!result.ok) {
    const why = certbotFailure(result.output);
    await target.set({ status: "error", last_error: !routing || routing.reaches ? why : `${routing.detail} ${why}` });
    return;
  }

  // Now with the certificate: the same apply writes the HTTPS block and marks it active.
  const withTls = await applyProxy();
  if (!withTls.ok) await target.set({ status: "error", last_error: withTls.message });
}

function startIssue(target: IssueTarget): void {
  if (issuing.has(target.id)) return;
  issuing.add(target.id);
  void issue(target)
    .catch(async (err) => {
      await target.set({ status: "error", last_error: err instanceof Error ? err.message : String(err) }).catch(() => undefined);
    })
    .finally(() => issuing.delete(target.id));
}

/**
 * Ask for a certificate in the background. A request takes seconds to a
 * minute, so the route answers at once and the page follows `status`.
 */
export function issueCertificate(hostId: string): void {
  startIssue(projectTarget(hostId));
}

/** The same for the panel's own name, whichever row it is now. */
export function issuePanelCertificate(): void {
  void loadPanelHost()
    .then((row) => {
      if (row) startIssue(panelTarget(row.id));
    })
    .catch(() => undefined);
}

/**
 * Every name still waiting for its first certificate — after the proxy is set
 * up, for instance. Each is asked for once its DNS leads here.
 */
export async function issuePending(): Promise<number> {
  if ((await proxyProbe()).state !== "ready") return 0;
  const db = await getDb();
  const rows = await db.selectFrom("project_hosts").select("id").where("status", "=", "pending").execute();
  issueWhenReady(rows.map((row) => row.id));
  const panel = await loadPanelHost();
  if (panel?.status === "pending") issuePanelWhenReady();
  return rows.length + (panel?.status === "pending" ? 1 : 0);
}

export interface CloudflareStatus {
  connected: boolean;
  zones: CloudflareZone[];
  /** Why the zones could not be read: a revoked token, Cloudflare not answering. */
  error: string | null;
}

/**
 * Bring each domain's Cloudflare link in line with what the token sees, apply
 * nginx when one changed, and ask again — now through DNS — for the names of a
 * newly linked domain still waiting for a certificate or refused one on port 80.
 *
 * A token Cloudflare does not answer for leaves the links alone: a network blip
 * must not take the real-IP lines out of every block. A zone still pending on
 * Cloudflare is left out, because its nameservers do not answer for it yet.
 */
export async function syncCloudflare(fresh = false): Promise<CloudflareStatus> {
  const token = await cloudflareToken();
  if (!token) {
    if ((await linkDomains([])).changed) applyProxySoon();
    return { connected: false, zones: [], error: null };
  }

  const outcome = await cloudflareZones(token, fresh);
  if (outcome.error !== null) return { connected: true, zones: [], error: outcome.error };

  const active = outcome.zones.filter((zone) => zone.status === "active").map((zone) => zone.name);
  const { changed, linked } = await linkDomains(active);
  if (changed) applyProxySoon();
  if (linked.length > 0 && (await proxyProbe()).state === "ready") {
    const db = await getDb();
    const waiting = await db
      .selectFrom("project_hosts")
      .select("id")
      .where("domain_id", "in", linked)
      .where("status", "in", ["pending", "error"])
      .execute();
    for (const host of waiting) issueCertificate(host.id);
    // The panel's name too, when it sits on one of them.
    const panel = await loadPanelHost();
    const domain = panel && (panel.status === "pending" || panel.status === "error") ? await panelDomain(panel.hostname) : null;
    if (domain && linked.includes(domain.id)) issuePanelCertificate();
  }
  return { connected: true, zones: outcome.zones, error: null };
}

/** Whether a name is still given to a project or to the panel. */
async function hostnameInUse(hostname: string): Promise<boolean> {
  const db = await getDb();
  const [project, panel] = await Promise.all([
    db.selectFrom("project_hosts").select("id").where("hostname", "=", hostname).executeTakeFirst(),
    db.selectFrom("panel_hosts").select("id").where("hostname", "=", hostname).executeTakeFirst(),
  ]);
  return project !== undefined || panel !== undefined;
}

/**
 * After a name is deleted: its certificate is of no use to anything else —
 * unless the name was given back meanwhile (turned off and on again, or moved
 * to another project), or its block is still the one nginx loads because the
 * apply that should have removed it was refused. Deleting it then would leave
 * nginx pointing at files that are gone, and the next restart of nginx would
 * fail for every name on the server.
 *
 * In the apply chain, so neither can change while it looks.
 */
export function forgetCertificate(hostname: string): void {
  void serialised(async () => {
    const found = await proxyProbe();
    if (found.state !== "ready" || !certificateOnDisk(hostname)) return;
    if (await hostnameInUse(hostname)) return;
    if (fs.existsSync(path.join(SITES_DIR, siteFileName(hostname)))) return;
    await certbot(found, certbotDeleteArgs(hostname));
  }).catch(() => undefined);
}

export interface SetupResult {
  ok: boolean;
  message: string;
  commands: string[] | null;
}

/** The one-time setup: done here when the panel is root, handed over as commands when not. */
export async function setUpProxy(): Promise<SetupResult> {
  const found = await proxyProbe(true);
  if (found.state === "disabled" || found.state === "unsupported" || found.state === "no-nginx") {
    return { ok: false, message: found.detail, commands: null };
  }
  if (found.state !== "not-configured" && found.state !== "no-reload") {
    return { ok: true, message: "nginx è già configurato.", commands: null };
  }
  if (!found.root) {
    return { ok: false, message: found.detail, commands: found.commands };
  }

  const result = await setUpAsRoot(found);
  await proxyProbe(true);
  if (!result.ok && result.readOnly) {
    return {
      ok: false,
      message: "Il pannello è root ma vede /etc in sola lettura (ProtectSystem nella sua unit): incolla i comandi qui sotto.",
      commands: found.commands,
    };
  }
  if (!result.ok) {
    return { ok: false, message: `nginx ha rifiutato l'include: ${lastLines(result.output)}`, commands: null };
  }
  const applied = await applyProxy();
  return { ok: applied.ok, message: applied.ok ? "nginx è configurato." : applied.message, commands: null };
}

async function renew(): Promise<void> {
  const found = await proxyProbe();
  if (found.state !== "ready") return;
  const db = await getDb();
  const [projects, panel] = await Promise.all([
    db
      .selectFrom("project_hosts")
      .innerJoin("domains", "domains.id", "project_hosts.domain_id")
      .select(["project_hosts.hostname", "domains.cloudflare"])
      .where("project_hosts.status", "=", "active")
      .execute(),
    loadPanelHost(),
  ]);
  // The panel's certificate is in the same directory, so the same `certbot
  // renew` covers it; it only has to count here, or a panel whose name is the
  // only one would never renew at all.
  const active =
    panel?.status === "active"
      ? [...projects, { hostname: panel.hostname, cloudflare: (await panelDomain(panel.hostname))?.cloudflare ? 1 : 0 }]
      : projects;
  if (active.length === 0) return;

  // The token only when a name on Cloudflare is among those renewed: one
  // `certbot renew` covers them all, and the HTTP ones have no use for it.
  const needsToken = active.some((host) => host.cloudflare === 1);
  const env = needsToken ? ((await cloudflareEnv().catch(() => null)) ?? undefined) : undefined;
  const email = (await getSetting(ACME_EMAIL_SETTING))?.trim() || null;

  // A domain that joined or left Cloudflare after its names got their
  // certificates: `certbot renew` would repeat the old challenge, so those
  // names renew with the new one — which also becomes how they renew from then
  // on. `--keep-until-expiring` keeps it to the same 30 days as the rest.
  for (const host of active) {
    const conf = readText(renewalConfPath(host.hostname));
    const challenge: Challenge = host.cloudflare === 1 && env ? "cloudflare" : "http";
    if (!conf || renewalChallenge(conf) === challenge) continue;
    const switched = await certbot(found, certbotIssueArgs(host.hostname, email, challenge), env);
    if (!switched.ok) console.warn(`[proxy] Rinnovo di ${host.hostname} non riuscito: ${certbotFailure(switched.output)}`);
  }

  const result = await certbot(found, certbotRenewArgs(), env);
  if (!result.ok) console.warn(`[proxy] Rinnovo dei certificati non riuscito: ${certbotFailure(result.output)}`);
  // Reloads nginx onto whatever was renewed, and reads the new expiries.
  const applied = await applyProxy();
  if (!applied.ok) console.warn(`[proxy] ${applied.message}`);
}

/** The renewals, and the look at names still waiting for their DNS record. */
export function startProxyRenewal(): void {
  if (globalRef.__runpanelProxyRenewTimer) return;
  globalRef.__runpanelProxyRenewTimer = setInterval(() => void renew().catch(() => undefined), RENEW_EVERY_MS);
  globalRef.__runpanelProxyRenewTimer.unref?.();
  globalRef.__runpanelProxyRenewFirst = setTimeout(() => void renew().catch(() => undefined), RENEW_FIRST_MS);
  globalRef.__runpanelProxyRenewFirst.unref?.();
  globalRef.__runpanelProxyDnsTimer = setInterval(() => void sweepWaiting().catch(() => undefined), DNS_SWEEP_MS);
  globalRef.__runpanelProxyDnsTimer.unref?.();
}

/**
 * At boot: a request that was running when the panel stopped did not finish,
 * and nginx is brought back to what the store says — a restored backup or a
 * moved data directory may have changed it.
 */
export async function reconcileProxy(): Promise<void> {
  const db = await getDb();
  const interrupted = { status: "error" as const, last_error: "Interrotto da un riavvio del pannello: riprova.", updated_at: nowIso() };
  await db.updateTable("project_hosts").set(interrupted).where("status", "=", "issuing").execute();
  await db.updateTable("panel_hosts").set(interrupted).where("status", "=", "issuing").execute();

  const found = await proxyProbe();
  if (!canApply(found)) return;
  const result = await applyProxy();
  if (!result.ok) console.warn(`[proxy] ${result.message}`);
}
