import { execFile } from "child_process";
import fs from "fs";
import path from "path";
import { promisify } from "util";
import { config } from "@/lib/config";
import { getDb } from "@/lib/db";
import { parseContractJson } from "@/lib/deploy-contract";
import { readAccess } from "@/lib/access-columns";
import { PANEL_PUBLIC_URL_SETTING } from "@/lib/panel-url";
import { serviceDisplayName } from "@/lib/service-name";
import { getSetting } from "@/lib/settings";
import {
  SSHD_CONFIG,
  aptAutoUpgrades,
  aptConfName,
  authorizedKeysPaths,
  countAuthorizedKeys,
  dnfAutomaticApplies,
  dropInDecides,
  effectiveSshd,
  existingDropIn,
  iptablesHasInputFilter,
  kbdInteractiveOn,
  mountsDockerSocket,
  nftHasInputFilter,
  parseAptCheck,
  parseAptSimulation,
  parseDaemonJson,
  parseDnfUpdateinfo,
  parseDpkgStatus,
  parseExecStart,
  parseFail2banJails,
  parseOsRelease,
  parseRpmQuery,
  parseSs,
  parseSshdT,
  parseSystemctlShow,
  parseUfwConf,
  parseUfwStatus,
  readSshdConfig,
  sshDropInSettings,
  sudoUsers,
  SSHD_KEYWORDS,
  type ConfigReader,
  type Distro,
  type DistroFamily,
  type FirewallFacts,
  type Listener,
  type PortOwner,
  type SecurityFacts,
  type SshFacts,
  type SshdValue,
  type UnitState,
} from "@/lib/host-security";
import { detectContainer } from "../autostart/probe";
import { toolchainPath } from "../env-utils";
import { canApply, panelListenPort, proxyProbe, serverAddresses } from "../proxy";
import { loadPanelHost } from "../proxy/panel-store";

/**
 * What the security check reads off the machine (Salute › Sicurezza).
 *
 * Only reads, on the model of `services/diagnostics.ts`: files anyone may read,
 * `ss`, `systemctl show`, the package managers in simulation, `stat`; with
 * root also `sshd -T`, `ufw status`, `nft list ruleset`, `iptables -S`,
 * `fail2ban-client status`, `ss -p` and `needs-restarting -r`. Every command
 * has a timeout, at most three run at once, and every one runs in the C
 * locale, so `ufw` says «Status: active» on an Italian server too. Nothing
 * here decides anything: `lib/host-security.ts` does, from what comes back.
 *
 * Off Linux, or inside a container, nothing is read at all: the facts say so
 * and every verdict is neutral.
 */

const exec = promisify(execFile);

interface Ran {
  ok: boolean;
  code: number | null;
  stdout: string;
  stderr: string;
}

const MAX_PARALLEL = 3;
let running = 0;
const waiting: (() => void)[] = [];

/** At most three commands at once, the rest in line. */
async function slot<T>(task: () => Promise<T>): Promise<T> {
  if (running >= MAX_PARALLEL) await new Promise<void>((resolve) => waiting.push(resolve));
  running++;
  try {
    return await task();
  } finally {
    running--;
    waiting.shift()?.();
  }
}

/** A command, never thrown: a failure is an answer like any other. */
export function run(command: string, args: string[], timeoutMs = 10_000): Promise<Ran> {
  return slot(async () => {
    try {
      const { stdout, stderr } = await exec(command, args, {
        timeout: timeoutMs,
        windowsHide: true,
        maxBuffer: 4 * 1024 * 1024,
        env: { ...process.env, PATH: toolchainPath(), LC_ALL: "C", LANG: "C", LANGUAGE: "C" },
      });
      return { ok: true, code: 0, stdout: String(stdout), stderr: String(stderr) };
    } catch (err) {
      const e = err as { code?: number | string; stdout?: string | Buffer; stderr?: string | Buffer };
      return { ok: false, code: typeof e.code === "number" ? e.code : null, stdout: String(e.stdout ?? ""), stderr: String(e.stderr ?? "") };
    }
  });
}

function readText(file: string): string | null {
  try {
    return fs.readFileSync(file, "utf8");
  } catch {
    return null;
  }
}

function exists(file: string): boolean {
  try {
    fs.accessSync(file);
    return true;
  } catch {
    return false;
  }
}

/** The files, as the pure parser wants them: missing, denied, or their text. */
const fsReader: ConfigReader = {
  read(file) {
    try {
      return { text: fs.readFileSync(file, "utf8") };
    } catch (err) {
      return (err as NodeJS.ErrnoException).code === "ENOENT" ? "missing" : "denied";
    }
  },
  list(dir) {
    try {
      return fs.readdirSync(dir);
    } catch (err) {
      return (err as NodeJS.ErrnoException).code === "ENOENT" ? [] : null;
    }
  },
};

const firstBinary = (candidates: string[]) => candidates.find(exists) ?? null;

function isRoot(): boolean {
  return typeof process.getuid === "function" && process.getuid() === 0;
}

// --- SSH ------------------------------------------------------------------------------------------

async function sshFacts(root: boolean, family: DistroFamily, listeners: Listener[] | null): Promise<SshFacts> {
  const sshd = firstBinary(["/usr/sbin/sshd", "/usr/bin/sshd", "/sbin/sshd"]);
  const mainMissing = fsReader.read(SSHD_CONFIG) === "missing";
  const installed = !mainMissing || sshd !== null;
  const tree = readSshdConfig(fsReader);
  const files = effectiveSshd(tree);
  // sshd somewhere without its file where the panel looks (another layout,
  // /usr/etc on some systems): OpenSSH's defaults would be a guess, not a reading.
  let values = mainMissing ? (Object.fromEntries(SSHD_KEYWORDS.map((keyword) => [keyword, null])) as typeof files.values) : files.values;
  let ports = mainMissing ? null : files.ports;
  let source: SshFacts["source"] = "files";
  let keysSetting: string | null = null;

  // With root, sshd's own word: what it would use, every Include and default applied.
  if (root && sshd) {
    const t = await run(sshd, ["-T"], 10_000);
    if (t.ok) {
      const parsed = parseSshdT(t.stdout);
      const merged = {} as Record<(typeof SSHD_KEYWORDS)[number], SshdValue | null>;
      for (const keyword of SSHD_KEYWORDS) {
        const value = parsed.values[keyword];
        const fromFile = values[keyword];
        // The file and line when the files agree with sshd, for the evidence; sshd's word either way.
        merged[keyword] = value ? { value, where: fromFile?.value === value ? fromFile.where : "sshd -T" } : fromFile;
      }
      values = merged;
      if (parsed.ports.length > 0) ports = parsed.ports;
      source = "sshd-T";
      keysSetting = /^authorizedkeysfile\s+(.+)$/im.exec(t.stdout)?.[1]?.trim() ?? null;
    }
  }
  if (keysSetting === null) {
    const written = tree.entries.find((entry) => entry.kind === "directive" && entry.match === null && entry.keyword === "authorizedkeysfile");
    keysSetting = written && written.kind === "directive" ? written.value : null;
  }

  // A key to get in by, for root or for someone who can become root: without
  // one the panel never offers to turn the password off.
  const users = [{ user: "root", home: "/root" }, ...sudoUsers(readText("/etc/group") ?? "", readText("/etc/passwd") ?? "")];
  const where: string[] = [];
  let unreadable = false;
  for (const { user, home } of users) {
    for (const file of authorizedKeysPaths(keysSetting, user, home)) {
      const read = fsReader.read(file);
      if (read === "denied") unreadable = true;
      else if (read !== "missing" && countAuthorizedKeys(read.text) > 0) where.push(file);
    }
  }

  const existing = existingDropIn(tree);
  const kbd = kbdInteractiveOn({ values });
  const decides = (want: { root: boolean; password: boolean }) => dropInDecides(fsReader, sshDropInSettings(existing, kbd, want));
  return {
    installed,
    source,
    values,
    ports,
    listening: (listeners ?? []).filter((l) => l.proto === "tcp" && l.process === "sshd").map((l) => l.port),
    matchOverrides: files.matchOverrides,
    unreadable: tree.unreadable,
    includesDropIns: tree.includesDropIns,
    dropIn: existing,
    dropInWins: {
      root: decides({ root: true, password: false }),
      password: decides({ root: false, password: true }),
      both: decides({ root: true, password: true }),
    },
    keys: { found: where.length > 0, where, unreadable },
    unit: family === "rhel" ? "sshd" : "ssh",
  };
}

// --- systemd and packages ---------------------------------------------------------------------------------

const UNITS = [
  "ufw.service",
  "firewalld.service",
  "nftables.service",
  "netfilter-persistent.service",
  "iptables.service",
  "fail2ban.service",
  "docker.service",
  "dnf-automatic-install.timer",
  "dnf-automatic.timer",
  "dnf5-automatic.timer",
] as const;

async function unitStates(): Promise<Map<string, UnitState>> {
  const shown = await run("systemctl", ["show", "-p", "Id", "-p", "LoadState", "-p", "ActiveState", "-p", "UnitFileState", ...UNITS], 10_000);
  return parseSystemctlShow(shown.stdout);
}

async function packages(family: DistroFamily): Promise<Map<string, boolean>> {
  if (family === "debian") {
    // A package that is not there goes to stderr and turns the exit code to 1; the others are still printed.
    const query = await run("dpkg-query", ["-W", "--showformat=${Package} ${Status}\\n", "fail2ban", "unattended-upgrades", "ufw"], 10_000);
    return parseDpkgStatus(query.stdout);
  }
  if (family === "rhel") {
    const names = ["fail2ban", "dnf-automatic", "dnf5-plugin-automatic", "firewalld"];
    const query = await run("rpm", ["-q", ...names], 10_000);
    return parseRpmQuery(query.stdout, names);
  }
  return new Map();
}

// --- Each part --------------------------------------------------------------------------------------------

async function listenersNow(root: boolean): Promise<Listener[] | null> {
  const args = ["-H", "-l", "-n", "-t", "-u", ...(root ? ["-p"] : [])];
  let answer = await run("ss", args, 10_000);
  // An old ss without -H prints a header, which the parser skips.
  if (!answer.ok && /invalid option|unrecognized option/i.test(answer.stderr)) answer = await run("ss", args.filter((arg) => arg !== "-H"), 10_000);
  return answer.ok ? parseSs(answer.stdout) : null;
}

async function firewallFacts(root: boolean, units: Map<string, UnitState>, installed: Map<string, boolean>): Promise<FirewallFacts> {
  const unit = (name: string) => units.get(name);
  const ufwInstalled = installed.get("ufw") ?? exists("/usr/sbin/ufw");
  const [ufwStatus, nft, iptables] = root
    ? await Promise.all([
        ufwInstalled ? run("ufw", ["status"], 10_000) : Promise.resolve(null),
        exists("/usr/sbin/nft") || exists("/sbin/nft") ? run("nft", ["list", "ruleset"], 10_000) : Promise.resolve(null),
        run("iptables", ["-S", "INPUT"], 10_000),
      ])
    : [null, null, null];
  return {
    ufw: { installed: ufwInstalled, enabledAtBoot: parseUfwConf(readText("/etc/ufw/ufw.conf") ?? ""), active: ufwStatus?.ok ? parseUfwStatus(ufwStatus.stdout) : null },
    firewalld: { installed: unit("firewalld.service")?.loaded ?? false, active: unit("firewalld.service")?.active ?? false },
    nftables: { active: unit("nftables.service")?.active ?? false, inputFilter: nft ? (nft.ok ? nftHasInputFilter(nft.stdout) : false) : null },
    iptables: {
      inputFilter: iptables ? (iptables.ok ? iptablesHasInputFilter(iptables.stdout) : false) : null,
      persistent: Boolean(unit("netfilter-persistent.service")?.active || unit("iptables.service")?.active),
    },
  };
}

function daysSince(ms: number | null): number | null {
  return ms === null ? null : Math.max(0, Math.floor((Date.now() - ms) / 86_400_000));
}

function mtime(file: string): number | null {
  try {
    return fs.statSync(file).mtimeMs;
  } catch {
    return null;
  }
}

async function updatesFacts(family: DistroFamily): Promise<SecurityFacts["updates"]> {
  if (family === "debian") {
    const stamps = ["/var/lib/apt/periodic/update-success-stamp", "/var/cache/apt/pkgcache.bin", "/var/lib/apt/lists"].map(mtime).filter((value): value is number => value !== null);
    const listsAgeDays = daysSince(stamps.length > 0 ? Math.max(...stamps) : null);
    if (exists("/usr/lib/update-notifier/apt-check")) {
      const check = await run("/usr/lib/update-notifier/apt-check", [], 20_000);
      const parsed = parseAptCheck(`${check.stderr}\n${check.stdout}`);
      if (parsed) return { tool: "apt-check", security: parsed.security, total: parsed.total, listsAgeDays };
    }
    const simulated = await run("apt-get", ["-s", "-o", "Debug::NoLocking=1", "dist-upgrade"], 20_000);
    if (!simulated.ok) return { tool: "apt-get", security: null, total: null, listsAgeDays };
    const parsed = parseAptSimulation(simulated.stdout);
    return { tool: "apt-get", security: parsed.security, total: parsed.total, listsAgeDays };
  }
  if (family === "rhel") {
    const info = await run("dnf", ["-C", "-q", "updateinfo", "list", "--security"], 20_000);
    return { tool: "dnf", security: info.ok ? parseDnfUpdateinfo(info.stdout) : null, total: null, listsAgeDays: null };
  }
  return { tool: null, security: null, total: null, listsAgeDays: null };
}

async function rebootFacts(family: DistroFamily, root: boolean): Promise<SecurityFacts["reboot"]> {
  if (family === "debian") {
    const since = mtime("/var/run/reboot-required");
    const packages = (readText("/var/run/reboot-required.pkgs") ?? "").split("\n").map((line) => line.trim()).filter(Boolean);
    return { required: since !== null, since: since !== null ? new Date(since).toISOString() : null, packages };
  }
  if (family === "rhel" && root) {
    const binary = firstBinary(["/usr/bin/needs-restarting", "/bin/needs-restarting"]);
    const answer = binary ? await run(binary, ["-r"], 20_000) : await run("dnf", ["needs-restarting", "-r"], 20_000);
    // Exit 1: a reboot is needed; 0: it is not; anything else says nothing.
    return { required: answer.ok ? false : answer.code === 1 ? true : null, since: null, packages: [] };
  }
  return { required: null, since: null, packages: [] };
}

/** fail2ban: installed, running, and with root how many jails it watches. */
export async function probeFail2ban(family: DistroFamily, root: boolean, known?: { units: Map<string, UnitState>; installed: Map<string, boolean> }): Promise<SecurityFacts["fail2ban"]> {
  const units = known?.units ?? (await unitStates());
  const installed = known?.installed ?? (await packages(family));
  const unit = units.get("fail2ban.service");
  const active = unit?.active ?? false;
  let jails: number | null = null;
  if (root && active) {
    const status = await run("fail2ban-client", ["status"], 10_000);
    jails = status.ok ? parseFail2banJails(status.stdout) : null;
  }
  return { installed: installed.get("fail2ban") ?? (unit ? unit.loaded : null), active, jails };
}

/** Automatic updates: unattended-upgrades on Debian and Ubuntu, dnf-automatic on RHEL and Fedora. */
export async function probeAutoUpdates(family: DistroFamily, known?: { units: Map<string, UnitState>; installed: Map<string, boolean> }): Promise<SecurityFacts["autoUpdates"]> {
  const units = known?.units ?? (await unitStates());
  const installed = known?.installed ?? (await packages(family));
  if (family === "debian") {
    const dir = "/etc/apt/apt.conf.d";
    const names = (fsReader.list(dir) ?? []).filter(aptConfName).sort();
    const files = names.map((name) => ({ name, text: readText(path.join(dir, name)) ?? "" }));
    const main = readText("/etc/apt/apt.conf");
    if (main !== null) files.push({ name: "apt.conf", text: main });
    const periodic = aptAutoUpgrades(files);
    const present = installed.get("unattended-upgrades") ?? null;
    return { kind: "apt", installed: present, enabled: present === null ? null : present && periodic.enabled, fixable: periodic.fixable, evidence: [`unattended-upgrades: ${present ? "installato" : "non installato"}`, ...periodic.evidence] };
  }
  if (family === "rhel") {
    const present = Boolean(installed.get("dnf-automatic") || installed.get("dnf5-plugin-automatic"));
    const on = (name: string) => Boolean(units.get(name)?.enabled || units.get(name)?.active);
    const applies = dnfAutomaticApplies(readText("/etc/dnf/automatic.conf") ?? "");
    const enabled = on("dnf-automatic-install.timer") || ((on("dnf-automatic.timer") || on("dnf5-automatic.timer")) && applies);
    return {
      kind: "dnf",
      installed: present,
      enabled: present && enabled,
      fixable: Boolean(installed.get("dnf-automatic")),
      evidence: [
        `dnf-automatic: ${present ? "installato" : "non installato"}`,
        `dnf-automatic-install.timer: ${on("dnf-automatic-install.timer") ? "acceso" : "spento"}`,
        `apply_updates: ${applies ? "yes" : "no"}`,
      ],
    };
  }
  return { kind: null, installed: null, enabled: null, fixable: false, evidence: [] };
}

/** The panel's own files: the folders at 0700, the key and the store at 0600, as the panel sets them at boot. */
export function probeDataPerms(): SecurityFacts["dataPerms"] {
  if (process.platform === "win32") return { supported: false, entries: [] };
  const entries: SecurityFacts["dataPerms"]["entries"] = [];
  const look = (file: string, kind: "dir" | "file", want: number) => {
    try {
      const stat = fs.statSync(file);
      if (kind === "dir" ? stat.isDirectory() : stat.isFile()) entries.push({ path: file, kind, mode: stat.mode & 0o777, want });
    } catch {
      /* not there: nothing to say about it */
    }
  };
  for (const dir of [config.dataDir, config.backupsDir, config.peerBackupsDir, config.panelUpdateDir]) look(dir, "dir", 0o700);
  look(config.secretFile, "file", 0o600);
  const store = config.dbFile;
  if (store) for (const file of [store, `${store}-wal`, `${store}-shm`]) look(file, "file", 0o600);
  return { supported: true, entries };
}

async function dockerFacts(units: Map<string, UnitState>): Promise<SecurityFacts["docker"]> {
  const socket = ["/var/run/docker.sock", "/run/docker.sock"].find(exists) ?? null;
  const installed = socket !== null || Boolean(units.get("docker.service")?.loaded);
  if (!installed) return { installed: false, execStartArgv: null, daemonHosts: [], daemonTls: false, socketMode: null, projectsWithSocket: [] };
  const show = await run("systemctl", ["show", "docker", "-p", "ExecStart"], 10_000);
  const daemon = parseDaemonJson(readText("/etc/docker/daemon.json") ?? "");
  let socketMode: number | null = null;
  try {
    if (socket) socketMode = fs.statSync(socket).mode & 0o777;
  } catch {
    socketMode = null;
  }
  const db = await getDb();
  // A project in the trash runs nothing: it mounts nothing either until it is restored.
  const projects = await db.selectFrom("projects").select(["id", "name", "builder_config"]).where("trashed_at", "is", null).execute();
  return {
    installed: true,
    execStartArgv: show.ok ? parseExecStart(show.stdout) : null,
    daemonHosts: daemon?.hosts ?? [],
    daemonTls: daemon?.tls ?? false,
    socketMode,
    projectsWithSocket: projects.filter((project) => mountsDockerSocket(parseContractJson(project.builder_config).docker.mounts)).map((project) => ({ id: project.id, name: project.name })),
  };
}

/** Who owns which port, as the store says: projects, their gates and loopback ports, databases. */
async function portOwners(): Promise<PortOwner[]> {
  const db = await getDb();
  // Not the trash: what waits there listens on nothing, so its port is not one to expect open.
  const [projects, services] = await Promise.all([
    db
      .selectFrom("projects")
      .select(["id", "name", "port", "access_mode", "access_allow", "access_port", "live_port", "runtime_type", "status"])
      .where("trashed_at", "is", null)
      .execute(),
    db
      .selectFrom("services")
      .select(["id", "name", "display_name", "type", "port", "access_mode", "access_allow", "access_port", "status"])
      .where("trashed_at", "is", null)
      .execute(),
  ]);
  const owners: PortOwner[] = [];
  for (const project of projects) {
    const restricted = readAccess(project).mode === "restricted";
    const docker = project.runtime_type === "docker" || project.runtime_type === "compose";
    const running = project.status === "running";
    if (project.port) owners.push({ port: project.port, kind: "project", name: project.name, id: project.id, restricted, running, docker, dbType: null });
    for (const internal of [restricted ? project.access_port : null, project.live_port]) {
      if (internal && internal !== project.port) owners.push({ port: internal, kind: "project-internal", name: project.name, id: project.id, restricted, running, docker, dbType: null });
    }
  }
  for (const service of services) {
    owners.push({
      port: service.port,
      kind: "service",
      name: serviceDisplayName(service),
      id: service.id,
      restricted: readAccess(service).mode === "restricted",
      running: service.status === "running",
      docker: true,
      dbType: service.type,
    });
  }
  return owners;
}

async function httpFacts(): Promise<SecurityFacts["http"]> {
  const [publicUrl, host, addresses] = await Promise.all([
    getSetting(PANEL_PUBLIC_URL_SETTING).catch(() => null),
    loadPanelHost().catch(() => null),
    serverAddresses(false).catch(() => ({ v4: [] as string[], v6: [] as string[], detected: false })),
  ]);
  return {
    publicUrl: publicUrl?.trim() || null,
    httpsName: host && host.status === "active" ? host.hostname : null,
    publicAddresses: [...addresses.v4, ...addresses.v6],
  };
}

// --- All of it --------------------------------------------------------------------------------------------

function emptyFacts(started: number, extra: Partial<SecurityFacts>): SecurityFacts {
  return {
    version: 1,
    checkedAt: new Date().toISOString(),
    durationMs: Date.now() - started,
    platform: process.platform,
    containerised: false,
    root: isRoot(),
    distro: null,
    ssh: null,
    listeners: null,
    panelPort: panelListenPort(),
    nginxReady: false,
    owners: [],
    firewall: {
      ufw: { installed: false, enabledAtBoot: null, active: null },
      firewalld: { installed: false, active: false },
      nftables: { active: false, inputFilter: null },
      iptables: { inputFilter: null, persistent: false },
    },
    updates: { tool: null, security: null, total: null, listsAgeDays: null },
    reboot: { required: null, since: null, packages: [] },
    fail2ban: { installed: null, active: false, jails: null },
    autoUpdates: { kind: null, installed: null, enabled: null, fixable: false, evidence: [] },
    http: { publicUrl: null, httpsName: null, publicAddresses: [] },
    docker: { installed: false, execStartArgv: null, daemonHosts: [], daemonTls: false, socketMode: null, projectsWithSocket: [] },
    dataPerms: { supported: false, entries: [] },
    ...extra,
  };
}

/** Which distribution this is, from `/etc/os-release`. */
export function readDistro(): Distro | null {
  const text = readText("/etc/os-release") ?? readText("/usr/lib/os-release");
  return text ? parseOsRelease(text) : null;
}

/**
 * One look at the whole machine. Slow parts (apt, dnf) have their own
 * timeouts and run alongside the rest; nothing waits on the page.
 */
export async function collectSecurityFacts(): Promise<SecurityFacts> {
  const started = Date.now();
  const root = isRoot();
  if (process.platform !== "linux") return emptyFacts(started, {});
  if (detectContainer().containerised) return emptyFacts(started, { containerised: true });

  const distro = readDistro();
  const family = distro?.family ?? "other";
  const [listeners, units, installed] = await Promise.all([listenersNow(root), unitStates(), packages(family)]);
  const known = { units, installed };
  const [ssh, firewall, updates, reboot, fail2ban, autoUpdates, docker, owners, http, nginxReady] = await Promise.all([
    sshFacts(root, family, listeners),
    firewallFacts(root, units, installed),
    updatesFacts(family),
    rebootFacts(family, root),
    probeFail2ban(family, root, known),
    probeAutoUpdates(family, known),
    dockerFacts(units),
    portOwners(),
    httpFacts(),
    proxyProbe(false).then(canApply).catch(() => false),
  ]);

  return emptyFacts(started, {
    containerised: false,
    root,
    distro,
    ssh,
    listeners,
    nginxReady,
    owners,
    firewall,
    updates,
    reboot,
    fail2ban,
    autoUpdates,
    http,
    docker,
    dataPerms: probeDataPerms(),
    durationMs: Date.now() - started,
  });
}
