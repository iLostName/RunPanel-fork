/**
 * The security check of the server (Salute › Sicurezza): what the panel reads
 * off the machine, what it makes of it, and the commands it offers.
 *
 * Free of imports like `lib/heartbeat-rules.ts`, so `host-security-unit` drives
 * all of it on Windows with sample texts — `sshd_config` with its `Include`s,
 * the lines of `ss`, `ufw.conf`, `apt-check`, `dnf updateinfo`, `daemon.json` —
 * and the page says the same words the server writes. `services/host-security/`
 * only runs the commands and reads the files; every decision is here.
 *
 * Three layers:
 *
 *  - parsers, one per thing a server prints or keeps on disk;
 *  - `SecurityFacts`, what one check found, stored as it is in `settings`
 *    (`security_report`): settings, ports and counts, never a secret;
 *  - `evaluateSecurity`, which turns the facts, the risks the owner accepted
 *    and the request being answered into the items the page shows, each with
 *    its verdict, why it matters, and either a fix, commands to paste, or a
 *    page of the panel to go to.
 *
 * The rules that keep the commands from shutting the owner out are invariants
 * of the builders, and the unit suite holds them: never a firewall `enable`
 * before the allow of every SSH port and of the panel's port, never
 * `PasswordAuthentication no` without a key found, `reload` of sshd and never
 * `restart`, and no reboot the panel runs itself. What needs root, without
 * root, is «non verificabile»: neutral, never green.
 */

// --- Checks ------------------------------------------------------------------------------

export type SecurityTone = "ok" | "warn" | "danger" | "neutral";
/** `issue` counts as «da sistemare» until accepted; `unverifiable` is neutral, never green. */
export type SecurityItemState = "ok" | "issue" | "unverifiable" | "info";

export const SECURITY_CHECKS = [
  "ssh-root",
  "ssh-password",
  "firewall",
  "ports",
  "updates",
  "reboot",
  "fail2ban",
  "auto-updates",
  "http",
  "docker",
  "data-perms",
] as const;
export type SecurityCheckId = (typeof SECURITY_CHECKS)[number];

export const CHECK_TITLE: Record<SecurityCheckId, string> = {
  "ssh-root": "Accesso SSH come root",
  "ssh-password": "Accesso SSH con password",
  firewall: "Firewall",
  ports: "Porte aperte verso l'esterno",
  updates: "Aggiornamenti di sicurezza",
  reboot: "Riavvio richiesto",
  fail2ban: "fail2ban",
  "auto-updates": "Aggiornamenti automatici",
  http: "Pannello in chiaro",
  docker: "Docker esposto",
  "data-perms": "Permessi della cartella dati",
};

/**
 * The only three things the panel changes on the host with one click, and only
 * for the owner, after a confirmation. Never SSH, never the firewall, never a
 * reboot: those are commands to paste, read first by a person.
 */
export const SECURITY_FIXES = ["data-perms", "fail2ban", "auto-updates"] as const;
export type SecurityFixId = (typeof SECURITY_FIXES)[number];

export function isSecurityCheckId(value: unknown): value is SecurityCheckId {
  return typeof value === "string" && (SECURITY_CHECKS as readonly string[]).includes(value);
}

export function isSecurityFixId(value: unknown): value is SecurityFixId {
  return typeof value === "string" && (SECURITY_FIXES as readonly string[]).includes(value);
}

/** What an accepted risk is about inside its check: `tcp/5432`, `project:<id>`, or "" for all of it. */
export const SUBJECT_PATTERN = /^[A-Za-z0-9:/._-]{0,100}$/;
export const ACK_NOTE_MAX = 300;

/** How often the panel looks by itself, and how long after it starts. */
export const CHECK_INTERVAL_MS = 6 * 3_600_000;
export const FIRST_CHECK_DELAY_MS = 5 * 60_000;
/** «Ricontrolla»: one a minute. */
export const MANUAL_CHECK_GAP_MS = 60_000;
/** `security.issue`: once a day per check, at most. */
export const NOTIFY_GAP_MS = 24 * 3_600_000;

// --- Small helpers -----------------------------------------------------------------------------

function unique<T>(values: Iterable<T>): T[] {
  return [...new Set(values)];
}

function plural(count: number, one: string, many: string): string {
  return `${count} ${count === 1 ? one : many}`;
}

/** One argument for a POSIX shell, quoted only when it has to be. */
export function shellQuote(value: string): string {
  return /^[A-Za-z0-9_./:@%+=-]+$/.test(value) ? value : `'${value.replace(/'/g, `'\\''`)}'`;
}

/** A label for a firewall comment: letters, digits and a few signs, never a quote. */
function safeLabel(value: string): string {
  const clean = value.replace(/[^A-Za-z0-9 ._-]/g, "").trim().slice(0, 40);
  return clean || "app";
}

const OCTAL = (mode: number) => `0${(mode & 0o777).toString(8).padStart(3, "0")}`;

// --- Addresses ---------------------------------------------------------------------------------

export type AddressScope = "loopback" | "private" | "public" | "any";

function ipv4Octets(address: string): number[] | null {
  const match = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/.exec(address);
  if (!match) return null;
  const octets = match.slice(1).map(Number);
  return octets.every((octet) => octet <= 255) ? octets : null;
}

/**
 * Where a listening address can be reached from. `any` is the wildcard — every
 * interface, the public one included — which is what a port open to the world
 * looks like in `ss`. Private covers the LAN, CGNAT and Tailscale (100.64/10),
 * link-local and unique-local IPv6.
 */
export function addressScope(raw: string): AddressScope {
  const address = raw.trim().toLowerCase().replace(/^\[|\]$/g, "").replace(/%.*$/, "");
  if (address === "*" || address === "0.0.0.0" || address === "::" || address === "") return "any";
  if (address === "localhost" || address === "::1") return "loopback";
  const mapped = /^::ffff:(\d{1,3}(?:\.\d{1,3}){3})$/.exec(address);
  const v4 = ipv4Octets(mapped ? mapped[1] : address);
  if (v4) {
    const [a, b] = v4;
    if (a === 127) return "loopback";
    if (a === 0) return "any";
    if (a === 10 || (a === 172 && b >= 16 && b <= 31) || (a === 192 && b === 168)) return "private";
    if (a === 100 && b >= 64 && b <= 127) return "private";
    if (a === 169 && b === 254) return "private";
    return "public";
  }
  if (address.includes(":")) {
    if (/^f[cd]/.test(address) || /^fe[89ab]/.test(address)) return "private";
    return "public";
  }
  return "public";
}

/** A bare IPv4 or IPv6 literal, safe to put in a shell command and a firewall rule. */
export function isIpLiteral(value: string | null | undefined): value is string {
  if (!value) return false;
  if (ipv4Octets(value)) return true;
  return /^[0-9a-f:]{2,39}$/i.test(value) && value.includes(":") && !/:::/.test(value);
}

/**
 * A host the browser reached the panel at, as typed: private, loopback, or out
 * there. A Tailscale name counts as private: the tunnel is encrypted anyway.
 */
export function hostIsPrivate(host: string | null | undefined): boolean {
  if (!host) return true;
  const trimmed = host.trim().toLowerCase();
  const withoutPort = trimmed.startsWith("[")
    ? trimmed.replace(/\]:\d+$/, "]")
    : trimmed.split(":").length === 2
      ? trimmed.replace(/:\d+$/, "")
      : trimmed;
  const name = withoutPort.replace(/^\[|\]$/g, "");
  if (!name) return true;
  if (name === "localhost" || /\.(localhost|local|internal|home\.arpa|lan|ts\.net)$/.test(name)) return true;
  const scope = addressScope(name);
  return scope === "loopback" || scope === "private";
}

// --- /etc/os-release --------------------------------------------------------------------------

export type DistroFamily = "debian" | "rhel" | "other";

export interface Distro {
  id: string;
  name: string;
  family: DistroFamily;
}

export function parseOsRelease(text: string): Distro {
  const values = new Map<string, string>();
  for (const line of text.split("\n")) {
    const match = /^\s*([A-Z_]+)=(.*)$/.exec(line);
    if (match) values.set(match[1], match[2].trim().replace(/^(["'])(.*)\1$/, "$2"));
  }
  const id = (values.get("ID") ?? "").toLowerCase();
  const like = (values.get("ID_LIKE") ?? "").toLowerCase().split(/\s+/);
  const all = [id, ...like];
  const family: DistroFamily = all.some((value) => ["debian", "ubuntu", "raspbian"].includes(value))
    ? "debian"
    : all.some((value) => ["rhel", "fedora", "centos"].includes(value))
      ? "rhel"
      : "other";
  return { id: id || "linux", name: values.get("PRETTY_NAME") || values.get("NAME") || id || "Linux", family };
}

// --- sshd_config -----------------------------------------------------------------------------------

/** The configuration files are read through this, so the suite can hand them over as text. */
export interface ConfigReader {
  /** A file's text; `missing` when it is not there, `denied` when it is and cannot be read. */
  read(path: string): { text: string } | "missing" | "denied";
  /** The names in a directory, or null when it cannot be listed. */
  list(dir: string): string[] | null;
}

export type SshdEntry =
  | { kind: "directive"; file: string; line: number; keyword: string; value: string; match: string | null }
  | { kind: "match"; file: string; line: number; criteria: string }
  | { kind: "unreadable"; file: string; match: string | null };

export interface SshdTree {
  entries: SshdEntry[];
  /** Every file read, in the order sshd reads them. */
  files: string[];
  unreadable: string[];
  /** Whether the main file includes `sshd_config.d/*.conf` outside any Match block. */
  includesDropIns: boolean;
}

export const SSHD_CONFIG = "/etc/ssh/sshd_config";
export const SSH_DROP_IN_DIR = "/etc/ssh/sshd_config.d";
/** Before `50-cloud-init.conf`, which many Ubuntu images carry: the first value wins. */
export const SSH_DROP_IN = `${SSH_DROP_IN_DIR}/00-runpanel.conf`;

function globToRegExp(pattern: string): RegExp {
  let source = "";
  for (const char of pattern) {
    if (char === "*") source += "[^/]*";
    else if (char === "?") source += "[^/]";
    else source += char.replace(/[.+^${}()|[\]\\]/g, "\\$&");
  }
  return new RegExp(`^${source}$`);
}

function dirname(path: string): string {
  const at = path.lastIndexOf("/");
  return at <= 0 ? "/" : path.slice(0, at);
}

function basename(path: string): string {
  return path.slice(path.lastIndexOf("/") + 1);
}

/** Keyword and value of one line: `Key value`, `Key=value`, quotes taken off. */
function splitDirective(raw: string): { keyword: string; value: string } | null {
  const line = raw.trim();
  if (!line || line.startsWith("#")) return null;
  const match = /^([A-Za-z][A-Za-z0-9]*)(?:\s*=\s*|\s+)(.*)$/.exec(line);
  if (!match) return null;
  return { keyword: match[1].toLowerCase(), value: match[2].trim() };
}

function splitArgs(value: string): string[] {
  const out: string[] = [];
  for (const match of value.matchAll(/"([^"]*)"|(\S+)/g)) out.push(match[1] ?? match[2]);
  return out;
}

/**
 * sshd's own reading order: the main file top to bottom, each `Include`
 * expanded where it stands, its globs in lexical order. A `Match` block runs to
 * the next `Match` or the end of its file — sshd puts the active state back
 * after an `Include` — and what is inside one applies only to some
 * connections. A file that is there and cannot be read is kept in its place:
 * a value set before it is certain, one after it is not.
 */
export function readSshdConfig(reader: ConfigReader, mainPath: string = SSHD_CONFIG): SshdTree {
  const tree: SshdTree = { entries: [], files: [], unreadable: [], includesDropIns: false };
  const visit = (path: string, inherited: string | null, depth: number) => {
    if (depth > 16) return;
    const read = reader.read(path);
    if (read === "missing") return;
    if (read === "denied") {
      tree.unreadable.push(path);
      tree.entries.push({ kind: "unreadable", file: path, match: inherited });
      return;
    }
    tree.files.push(path);
    let match = inherited;
    read.text.split("\n").forEach((raw, index) => {
      const directive = splitDirective(raw);
      if (!directive) return;
      const line = index + 1;
      if (directive.keyword === "match") {
        match = directive.value || "all";
        tree.entries.push({ kind: "match", file: path, line, criteria: match });
        return;
      }
      if (directive.keyword === "include") {
        for (const arg of splitArgs(directive.value)) {
          const target = arg.startsWith("/") ? arg : `/etc/ssh/${arg}`;
          const name = basename(target);
          const dir = dirname(target);
          if (depth === 0 && match === null && dir === SSH_DROP_IN_DIR && globToRegExp(name).test("00-runpanel.conf")) {
            tree.includesDropIns = true;
          }
          if (/[*?[]/.test(dir)) {
            tree.unreadable.push(target);
            tree.entries.push({ kind: "unreadable", file: target, match });
            continue;
          }
          if (/[*?[]/.test(name)) {
            const names = reader.list(dir);
            if (names === null) {
              tree.unreadable.push(`${dir}/`);
              tree.entries.push({ kind: "unreadable", file: `${dir}/`, match });
              continue;
            }
            const pattern = globToRegExp(name);
            for (const found of names.filter((candidate) => pattern.test(candidate) && !candidate.startsWith(".")).sort()) {
              visit(`${dir}/${found}`, match, depth + 1);
            }
          } else {
            visit(target, match, depth + 1);
          }
        }
        return;
      }
      tree.entries.push({ kind: "directive", file: path, line, keyword: directive.keyword, value: directive.value, match });
    });
  };
  visit(mainPath, null, 0);
  return tree;
}

export interface SshdValue {
  value: string;
  /** `file:line`, or `predefinito` for OpenSSH's own default. */
  where: string;
}

/** OpenSSH's defaults, for a keyword nobody wrote. */
const SSHD_DEFAULTS: Record<string, string> = {
  permitrootlogin: "prohibit-password",
  passwordauthentication: "yes",
  kbdinteractiveauthentication: "yes",
  usepam: "no",
};

export const SSHD_KEYWORDS = ["permitrootlogin", "passwordauthentication", "kbdinteractiveauthentication", "usepam"] as const;
export type SshdKeyword = (typeof SSHD_KEYWORDS)[number];

/** The older spelling sshd still takes for keyboard-interactive. */
function canonicalKeyword(keyword: string): string {
  return keyword === "challengeresponseauthentication" ? "kbdinteractiveauthentication" : keyword;
}

export interface SshdEffective {
  /** Null: a file the panel cannot read comes before any value, and may set it. */
  values: Record<SshdKeyword, SshdValue | null>;
  /** Every port sshd listens on; null when an unreadable file could add one. */
  ports: number[] | null;
  /** `Match` blocks that let root or the password back in for some connections. */
  matchOverrides: string[];
}

/**
 * What sshd uses for a connection no `Match` block catches: the first value
 * written wins, then a `Match all` block overrides it for everyone. `Port` and
 * `ListenAddress` add up instead. A file that cannot be read before the value
 * makes it unknown, never the default.
 */
export function effectiveSshd(tree: SshdTree): SshdEffective {
  const values = {} as Record<SshdKeyword, SshdValue | null>;
  const matchOverrides: string[] = [];
  const isAll = (match: string | null) => match !== null && match.trim().toLowerCase() === "all";
  for (const keyword of SSHD_KEYWORDS) {
    let found: SshdValue | null = null;
    let globalBlocked = false;
    let override: SshdValue | null = null;
    let overrideBlocked = false;
    for (const entry of tree.entries) {
      if (entry.kind === "unreadable") {
        if (entry.match === null && !found) globalBlocked = true;
        if (isAll(entry.match) && !override) overrideBlocked = true;
        continue;
      }
      if (entry.kind !== "directive" || canonicalKeyword(entry.keyword) !== keyword) continue;
      const value = entry.value.toLowerCase().split(/\s+/)[0] ?? "";
      const where = `${entry.file}:${entry.line}`;
      if (entry.match === null) {
        if (!found && !globalBlocked) found = { value, where };
      } else if (isAll(entry.match)) {
        if (!override && !overrideBlocked) override = { value, where };
      }
    }
    values[keyword] = override ?? (overrideBlocked || (globalBlocked && !found) ? null : (found ?? { value: SSHD_DEFAULTS[keyword], where: "predefinito" }));
  }
  // The blocks that open a door for some connections, in the order they are read.
  for (const entry of tree.entries) {
    if (entry.kind !== "directive" || entry.match === null || isAll(entry.match)) continue;
    const keyword = canonicalKeyword(entry.keyword);
    const value = entry.value.toLowerCase().split(/\s+/)[0] ?? "";
    if ((keyword === "passwordauthentication" || keyword === "permitrootlogin") && value === "yes") {
      matchOverrides.push(`${entry.file}:${entry.line} Match ${entry.match}: ${entry.keyword} ${value}`);
    }
  }

  let portsUnknown = false;
  const ports: number[] = [];
  const listenPorts: number[] = [];
  for (const entry of tree.entries) {
    if (entry.kind === "unreadable") {
      if (entry.match === null) portsUnknown = true;
      continue;
    }
    if (entry.kind !== "directive" || entry.match !== null) continue;
    if (entry.keyword === "port") {
      const port = Number(entry.value);
      if (Number.isInteger(port) && port > 0 && port < 65536) ports.push(port);
    } else if (entry.keyword === "listenaddress") {
      const port = listenAddressPort(entry.value.split(/\s+/)[0] ?? "");
      if (port !== null) listenPorts.push(port);
    }
  }
  const all = unique([...(ports.length > 0 ? ports : [22]), ...listenPorts]).sort((a, b) => a - b);
  return { values, ports: portsUnknown ? null : all, matchOverrides };
}

/** The port of a `ListenAddress`: `[::]:2222` and `0.0.0.0:2222` have one, a bare address does not. */
function listenAddressPort(value: string): number | null {
  const bracketed = /^\[[^\]]*\]:(\d+)$/.exec(value);
  const plain = value.split(":").length === 2 ? /:(\d+)$/.exec(value) : null;
  const match = bracketed ?? plain;
  if (!match) return null;
  const port = Number(match[1]);
  return Number.isInteger(port) && port > 0 && port < 65536 ? port : null;
}

/** `sshd -T`: the effective configuration, one `keyword value` per line, lowercase. */
export function parseSshdT(text: string): { values: Partial<Record<SshdKeyword, string>>; ports: number[] } {
  const values: Partial<Record<SshdKeyword, string>> = {};
  const ports: number[] = [];
  for (const raw of text.split("\n")) {
    const match = /^(\S+)\s+(.*)$/.exec(raw.trim());
    if (!match) continue;
    const keyword = canonicalKeyword(match[1].toLowerCase());
    const value = match[2].trim().toLowerCase();
    if (keyword === "port") {
      const port = Number(value);
      if (Number.isInteger(port) && port > 0 && port < 65536) ports.push(port);
    } else if (keyword === "listenaddress") {
      const port = listenAddressPort(value.split(/\s+/)[0] ?? "");
      if (port !== null) ports.push(port);
    } else if ((SSHD_KEYWORDS as readonly string[]).includes(keyword) && values[keyword as SshdKeyword] === undefined) {
      values[keyword as SshdKeyword] = value.split(/\s+/)[0];
    }
  }
  return { values, ports: unique(ports).sort((a, b) => a - b) };
}

/** What the panel's drop-in writes, keyword by keyword, in this order. */
const DROP_IN_ORDER = ["PermitRootLogin", "PasswordAuthentication", "KbdInteractiveAuthentication"] as const;
export type DropInKeyword = (typeof DROP_IN_ORDER)[number];

/** The directives already in the panel's own drop-in, so a new one keeps what an earlier one fixed. */
export function existingDropIn(tree: SshdTree): Partial<Record<DropInKeyword, string>> {
  const out: Partial<Record<DropInKeyword, string>> = {};
  for (const entry of tree.entries) {
    if (entry.kind !== "directive" || entry.file !== SSH_DROP_IN || entry.match !== null) continue;
    const keyword = DROP_IN_ORDER.find((candidate) => candidate.toLowerCase() === canonicalKeyword(entry.keyword));
    const value = entry.value.split(/\s+/)[0] ?? "";
    // Copied into a command to paste: only a plain sshd value ever is.
    if (keyword && out[keyword] === undefined && /^[A-Za-z-]+$/.test(value)) out[keyword] = value;
  }
  return out;
}

export function sshDropInContent(settings: Partial<Record<DropInKeyword, string>>): string {
  const lines = ["# Scritto da RunPanel (Salute › Sicurezza). Vince su 50-cloud-init.conf: conta il primo valore."];
  for (const keyword of DROP_IN_ORDER) {
    const value = settings[keyword];
    if (value) lines.push(`${keyword} ${value}`);
  }
  return `${lines.join("\n")}\n`;
}

/**
 * The drop-in's settings: what an earlier one wrote stays, and only what is
 * asked for now is added. Keyboard-interactive goes off with the password only
 * when it is on, since PAM can ask a password through it.
 */
export function sshDropInSettings(
  existing: Partial<Record<DropInKeyword, string>>,
  kbdInteractiveOn: boolean,
  want: { root: boolean; password: boolean }
): Partial<Record<DropInKeyword, string>> {
  const settings: Partial<Record<DropInKeyword, string>> = { ...existing };
  if (want.root) settings.PermitRootLogin = "prohibit-password";
  if (want.password) {
    settings.PasswordAuthentication = "no";
    if (kbdInteractiveOn) settings.KbdInteractiveAuthentication = "no";
  }
  return settings;
}

/**
 * Whether the drop-in would decide these values: the configuration read again,
 * the way sshd would read it, with the file in its place among the
 * `sshd_config.d` ones. False when the main file does not include that folder,
 * when a file before ours sets them first, or when a `Match all` overrides them.
 */
export function dropInDecides(reader: ConfigReader, settings: Partial<Record<DropInKeyword, string>>, mainPath: string = SSHD_CONFIG): boolean {
  const content = sshDropInContent(settings);
  const name = basename(SSH_DROP_IN);
  const withOurs: ConfigReader = {
    read: (path) => (path === SSH_DROP_IN ? { text: content } : reader.read(path)),
    list: (dir) => {
      const names = reader.list(dir);
      if (dir !== SSH_DROP_IN_DIR || names === null) return names;
      return names.includes(name) ? names : [...names, name];
    },
  };
  const tree = readSshdConfig(withOurs, mainPath);
  if (!tree.includesDropIns) return false;
  const effective = effectiveSshd(tree);
  return (Object.entries(settings) as [DropInKeyword, string][]).every(
    ([keyword, value]) => effective.values[keyword.toLowerCase() as SshdKeyword]?.value === value.toLowerCase()
  );
}

/** A line of an `authorized_keys` file that holds a key, options in front or not. */
export function countAuthorizedKeys(text: string): number {
  const key = /(^|\s)(ssh-(rsa|dss|ed25519)|ecdsa-sha2-nistp\d+|sk-(ssh-ed25519|ecdsa-sha2-nistp256)@openssh\.com)\s+[A-Za-z0-9+/=]{20,}/;
  return text
    .split("\n")
    .map((line) => line.trim())
    .filter((line) => line && !line.startsWith("#") && key.test(line)).length;
}

/** The members of the groups that may use sudo, from `/etc/group`, and their homes from `/etc/passwd`. */
export function sudoUsers(groupText: string, passwdText: string): { user: string; home: string }[] {
  const groups = new Map<string, { gid: string; members: string[] }>();
  for (const line of groupText.split("\n")) {
    const [name, , gid, members] = line.trim().split(":");
    if (name && gid !== undefined) groups.set(name, { gid, members: (members ?? "").split(",").filter(Boolean) });
  }
  const admin = ["sudo", "wheel", "admin"].map((name) => groups.get(name)).filter((group): group is { gid: string; members: string[] } => Boolean(group));
  const users = new Set(admin.flatMap((group) => group.members));
  const gids = new Set(admin.map((group) => group.gid));
  const out: { user: string; home: string }[] = [];
  for (const line of passwdText.split("\n")) {
    const fields = line.trim().split(":");
    if (fields.length < 7) continue;
    const [user, , uid, gid, , home] = fields;
    if (uid === "0") continue;
    if ((users.has(user) || gids.has(gid)) && home) out.push({ user, home });
  }
  return out;
}

/** Where sshd looks for a user's keys: `AuthorizedKeysFile`, `%h` and `%u` filled in. */
export function authorizedKeysPaths(setting: string | null, user: string, home: string): string[] {
  const tokens = splitArgs(setting ?? ".ssh/authorized_keys .ssh/authorized_keys2");
  return tokens
    .filter((token) => token.toLowerCase() !== "none")
    .map((token) => token.replace(/%h/g, home).replace(/%u/g, user).replace(/%%/g, "%"))
    .map((token) => (token.startsWith("/") ? token : `${home.replace(/\/+$/, "")}/${token}`));
}

// --- ss -------------------------------------------------------------------------------------------

export interface Listener {
  proto: "tcp" | "udp";
  address: string;
  port: number;
  scope: AddressScope;
  /** The program, from `ss -p`, which only root sees for every socket. */
  process: string | null;
}

/**
 * `ss -H -l -n -t -u` (and `-p`): `Netid State Recv-Q Send-Q Local Peer
 * [Process]`. The local address comes as `0.0.0.0:22`, `*:80`, `[::]:22`,
 * `127.0.0.53%lo:53`, `[::ffff:127.0.0.1]:3000`, or `:::22` from an older ss.
 */
export function parseSs(text: string): Listener[] {
  const out: Listener[] = [];
  for (const raw of text.split("\n")) {
    const tokens = raw.trim().split(/\s+/);
    if (tokens.length < 5) continue;
    const proto = tokens[0].toLowerCase();
    if (proto !== "tcp" && proto !== "udp") continue;
    const local = tokens[4];
    const at = local.lastIndexOf(":");
    if (at <= 0 && !local.startsWith(":")) continue;
    const port = Number(local.slice(at + 1));
    if (!Number.isInteger(port) || port <= 0 || port > 65535) continue;
    const address = local.slice(0, at).replace(/^\[|\]$/g, "").replace(/%[^\]]*$/, "") || "*";
    const processMatch = /users:\(\("([^"]+)"/.exec(tokens.slice(6).join(" "));
    out.push({ proto, address, port, scope: addressScope(address), process: processMatch ? processMatch[1] : null });
  }
  return out;
}

// --- firewall ---------------------------------------------------------------------------------------

/** `/etc/ufw/ufw.conf`: whether ufw starts at boot. Readable by everyone. */
export function parseUfwConf(text: string): boolean | null {
  const match = /^\s*ENABLED\s*=\s*"?(yes|no)"?\s*$/im.exec(text);
  return match ? match[1].toLowerCase() === "yes" : null;
}

/** `ufw status` (root). */
export function parseUfwStatus(text: string): boolean | null {
  const match = /Status:\s*(active|inactive)/i.exec(text);
  return match ? match[1].toLowerCase() === "active" : null;
}

/**
 * `nft list ruleset` (root): a chain hooked on input that drops or rejects
 * something, or drops by default. The accepting skeleton Debian ships in
 * `/etc/nftables.conf`, and the chains Docker adds, are not a firewall.
 */
export function nftHasInputFilter(text: string): boolean {
  let inInput = false;
  let depth = 0;
  let chainDepth = -1;
  for (const raw of text.split("\n")) {
    const line = raw.trim();
    if (/^chain\s/.test(line)) chainDepth = depth;
    if (chainDepth >= 0 && /type\s+filter\s+hook\s+input\b/.test(line)) {
      inInput = true;
      if (/policy\s+drop/.test(line)) return true;
    } else if (inInput && /(^|\s)(drop|reject)(\s|;|$)/.test(line)) {
      return true;
    }
    for (const char of line) {
      if (char === "{") depth++;
      else if (char === "}") {
        depth--;
        if (depth <= chainDepth) {
          chainDepth = -1;
          inInput = false;
        }
      }
    }
  }
  return false;
}

/** `iptables -S INPUT` (root): a drop policy, or a rule that drops or rejects. */
export function iptablesHasInputFilter(text: string): boolean {
  return /^-P INPUT DROP\b/m.test(text) || /^-A INPUT\b.*-j (DROP|REJECT)\b/m.test(text);
}

// --- systemd ------------------------------------------------------------------------------------------

export interface UnitState {
  loaded: boolean;
  active: boolean;
  enabled: boolean;
}

/** `systemctl show -p Id -p LoadState -p ActiveState -p UnitFileState a b c`: one block per unit. */
export function parseSystemctlShow(text: string): Map<string, UnitState> {
  const out = new Map<string, UnitState>();
  for (const block of text.split(/\n\s*\n/)) {
    const props = new Map<string, string>();
    for (const line of block.split("\n")) {
      const at = line.indexOf("=");
      if (at > 0) props.set(line.slice(0, at).trim(), line.slice(at + 1).trim());
    }
    const id = props.get("Id");
    if (!id) continue;
    out.set(id, {
      loaded: props.get("LoadState") === "loaded",
      active: props.get("ActiveState") === "active",
      enabled: ["enabled", "enabled-runtime", "static", "alias"].includes(props.get("UnitFileState") ?? ""),
    });
  }
  return out;
}

// --- packages and updates -------------------------------------------------------------------------------

/** `dpkg-query -W -f='${Package} ${Status}\n' a b`: which are installed. */
export function parseDpkgStatus(text: string): Map<string, boolean> {
  const out = new Map<string, boolean>();
  for (const raw of text.split("\n")) {
    const match = /^(\S+)\s+(\S+)\s+\S+\s+(\S+)/.exec(raw.trim());
    if (match) out.set(match[1].replace(/:.*$/, ""), match[3] === "installed" && (match[2] === "install" || match[2] === "hold"));
  }
  return out;
}

/** `rpm -q a b`: a line per package, in order; `package x is not installed` when it is not. */
export function parseRpmQuery(text: string, names: readonly string[]): Map<string, boolean> {
  const out = new Map<string, boolean>();
  const lines = text.split("\n").map((line) => line.trim()).filter(Boolean);
  for (const name of names) {
    const missing = lines.some((line) => line === `package ${name} is not installed`);
    const present = lines.some((line) => line.startsWith(`${name}-`) && /\d/.test(line.slice(name.length + 1, name.length + 2)));
    out.set(name, present && !missing);
  }
  return out;
}

/** `/usr/lib/update-notifier/apt-check` prints `upgrades;security` on stderr. */
export function parseAptCheck(text: string): { total: number; security: number } | null {
  const match = /(\d+);(\d+)/.exec(text);
  return match ? { total: Number(match[1]), security: Number(match[2]) } : null;
}

/**
 * `apt-get -s dist-upgrade`: an `Inst` line per package, and a security one
 * comes from a `-security` pocket (Ubuntu) or `Debian-Security` (Debian).
 */
export function parseAptSimulation(text: string): { total: number; security: number } {
  let total = 0;
  let security = 0;
  for (const line of text.split("\n")) {
    if (!/^Inst\s/.test(line)) continue;
    total++;
    if (/-security\b|Debian-Security/i.test(line)) security++;
  }
  return { total, security };
}

/**
 * `dnf -C -q updateinfo list --security`: dnf 4 writes `ADVISORY Severity/Sec.
 * package`, dnf 5 `ADVISORY security Severity package date`. One package per
 * line, counted once.
 */
export function parseDnfUpdateinfo(text: string): number {
  const packages = new Set<string>();
  for (const raw of text.split("\n")) {
    const tokens = raw.trim().split(/\s+/);
    if (tokens.length < 3 || /^name$/i.test(tokens[0])) continue;
    if (/\/Sec\.$/.test(tokens[1])) packages.add(tokens[2]);
    else if (tokens[1].toLowerCase() === "security" && tokens.length >= 4) packages.add(tokens[3]);
  }
  return packages.size;
}

/**
 * `APT::Periodic` from `/etc/apt/apt.conf.d`, files in lexical order and then
 * `/etc/apt/apt.conf`: the last value written wins. Flat syntax, which is what
 * these files use.
 */
export function aptPeriodic(files: { name: string; text: string }[]): {
  updateLists: { value: string; where: string } | null;
  unattended: { value: string; where: string } | null;
} {
  let updateLists: { value: string; where: string } | null = null;
  let unattended: { value: string; where: string } | null = null;
  for (const file of files) {
    for (const match of file.text.matchAll(/APT::Periodic::(Update-Package-Lists|Unattended-Upgrade)\s+"([^"]*)"\s*;/gi)) {
      const entry = { value: match[2], where: file.name };
      if (match[1].toLowerCase() === "update-package-lists") updateLists = entry;
      else unattended = entry;
    }
  }
  return { updateLists, unattended };
}

/** Which `apt.conf.d` names apt reads: no dots of backups, no editor leftovers. */
export function aptConfName(name: string): boolean {
  return /^[A-Za-z0-9_.-]+$/.test(name) && !/\.(dpkg-[a-z]+|ucf-[a-z]+|bak|save|disabled|orig)$/.test(name);
}

export const AUTO_UPGRADES_FILE = "/etc/apt/apt.conf.d/20auto-upgrades";
/** What the one-click fix writes. No reboot: `Unattended-Upgrade::Automatic-Reboot` keeps its default, off. */
export const AUTO_UPGRADES_CONTENT = 'APT::Periodic::Update-Package-Lists "1";\nAPT::Periodic::Unattended-Upgrade "1";\n';

const periodicOn = (entry: { value: string } | null) => entry !== null && entry.value !== "0" && entry.value !== "";

/** Whether apt installs updates by itself, and whether writing `20auto-upgrades` would make it so. */
export function aptAutoUpgrades(files: { name: string; text: string }[]): { enabled: boolean; fixable: boolean; evidence: string[] } {
  const now = aptPeriodic(files);
  const enabled = periodicOn(now.updateLists) && periodicOn(now.unattended);
  const ours = basename(AUTO_UPGRADES_FILE);
  const simulated = files.filter((file) => file.name !== ours);
  const index = simulated.findIndex((file) => file.name !== "apt.conf" && file.name > ours);
  simulated.splice(index < 0 ? simulated.filter((file) => file.name !== "apt.conf").length : index, 0, { name: ours, text: AUTO_UPGRADES_CONTENT });
  const after = aptPeriodic(simulated);
  const evidence = [
    `Update-Package-Lists ${now.updateLists ? `"${now.updateLists.value}" (${now.updateLists.where})` : "non impostato"}`,
    `Unattended-Upgrade ${now.unattended ? `"${now.unattended.value}" (${now.unattended.where})` : "non impostato"}`,
  ];
  return { enabled, fixable: periodicOn(after.updateLists) && periodicOn(after.unattended), evidence };
}

/** `/etc/dnf/automatic.conf`: whether `dnf-automatic.timer` installs, or only downloads. */
export function dnfAutomaticApplies(text: string): boolean {
  let section = "";
  for (const raw of text.split("\n")) {
    const line = raw.trim();
    const header = /^\[([^\]]+)\]$/.exec(line);
    if (header) {
      section = header[1].trim().toLowerCase();
      continue;
    }
    const match = /^apply_updates\s*=\s*(\S+)/i.exec(line);
    if (match && section === "commands") return /^(yes|true|1|on)$/i.test(match[1]);
  }
  return false;
}

/** `fail2ban-client status` (root): how many jails it watches. */
export function parseFail2banJails(text: string): number | null {
  const match = /Number of jail:\s*(\d+)/i.exec(text);
  return match ? Number(match[1]) : null;
}

// --- Docker ------------------------------------------------------------------------------------------------

/** The `argv[]` of `systemctl show docker -p ExecStart`. */
export function parseExecStart(text: string): string[] | null {
  const match = /argv\[\]=([^;]*)/.exec(text);
  if (!match) return null;
  const argv = match[1].trim().split(/\s+/).filter(Boolean);
  return argv.length > 0 ? argv : null;
}

/** The `-H`/`--host` values of dockerd's command line. */
export function dockerHostsFromArgv(argv: readonly string[]): string[] {
  const hosts: string[] = [];
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if ((arg === "-H" || arg === "--host") && argv[i + 1]) hosts.push(argv[++i]);
    else if (/^(-H|--host)=/.test(arg)) hosts.push(arg.slice(arg.indexOf("=") + 1));
    else if (/^-H[a-z]/i.test(arg) && arg.length > 2) hosts.push(arg.slice(2));
  }
  return hosts;
}

/** `/etc/docker/daemon.json`: its `hosts` and whether it asks for TLS. */
export function parseDaemonJson(text: string): { hosts: string[]; tls: boolean } | null {
  try {
    const parsed = JSON.parse(text) as Record<string, unknown>;
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return null;
    const hosts = Array.isArray(parsed.hosts) ? parsed.hosts.filter((host): host is string => typeof host === "string") : [];
    return { hosts, tls: parsed.tlsverify === true || parsed.tls === true };
  } catch {
    return null;
  }
}

/** A Docker host reachable from beyond this machine: `tcp://` not on loopback (`tcp://:2375` is every interface). */
export function exposedDockerHost(host: string): { port: number } | null {
  const match = /^tcp:\/\/(\[[^\]]*\]|[^:/]*)(?::(\d+))?/i.exec(host.trim());
  if (!match) return null;
  const address = match[1].replace(/^\[|\]$/g, "");
  if (address && addressScope(address) === "loopback") return null;
  return { port: match[2] ? Number(match[2]) : 2375 };
}

/**
 * dockerd's command line without the TCP hosts open beyond this machine, for
 * a systemd override. One on loopback stays: something here may use it. Null
 * when it cannot be written safely — a quote or a space in an argument — or
 * when no host would be left, where only a person knows whether `fd://` (the
 * socket systemd hands over) is the one to put back.
 */
export function execStartWithoutTcp(argv: readonly string[]): string | null {
  if (argv.some((arg) => /["'\\\s$`%;]/.test(arg))) return null;
  const out: string[] = [];
  let hosts = 0;
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if ((arg === "-H" || arg === "--host") && argv[i + 1] !== undefined) {
      const value = argv[++i];
      if (exposedDockerHost(value)) continue;
      out.push(arg, value);
      hosts++;
      continue;
    }
    const inline = /^(-H|--host)=(.*)$/.exec(arg) ?? /^(-H)([a-z].*)$/i.exec(arg);
    if (inline) {
      if (exposedDockerHost(inline[2])) continue;
      hosts++;
    }
    out.push(arg);
  }
  return hosts > 0 ? out.join(" ") : null;
}

/** A mount of a project's contract (`source:target[:ro]`) that hands it the Docker socket. */
export function mountsDockerSocket(mounts: readonly string[]): boolean {
  return mounts.some((mount) => /^(\/var)?\/run\/docker\.sock(:|$)/.test(mount.trim()));
}

// --- Facts ----------------------------------------------------------------------------------------------------

export interface SshFacts {
  installed: boolean;
  /** `sshd -T` with root; the files, read the way sshd reads them, without. */
  source: "sshd-T" | "files";
  values: Record<SshdKeyword, SshdValue | null>;
  /** Null: an unreadable file could add a port. */
  ports: number[] | null;
  /** Programs called sshd in `ss -p`, and their ports: what really listens. */
  listening: number[];
  matchOverrides: string[];
  unreadable: string[];
  /** The main file includes `sshd_config.d/*.conf`. */
  includesDropIns: boolean;
  /** What the panel's own drop-in already holds. */
  dropIn: Partial<Record<DropInKeyword, string>>;
  /** Whether a drop-in with these values would decide them; computed against the tree. */
  dropInWins: { root: boolean; password: boolean; both: boolean };
  keys: { found: boolean; where: string[]; unreadable: boolean };
  /** The systemd unit: `ssh` on Debian and Ubuntu, `sshd` on RHEL and Fedora. */
  unit: "ssh" | "sshd";
}

export interface PortOwner {
  port: number;
  kind: "project" | "service" | "project-internal";
  name: string;
  id: string;
  /** Behind the panel's access rules: the gate listens there, and lets only the allowed addresses in. */
  restricted: boolean;
  running: boolean;
  /** Published by Docker, which goes around ufw. */
  docker: boolean;
  dbType: string | null;
}

export interface FirewallFacts {
  ufw: { installed: boolean; enabledAtBoot: boolean | null; active: boolean | null };
  firewalld: { installed: boolean; active: boolean };
  nftables: { active: boolean; inputFilter: boolean | null };
  /** `inputFilter` with root; `persistent`: netfilter-persistent or iptables-services loads rules at boot. */
  iptables: { inputFilter: boolean | null; persistent: boolean };
}

export interface SecurityFacts {
  version: 1;
  checkedAt: string;
  durationMs: number;
  platform: string;
  containerised: boolean;
  root: boolean;
  distro: Distro | null;
  ssh: SshFacts | null;
  /** Null when `ss` was not there or did not answer. */
  listeners: Listener[] | null;
  panelPort: number;
  /** nginx is set up for the names: 80 and 443 are its. */
  nginxReady: boolean;
  owners: PortOwner[];
  firewall: FirewallFacts;
  updates: { tool: "apt-check" | "apt-get" | "dnf" | null; security: number | null; total: number | null; listsAgeDays: number | null };
  reboot: { required: boolean | null; since: string | null; packages: string[] };
  fail2ban: { installed: boolean | null; active: boolean; jails: number | null };
  autoUpdates: {
    kind: "apt" | "dnf" | null;
    installed: boolean | null;
    enabled: boolean | null;
    /** Writing `20auto-upgrades` would turn them on: no later file switches them off again. */
    fixable: boolean;
    evidence: string[];
  };
  http: { publicUrl: string | null; httpsName: string | null; publicAddresses: string[] };
  docker: {
    installed: boolean;
    execStartArgv: string[] | null;
    daemonHosts: string[];
    daemonTls: boolean;
    socketMode: number | null;
    projectsWithSocket: { id: string; name: string }[];
  };
  dataPerms: { supported: boolean; entries: { path: string; kind: "dir" | "file"; mode: number; want: number }[] };
}

// --- Items ----------------------------------------------------------------------------------------------------

export interface SecurityCommands {
  /** Each a command to paste as it is; a multi-line one is one command. */
  lines: string[];
  /** Said above the block, always. */
  warning: string | null;
}

export interface SecurityFixPlan {
  id: SecurityFixId;
  label: string;
  /** What the confirmation says will happen. */
  confirm: string;
}

export interface SecurityAck {
  id: string;
  check: string;
  subject: string;
  note: string | null;
  by: string | null;
  at: string;
}

export interface SecurityItem {
  check: SecurityCheckId;
  /** What inside the check this is about: "" for all of it, `tcp/5432`, `project:<id>`. */
  subject: string;
  title: string;
  tone: SecurityTone;
  state: SecurityItemState;
  /** The verdict, one sentence. */
  text: string;
  /** Why it matters, one sentence. */
  why: string | null;
  /** The proof, for expert mode: files and lines, lines of `ss`, counts. */
  evidence: string[];
  /** For the owner only: the API takes them out for anyone else. */
  commands: SecurityCommands | null;
  fix: SecurityFixPlan | null;
  /** A page of the panel where it is sorted out. */
  href: string | null;
  hrefLabel: string | null;
  accepted: SecurityAck | null;
}

export interface RequestContext {
  /** The request arrived over http from a name or address out there. */
  insecure: boolean;
  /** The caller's address, when a trusted proxy said it: the rule for the panel's direct port. */
  clientIp: string | null;
}

export interface EvaluateOptions {
  acks?: readonly SecurityAck[];
  request?: RequestContext | null;
  /** For «dal 20 novembre». */
  timeZone?: string;
}

const ROOT_NEEDED = "Non verificabile senza root: il pannello non gira da root.";

const WARN_SSH = "Prima entra con la chiave da un secondo terminale, e non chiudere questo.";
const WARN_FIREWALL =
  "Lascia aperta questa sessione finché non sei entrato di nuovo da un secondo terminale. Le porte pubblicate da Docker scavalcano ufw: per i database usa le regole d'accesso.";

function item(
  check: SecurityCheckId,
  fields: Partial<SecurityItem> & Pick<SecurityItem, "tone" | "state" | "text">
): SecurityItem {
  return {
    check,
    subject: "",
    title: CHECK_TITLE[check],
    why: null,
    evidence: [],
    commands: null,
    fix: null,
    href: null,
    hrefLabel: null,
    accepted: null,
    ...fields,
  };
}

const ok = (check: SecurityCheckId, text: string, extra: Partial<SecurityItem> = {}) => item(check, { tone: "ok", state: "ok", text, ...extra });
const unverifiable = (check: SecurityCheckId, text: string, extra: Partial<SecurityItem> = {}) =>
  item(check, { tone: "neutral", state: "unverifiable", text, ...extra });
const info = (check: SecurityCheckId, text: string, extra: Partial<SecurityItem> = {}) => item(check, { tone: "neutral", state: "info", text, ...extra });
const issue = (check: SecurityCheckId, tone: "warn" | "danger", text: string, extra: Partial<SecurityItem> = {}) =>
  item(check, { tone, state: "issue", text, ...extra });

function sshEvidence(ssh: SshFacts, keywords: readonly SshdKeyword[]): string[] {
  const lines = keywords.map((keyword) => {
    const value = ssh.values[keyword];
    return value ? `${keyword} ${value.value} (${value.where})` : `${keyword}: non leggibile`;
  });
  return [...lines, ...ssh.matchOverrides, ...ssh.unreadable.map((file) => `Non leggibile: ${file}`)];
}

function rootCanUsePassword(ssh: SshFacts): boolean | null {
  const password = passwordState(ssh);
  return password === null ? null : password !== "off";
}

/** `on`, `pam` (keyboard-interactive through PAM, which can ask a password), `off`, or null. */
function passwordState(ssh: SshFacts): "on" | "pam" | "off" | null {
  const password = ssh.values.passwordauthentication?.value;
  if (password === undefined) return null;
  if (password === "yes") return "on";
  const kbd = ssh.values.kbdinteractiveauthentication?.value;
  const pam = ssh.values.usepam?.value;
  if (kbd === undefined || pam === undefined) return null;
  return kbd === "yes" && pam === "yes" ? "pam" : "off";
}

/** Whether keyboard-interactive is on: the drop-in turns it off with the password. */
export function kbdInteractiveOn(ssh: Pick<SshFacts, "values">): boolean {
  return ssh.values.kbdinteractiveauthentication?.value === "yes";
}

/**
 * The commands that write the drop-in, check the whole configuration, and
 * reload sshd: a broken file is taken away again rather than left for the
 * next start of sshd to trip on. `reload`, never `restart`: the sessions that
 * are open stay open.
 */
export function sshCommands(unit: "ssh" | "sshd", content: string): string[] {
  return [
    `sudo mkdir -p ${SSH_DROP_IN_DIR} && sudo tee ${SSH_DROP_IN} > /dev/null <<'RUNPANEL_EOF'\n${content}RUNPANEL_EOF`,
    `sudo sshd -t && sudo systemctl reload ${unit} || sudo rm -f ${SSH_DROP_IN}`,
    "sudo sshd -T | grep -iE '^(permitrootlogin|passwordauthentication|kbdinteractiveauthentication) '",
  ];
}

function sshItems(facts: SecurityFacts, acks: readonly SecurityAck[]): SecurityItem[] {
  const ssh = facts.ssh;
  if (!ssh) return [unverifiable("ssh-root", "Non verificabile su questo sistema."), unverifiable("ssh-password", "Non verificabile su questo sistema.")];
  if (!ssh.installed) {
    return [info("ssh-root", "SSH non è installato su questo server."), info("ssh-password", "SSH non è installato su questo server.")];
  }
  const accepted = (check: SecurityCheckId) => acks.some((ack) => ack.check === check && ack.subject === "");
  const rootValue = ssh.values.permitrootlogin?.value ?? null;
  const password = passwordState(ssh);
  const rootIssue = rootValue === "yes";
  const passwordIssue = password === "on" || password === "pam";

  // One file fixes both, and only with a key to get in by: without one,
  // turning the password off — or root's — could leave nobody able to log in.
  // What an accepted risk asks to keep is left out of it.
  const want = { root: rootIssue && !accepted("ssh-root") && ssh.keys.found, password: passwordIssue && !accepted("ssh-password") && ssh.keys.found };
  const settings = sshDropInSettings(ssh.dropIn, kbdInteractiveOn(ssh), want);
  const decides = want.root && want.password ? ssh.dropInWins.both : want.root ? ssh.dropInWins.root : want.password ? ssh.dropInWins.password : false;
  const commands: SecurityCommands | null =
    (want.root || want.password) && decides ? { lines: sshCommands(ssh.unit, sshDropInContent(settings)), warning: WARN_SSH } : null;
  const keyHint = ssh.keys.unreadable
    ? "Non ho trovato una chiave SSH che il pannello possa leggere: prima aggiungine una (dal tuo computer, ssh-copy-id utente@server) ed entra con quella."
    : "Non ho trovato una chiave SSH per root o per un utente con sudo: prima aggiungine una (dal tuo computer, ssh-copy-id utente@server) ed entra con quella.";
  /** What to say when there are no commands to give: why not, and what to do instead. */
  const instead = (keyword: string, value: string): string | null => {
    if (!ssh.keys.found) return keyHint;
    if (commands) return null;
    if (!ssh.includesDropIns) {
      return `${SSHD_CONFIG} non legge la cartella sshd_config.d: scrivi «${keyword} ${value}» in cima a ${SSHD_CONFIG}, poi sudo sshd -t && sudo systemctl reload ${ssh.unit}. Prima entra con la chiave da un secondo terminale.`;
    }
    return `Un'altra impostazione di SSH vince su un file in sshd_config.d: scrivi «${keyword} ${value}» dove è impostato oggi (lo dicono le prove), poi sudo sshd -t && sudo systemctl reload ${ssh.unit}.`;
  };
  const withTail = (base: string, tail: string | null) => (tail ? `${base} ${tail}` : base);

  const items: SecurityItem[] = [];

  // --- root ---
  const rootEvidence = sshEvidence(ssh, ["permitrootlogin", "passwordauthentication"]);
  if (rootValue === null) {
    items.push(unverifiable("ssh-root", facts.root ? "Non verificabile: un file della configurazione di SSH non si legge." : ROOT_NEEDED, { evidence: rootEvidence }));
  } else if (rootIssue) {
    // Red only when the password is known to be on: unknown is not a reason to shout.
    const withPassword = rootCanUsePassword(ssh) === true;
    items.push(
      issue("ssh-root", withPassword ? "danger" : "warn", withPassword ? "SSH lascia entrare root con la password." : "Root può entrare via SSH con ogni metodo.", {
        why: withTail(
          withPassword
            ? "Root è il primo nome che chi attacca prova, su ogni server."
            : "Basta che la password sia accesa, anche per sbaglio, e root è a portata di chi tira a indovinare.",
          want.root ? instead("PermitRootLogin", "prohibit-password") : ssh.keys.found ? null : keyHint
        ),
        evidence: rootEvidence,
        commands: want.root ? commands : null,
      })
    );
  } else {
    const keyOnly = ["prohibit-password", "without-password", "forced-commands-only"].includes(rootValue);
    const matchRoot = ssh.matchOverrides.filter((line) => /permitrootlogin/i.test(line));
    items.push(
      matchRoot.length > 0
        ? issue("ssh-root", "warn", "Per alcuni collegamenti (un blocco Match) root entra con ogni metodo.", { why: "Root è il primo nome che chi attacca prova, su ogni server.", evidence: rootEvidence })
        : ok("ssh-root", keyOnly ? "Root entra solo con una chiave." : "Root non può entrare via SSH.", { evidence: rootEvidence })
    );
  }

  // --- password ---
  const passwordEvidence = [...sshEvidence(ssh, ["passwordauthentication", "kbdinteractiveauthentication", "usepam"]), ...(ssh.keys.where.length > 0 ? [`Chiavi trovate: ${ssh.keys.where.join(", ")}`] : [])];
  if (password === null) {
    items.push(unverifiable("ssh-password", facts.root ? "Non verificabile: un file della configurazione di SSH non si legge." : ROOT_NEEDED, { evidence: passwordEvidence }));
  } else if (passwordIssue) {
    items.push(
      issue("ssh-password", "warn", password === "on" ? "SSH accetta la password." : "SSH può ancora chiedere la password, attraverso PAM.", {
        why: withTail("Chi la indovina entra.", want.password ? instead("PasswordAuthentication", "no") : ssh.keys.found ? null : keyHint),
        evidence: passwordEvidence,
        commands: want.password ? commands : null,
      })
    );
  } else {
    const matchPassword = ssh.matchOverrides.filter((line) => /passwordauthentication/i.test(line));
    items.push(
      matchPassword.length > 0
        ? issue("ssh-password", "warn", "Per alcuni collegamenti (un blocco Match) SSH accetta la password.", { why: "Chi la indovina entra.", evidence: passwordEvidence })
        : ok("ssh-password", "SSH accetta solo le chiavi.", { evidence: passwordEvidence })
    );
  }
  return items;
}

// --- firewall ---

/** The ports SSH listens on as far as the panel can tell, or null when it cannot. */
export function sshPortsFor(facts: SecurityFacts): number[] | null {
  const ssh = facts.ssh;
  if (!ssh) return null;
  if (!ssh.installed) return [];
  if (ssh.ports === null) return null;
  // What sshd really listens on, too: a port changed in the file and never
  // reloaded is still the one the next login knocks on. Allowing one too many
  // costs nothing; one too few shuts the door.
  const listening22 = (facts.listeners ?? []).some((l) => l.proto === "tcp" && l.port === 22 && l.scope !== "loopback");
  return unique([...ssh.ports, ...ssh.listening, ...(listening22 ? [22] : [])]).sort((a, b) => a - b);
}

/** Every TCP port the firewall has to leave open, SSH first. */
export function firewallAllowList(facts: SecurityFacts, sshPorts: readonly number[]): { port: number; label: string }[] {
  const out: { port: number; label: string }[] = [];
  const add = (port: number, label: string) => {
    if (!out.some((entry) => entry.port === port)) out.push({ port, label });
  };
  for (const port of sshPorts) add(port, "SSH");
  add(facts.panelPort, "RunPanel");
  const listening = (port: number) => (facts.listeners ?? []).some((l) => l.proto === "tcp" && l.port === port && l.scope !== "loopback");
  if (facts.nginxReady || listening(80)) add(80, "web");
  if (facts.nginxReady || listening(443)) add(443, "web");
  for (const owner of facts.owners) {
    // A project's port that answers beyond this machine today keeps answering —
    // unless it is a database's, which this list never opens; a gate is the
    // panel's own listener, which ufw would otherwise shut.
    if (owner.kind === "project" && (owner.restricted || (listening(owner.port) && !RISKY_PORTS[owner.port]))) add(owner.port, owner.name);
    if (owner.kind === "service" && owner.restricted) add(owner.port, owner.name);
  }
  return out;
}

/**
 * The commands that turn a firewall on: every allow first, SSH's at the head,
 * the panel's next, `enable` last — chained, so a failed allow never reaches
 * it. Null when there is no tool to name.
 */
export function firewallCommands(
  family: DistroFamily,
  allow: readonly { port: number; label: string }[],
  installed: { ufw: boolean; firewalld: boolean }
): string[] | null {
  if (family === "debian") {
    const steps = [
      ...(installed.ufw ? [] : ["sudo apt-get install -y ufw"]),
      ...allow.map((entry) => `sudo ufw allow ${entry.port}/tcp comment '${safeLabel(entry.label)}'`),
      "sudo ufw --force enable",
    ];
    return [steps.join(" && \\\n")];
  }
  if (family === "rhel") {
    const steps = [
      ...(installed.firewalld ? [] : ["sudo dnf install -y firewalld"]),
      ...allow.map((entry) => `sudo firewall-offline-cmd --add-port=${entry.port}/tcp`),
      "sudo systemctl enable --now firewalld",
    ];
    return [steps.join(" && \\\n")];
  }
  return null;
}

function activeFirewall(firewall: FirewallFacts): string | null {
  if (firewall.ufw.active === true || (firewall.ufw.active === null && firewall.ufw.enabledAtBoot === true)) return "ufw";
  if (firewall.firewalld.active) return "firewalld";
  if (firewall.nftables.inputFilter === true) return "nftables";
  if (firewall.iptables.inputFilter === true) return "iptables";
  return null;
}

function firewallItem(facts: SecurityFacts): SecurityItem {
  const fw = facts.firewall;
  const evidence = [
    `ufw: ${fw.ufw.installed ? `installato, ${fw.ufw.active === null ? (fw.ufw.enabledAtBoot ? "ENABLED=yes in ufw.conf" : "ENABLED=no in ufw.conf") : fw.ufw.active ? "attivo" : "spento"}` : "non installato"}`,
    `firewalld: ${fw.firewalld.installed ? (fw.firewalld.active ? "attivo" : "spento") : "non installato"}`,
    `nftables: ${fw.nftables.active ? "attivo" : "spento"}${fw.nftables.inputFilter === null ? "" : fw.nftables.inputFilter ? ", filtra l'ingresso" : ", non filtra l'ingresso"}`,
  ];
  const found = activeFirewall(fw);
  const dockerNote = facts.docker.installed ? "Le porte pubblicate da Docker lo scavalcano: per i database usa le regole d'accesso." : null;
  if (found) return ok("firewall", `Il firewall è acceso (${found}).`, { why: dockerNote, evidence });
  // Rules something loads at boot that only root can read: they may well filter.
  if (fw.nftables.active && fw.nftables.inputFilter === null) {
    return unverifiable("firewall", "nftables è attivo, ma le sue regole si leggono solo da root.", { evidence });
  }
  if (fw.iptables.persistent && fw.iptables.inputFilter === null) {
    return unverifiable("firewall", "Il server carica regole iptables all'avvio, ma si leggono solo da root.", { evidence: [...evidence, "netfilter-persistent o iptables: attivo"] });
  }
  const sshPorts = sshPortsFor(facts);
  const why = "Senza, ogni programma che ascolta sulla rete è raggiungibile da chiunque.";
  if (!sshPorts) {
    return issue("firewall", "warn", "Il firewall è spento.", {
      why: `${why} Prima scopri su che porta ascolta SSH: il pannello non riesce a leggerlo, e senza saperlo un firewall può chiuderti fuori.`,
      evidence,
    });
  }
  const family = facts.distro?.family ?? "other";
  const allow = firewallAllowList(facts, sshPorts);
  const lines = firewallCommands(family, allow, { ufw: fw.ufw.installed, firewalld: fw.firewalld.installed });
  return issue("firewall", "warn", "Il firewall è spento.", {
    why: lines ? why : `${why} Accendilo con lo strumento del tuo sistema, lasciando aperte prima le porte ${allow.map((entry) => entry.port).join(", ")}.`,
    evidence: [...evidence, `Da lasciare aperte: ${allow.map((entry) => `${entry.port} (${entry.label})`).join(", ")}`],
    commands: lines ? { lines, warning: WARN_FIREWALL } : null,
  });
}

// --- ports ---

const RISKY_PORTS: Record<number, string> = {
  2375: "Docker",
  3306: "MySQL",
  5432: "PostgreSQL",
  6379: "Redis",
  9200: "Elasticsearch",
  9300: "Elasticsearch",
  11211: "Memcached",
  27017: "MongoDB",
};

const DB_LABEL: Record<string, string> = { postgresql: "PostgreSQL", mysql: "MySQL", redis: "Redis", mongodb: "MongoDB" };

/** The UDP ports every server has open for itself: the DHCP clients. */
const SYSTEM_UDP = new Set([68, 546]);

function listenerLine(l: Listener): string {
  return `${l.proto} ${l.address.includes(":") ? `[${l.address}]` : l.address}:${l.port}${l.process ? ` (${l.process})` : ""}`;
}

function portsItems(facts: SecurityFacts): SecurityItem[] {
  const owners = facts.owners;
  const sshPorts = new Set(sshPortsFor(facts) ?? [22]);
  const items: SecurityItem[] = [];
  const reported = new Set<string>();

  const dbOpen = (owner: PortOwner, evidence: string[]) => {
    const key = `tcp/${owner.port}`;
    if (reported.has(key)) return;
    reported.add(key);
    items.push(
      issue("ports", "danger", `Il database «${owner.name}» risponde sulla porta ${owner.port} da Internet.`, {
        subject: key,
        title: `Porta ${owner.port} aperta a tutti`,
        why: "Un database aperto è il primo bersaglio dei robot che provano le password. Docker apre la porta anche se il firewall la chiude: limita chi può collegarsi dalla pagina del database.",
        evidence,
        href: `/services/${owner.id}?tab=settings`,
        hrefLabel: "Chi può collegarsi",
      })
    );
  };

  const listeners = facts.listeners;
  const exposed = (listeners ?? []).filter((l) => l.scope === "any" || l.scope === "public");
  const groups = new Map<string, Listener[]>();
  for (const l of exposed) {
    const key = `${l.proto}/${l.port}`;
    groups.set(key, [...(groups.get(key) ?? []), l]);
  }
  const expected: string[] = [];
  const foreignWeb: number[] = [];
  for (const [key, group] of [...groups.entries()].sort((a, b) => a[1][0].port - b[1][0].port)) {
    const { proto, port } = group[0];
    const evidence = group.map(listenerLine);
    const process = group.find((l) => l.process)?.process ?? null;
    const owner = owners.find((candidate) => candidate.port === port && proto === "tcp");
    if (port === 2375 || port === 2376) continue; // Docker's own check says it
    if (proto === "tcp" && (sshPorts.has(port) || process === "sshd")) {
      expected.push(`${port} SSH`);
      continue;
    }
    if (proto === "tcp" && port === facts.panelPort) {
      expected.push(`${port} pannello`);
      continue;
    }
    // 80 and 443 are a web server's, whoever runs it: the panel's nginx, or
    // another one (Caddy, Traefik, Apache), which the proof names in one line.
    if (proto === "tcp" && (port === 80 || port === 443)) {
      if (facts.nginxReady) expected.push(`${port} nginx`);
      else foreignWeb.push(port);
      continue;
    }
    if (owner?.kind === "service") {
      if (owner.restricted) expected.push(`${port} «${owner.name}», con le regole d'accesso`);
      else dbOpen(owner, evidence);
      continue;
    }
    if (owner?.kind === "project") {
      // A project published on a database's port is most likely that database.
      const engine = RISKY_PORTS[port];
      if (engine && !owner.restricted) {
        reported.add(key);
        items.push(
          issue("ports", "danger", `«${owner.name}» risponde sulla porta ${port}, quella di ${engine}, da Internet.`, {
            subject: key,
            title: `Porta ${port} aperta a tutti`,
            why: "Se è un database, è il primo bersaglio dei robot che provano le password: limita chi può collegarsi dalle impostazioni del progetto. Docker apre la porta anche se il firewall la chiude.",
            evidence,
            href: `/projects/${owner.id}?tab=settings`,
            hrefLabel: "Apri il progetto",
          })
        );
        continue;
      }
      expected.push(`${port} «${owner.name}»${owner.restricted ? ", con le regole d'accesso" : ""}`);
      continue;
    }
    if (owner?.kind === "project-internal") {
      reported.add(key);
      items.push(
        issue("ports", "warn", `«${owner.name}» ascolta sulla porta interna ${port} anche fuori da questa macchina.`, {
          subject: key,
          title: `Porta ${port} aperta`,
          why: "È la porta dietro le regole d'accesso o dietro nginx: aperta a tutti, la regola non filtra più niente.",
          evidence,
          href: `/projects/${owner.id}?tab=settings`,
          hrefLabel: "Apri il progetto",
        })
      );
      continue;
    }
    if (proto === "udp" && SYSTEM_UDP.has(port)) {
      expected.push(`${port}/udp client DHCP`);
      continue;
    }
    const risky = proto === "tcp" ? RISKY_PORTS[port] : undefined;
    reported.add(key);
    items.push(
      risky
        ? issue("ports", "danger", `Un database (${risky}) risponde sulla porta ${port} da Internet.`, {
            subject: key,
            title: `Porta ${port} aperta a tutti`,
            why: "Il pannello non lo gestisce: chiudilo nel suo file di configurazione, o fallo ascoltare solo su 127.0.0.1. Se lo pubblica Docker, il firewall non basta.",
            evidence,
          })
        : issue("ports", "warn", `La porta ${port}${proto === "udp" ? " (udp)" : ""} è aperta e il pannello non sa a cosa serve.`, {
            subject: key,
            title: `Porta ${port}${proto === "udp" ? "/udp" : ""} inattesa`,
            why: process
              ? `La apre ${process}. Se ti serve, accetta il rischio con una nota; altrimenti fermalo o chiudi la porta nel firewall.`
              : "Se ti serve, accetta il rischio con una nota; altrimenti ferma il programma o chiudi la porta nel firewall.",
            evidence,
          })
    );
  }

  // A database published by Docker answers on every interface even when `ss`
  // does not see it (Docker without its userland proxy).
  for (const owner of owners) {
    if (owner.kind === "service" && !owner.restricted && owner.running) {
      dbOpen(owner, [`${DB_LABEL[owner.dbType ?? ""] ?? "database"} pubblicato da Docker su tutte le interfacce, porta ${owner.port}`]);
    }
  }

  if (foreignWeb.length > 0) {
    expected.push(`${foreignWeb.length === 1 ? "Porta" : "Porte"} ${foreignWeb.join(" e ")}: un server web che non è il nginx del pannello.`);
  }
  if (listeners === null && items.length === 0) {
    return [unverifiable("ports", "Non verificabile: manca il comando ss.")];
  }
  if (items.length === 0) {
    return [
      ok("ports", exposed.length === 0 ? "Nessuna porta aperta oltre questa macchina." : `Tutte le porte aperte sono attese (${groups.size}).`, {
        evidence: expected,
      }),
    ];
  }
  return items;
}

// --- updates, reboot, fail2ban, auto-updates ---

function updatesItem(facts: SecurityFacts): SecurityItem {
  const family = facts.distro?.family ?? "other";
  const u = facts.updates;
  if (family === "other") return unverifiable("updates", "Distribuzione non riconosciuta: non so come contare gli aggiornamenti.");
  const evidence = [
    `Strumento: ${u.tool ?? "nessuno"}`,
    ...(u.total !== null ? [`Aggiornamenti in attesa: ${u.total}`] : []),
    ...(u.security !== null ? [`Di sicurezza: ${u.security}`] : []),
    ...(u.listsAgeDays !== null ? [`Liste dei pacchetti di ${plural(u.listsAgeDays, "giorno", "giorni")} fa`] : []),
  ];
  if (u.security === null) {
    return unverifiable(
      "updates",
      family === "rhel" && !facts.root ? ROOT_NEEDED : "Non verificabile: il gestore dei pacchetti non ha risposto.",
      { evidence }
    );
  }
  const upgrade = family === "debian" ? "sudo apt-get update && sudo apt-get upgrade" : "sudo dnf upgrade --security";
  const warning = "Docker può riavviarsi durante l'aggiornamento: i container con una restart policy tornano su da soli.";
  if (u.security > 0) {
    return issue("updates", "warn", `Ci sono ${u.security === 1 ? "1 aggiornamento" : `${u.security} aggiornamenti`} di sicurezza da installare.`, {
      why: "Chiudono falle che chi attacca conosce già.",
      evidence,
      commands: { lines: [upgrade], warning },
    });
  }
  if (family === "debian" && u.listsAgeDays !== null && u.listsAgeDays > 7) {
    return issue("updates", "warn", `Le liste dei pacchetti sono di ${u.listsAgeDays} giorni fa: gli aggiornamenti in attesa potrebbero essere di più.`, {
      why: "Il conto si fa sulle liste che il server ha scaricato l'ultima volta.",
      evidence,
      commands: { lines: ["sudo apt-get update"], warning: null },
    });
  }
  return ok("updates", u.total && u.total > 0 ? `Nessun aggiornamento di sicurezza in attesa (altri ${u.total} disponibili).` : "Nessun aggiornamento di sicurezza in attesa.", { evidence });
}

/** «20 novembre», in the panel's zone. */
export function dayWords(iso: string, timeZone = "UTC"): string {
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) return iso;
  try {
    return new Intl.DateTimeFormat("it-IT", { day: "numeric", month: "long", timeZone }).format(date);
  } catch {
    return new Intl.DateTimeFormat("it-IT", { day: "numeric", month: "long", timeZone: "UTC" }).format(date);
  }
}

function rebootItem(facts: SecurityFacts, timeZone: string): SecurityItem {
  const family = facts.distro?.family ?? "other";
  const r = facts.reboot;
  if (family === "other") return unverifiable("reboot", "Distribuzione non riconosciuta: non so come chiederlo.");
  if (r.required === null) return unverifiable("reboot", family === "rhel" && !facts.root ? ROOT_NEEDED : "Non verificabile.");
  if (!r.required) return ok("reboot", "Nessun riavvio in attesa.");
  return issue("reboot", "warn", r.since ? `Il server va riavviato dal ${dayWords(r.since, timeZone)} per finire un aggiornamento.` : "Il server va riavviato per finire un aggiornamento.", {
    why: "Finché non riavvii, il kernel e le librerie aggiornate non sono in uso.",
    evidence: r.packages.length > 0 ? [`Pacchetti: ${r.packages.slice(0, 20).join(", ")}`] : [],
    // A reboot is a command to paste, never a button: it stops everything.
    commands: { lines: ["sudo reboot"], warning: "Si ferma tutto per un minuto o due. Avvio automatico ti dice cosa ripartirà da solo." },
    href: "/autostart",
    hrefLabel: "Avvio automatico",
  });
}

function fail2banItem(facts: SecurityFacts): SecurityItem {
  const family = facts.distro?.family ?? "other";
  const f = facts.fail2ban;
  const evidence = [`fail2ban: ${f.installed === null ? "sconosciuto" : f.installed ? (f.active ? "attivo" : "spento") : "non installato"}`, ...(f.jails !== null ? [`Jail: ${f.jails}`] : [])];
  if (f.active) {
    if (f.jails === 0) {
      return issue("fail2ban", "warn", "fail2ban è acceso, ma non sorveglia nessun servizio.", {
        why: "Senza una jail per sshd non blocca nessuno.",
        evidence,
        commands: {
          lines: [`sudo tee /etc/fail2ban/jail.d/runpanel-sshd.local > /dev/null <<'RUNPANEL_EOF'\n[sshd]\nenabled = true\nRUNPANEL_EOF`, "sudo fail2ban-client reload"],
          warning: null,
        },
      });
    }
    return ok("fail2ban", "fail2ban è acceso.", { evidence });
  }
  if (f.installed === null) return unverifiable("fail2ban", family === "other" ? "Distribuzione non riconosciuta: non so se è installato." : "Non verificabile.", { evidence });
  if (f.installed) {
    return issue("fail2ban", "warn", "fail2ban è installato ma spento.", {
      why: "Blocca per un po' chi sbaglia la password troppe volte.",
      evidence,
      commands: { lines: ["sudo systemctl enable --now fail2ban"], warning: null },
      fix: facts.root ? { id: "fail2ban", label: "Accendi", confirm: "Il pannello esegue «systemctl enable --now fail2ban»: fail2ban parte adesso e a ogni avvio del server." } : null,
    });
  }
  const password = facts.ssh ? passwordState(facts.ssh) : null;
  if (password === "off") {
    return info("fail2ban", "fail2ban non è installato: con l'accesso solo a chiave serve poco.", { evidence });
  }
  const install =
    family === "debian"
      ? "sudo apt-get install -y fail2ban && sudo systemctl enable --now fail2ban"
      : family === "rhel"
        ? "sudo dnf install -y epel-release && sudo dnf install -y fail2ban && sudo systemctl enable --now fail2ban"
        : null;
  return issue("fail2ban", "warn", "fail2ban non è installato: nessuno ferma chi prova le password.", {
    why: "Blocca per un po' chi sbaglia la password troppe volte.",
    evidence,
    commands: install ? { lines: [install], warning: null } : null,
  });
}

function autoUpdatesItem(facts: SecurityFacts): SecurityItem {
  const family = facts.distro?.family ?? "other";
  const a = facts.autoUpdates;
  if (family === "other" || a.kind === null) return unverifiable("auto-updates", "Distribuzione non riconosciuta: non so come controllarli.");
  const evidence = a.evidence;
  if (a.installed === null || a.enabled === null) return unverifiable("auto-updates", "Non verificabile.", { evidence });
  if (a.enabled) {
    return ok("auto-updates", "Gli aggiornamenti di sicurezza si installano da soli.", { why: "Nessun riavvio automatico: quando serve, te lo dice «Riavvio richiesto».", evidence });
  }
  const why = "Le falle note si chiudono da sole, anche quando nessuno guarda il server. Nessun riavvio automatico.";
  const write = `sudo tee ${AUTO_UPGRADES_FILE} > /dev/null <<'RUNPANEL_EOF'\n${AUTO_UPGRADES_CONTENT}RUNPANEL_EOF`;
  if (a.kind === "apt") {
    if (!a.installed) {
      return issue("auto-updates", "warn", "Gli aggiornamenti automatici non sono installati.", {
        why,
        evidence,
        commands: { lines: ["sudo apt-get install -y unattended-upgrades", write], warning: null },
      });
    }
    return issue("auto-updates", "warn", "Gli aggiornamenti automatici sono spenti.", {
      why: a.fixable ? why : `${why} Un file in /etc/apt/apt.conf.d li spegne dopo 20auto-upgrades: toglilo prima.`,
      evidence,
      commands: { lines: [write], warning: null },
      fix:
        facts.root && a.fixable
          ? {
              id: "auto-updates",
              label: "Accendi",
              confirm: `Il pannello scrive ${AUTO_UPGRADES_FILE}: ogni giorno apt scarica e installa gli aggiornamenti di sicurezza. Nessun riavvio automatico.`,
            }
          : null,
    });
  }
  const timer = "sudo systemctl enable --now dnf-automatic-install.timer";
  if (!a.installed) {
    return issue("auto-updates", "warn", "Gli aggiornamenti automatici non sono installati.", {
      why,
      evidence,
      commands: { lines: [`sudo dnf install -y dnf-automatic && ${timer}`], warning: null },
    });
  }
  return issue("auto-updates", "warn", "Gli aggiornamenti automatici sono spenti.", {
    why,
    evidence,
    commands: { lines: [timer], warning: null },
    fix: facts.root
      ? {
          id: "auto-updates",
          label: "Accendi",
          confirm: "Il pannello accende dnf-automatic-install.timer: ogni giorno dnf installa gli aggiornamenti. Nessun riavvio automatico.",
        }
      : null,
  });
}

// --- http ---

/**
 * The firewall rule that keeps the panel's own port for one address: the way
 * back in when the HTTPS name does not answer stays, for you only. The allow
 * goes in before the general rule comes out.
 */
export function directPortCommands(family: DistroFamily, firewall: string | null, port: number, ip: string | null): string[] | null {
  const address = isIpLiteral(ip) ? ip : "TUO_IP";
  if (firewall === "ufw" || (firewall === null && family === "debian")) {
    return [[`sudo ufw allow from ${address} to any port ${port} proto tcp comment 'RunPanel, solo il tuo IP'`, `sudo ufw delete allow ${port}/tcp`].join(" && \\\n")];
  }
  if (firewall === "firewalld" || (firewall === null && family === "rhel")) {
    const v6 = address.includes(":");
    return [
      [
        `sudo firewall-cmd --permanent --add-rich-rule='rule family="${v6 ? "ipv6" : "ipv4"}" source address="${address}" port port="${port}" protocol="tcp" accept'`,
        `sudo firewall-cmd --permanent --remove-port=${port}/tcp`,
        "sudo firewall-cmd --reload",
      ].join(" && \\\n"),
    ];
  }
  return null;
}

function httpItem(facts: SecurityFacts, request: RequestContext | null): SecurityItem {
  const h = facts.http;
  const evidence: string[] = [];
  let publicUrlInsecure = false;
  if (h.publicUrl) {
    evidence.push(`Indirizzo pubblico: ${h.publicUrl}`);
    try {
      const url = new URL(h.publicUrl);
      publicUrlInsecure = url.protocol === "http:" && !hostIsPrivate(url.hostname);
    } catch {
      /* not a URL: nothing to say about its scheme */
    }
  }
  if (h.httpsName) evidence.push(`Indirizzo HTTPS: https://${h.httpsName}`);
  const panelListeners = facts.listeners === null ? null : facts.listeners.filter((l) => l.proto === "tcp" && l.port === facts.panelPort && l.scope !== "loopback");
  if (panelListeners) evidence.push(...panelListeners.map(listenerLine));
  const exposedOn = panelListeners && panelListeners.some((l) => l.scope === "any" || l.scope === "public") ? h.publicAddresses : [];
  const direct = exposedOn.map((address) => `http://${address.includes(":") ? `[${address}]` : address}:${facts.panelPort}`);
  if (direct.length > 0) evidence.push(`Raggiungibile come ${direct.join(", ")}`);
  const insecureRequest = request?.insecure === true;

  if (!publicUrlInsecure && direct.length === 0 && !insecureRequest) {
    return ok("http", h.httpsName ? "Il pannello si apre in HTTPS, e non risponde in chiaro da fuori." : "Il pannello non risponde in chiaro da fuori.", { evidence });
  }
  const why = "Chi sta in mezzo, su una Wi-Fi o da un provider, legge la password e prende la sessione.";
  const text = insecureRequest
    ? "Stai usando il pannello in chiaro: password e sessione viaggiano senza cifratura."
    : publicUrlInsecure
      ? "L'indirizzo pubblico del pannello è in http: password e sessioni viaggiano in chiaro."
      : h.httpsName
        ? `Il pannello risponde anche in chiaro, su ${direct[0]}.`
        : `Il pannello si apre in chiaro, su ${direct[0]}.`;
  if (!h.httpsName || publicUrlInsecure) {
    return issue("http", "warn", text, { why, evidence, href: "/settings", hrefLabel: "Metti il pannello su HTTPS" });
  }
  // With a name in HTTPS, the direct port is the way back in when the name does
  // not answer: the panel never closes it, it offers to keep it for one address.
  const family = facts.distro?.family ?? "other";
  const lines = direct.length > 0 ? directPortCommands(family, activeFirewall(facts.firewall), facts.panelPort, request?.clientIp ?? null) : null;
  const ipKnown = isIpLiteral(request?.clientIp ?? null);
  return issue("http", "warn", text, {
    why: `${why} La porta diretta è la via di recupero se il nome non risponde: il pannello non la chiude mai, ma puoi lasciarla solo al tuo indirizzo.`,
    evidence,
    commands: lines
      ? {
          lines,
          warning: `${ipKnown ? "" : "Metti il tuo indirizzo IP al posto di TUO_IP. "}Funziona con il firewall acceso. Se il tuo indirizzo cambia, da qui entri solo con l'indirizzo HTTPS o da SSH.`,
        }
      : null,
  });
}

// --- Docker ---

function dockerItems(facts: SecurityFacts): SecurityItem[] {
  const d = facts.docker;
  if (!d.installed) return [info("docker", "Docker non c'è su questo server.")];
  const items: SecurityItem[] = [];
  const execHosts = d.execStartArgv ? dockerHostsFromArgv(d.execStartArgv) : [];
  const tlsInArgv = (d.execStartArgv ?? []).some((arg) => /^--tlsverify(=true)?$/.test(arg));
  const listening = (facts.listeners ?? []).filter((l) => l.proto === "tcp" && (l.port === 2375 || l.port === 2376) && l.scope !== "loopback");
  const fromExec = execHosts.map(exposedDockerHost).filter((host): host is { port: number } => host !== null);
  const fromDaemon = d.daemonHosts.map(exposedDockerHost).filter((host): host is { port: number } => host !== null);
  const tls = tlsInArgv || d.daemonTls;
  const ports = unique([...listening.map((l) => l.port), ...fromExec.map((host) => host.port), ...fromDaemon.map((host) => host.port)]);
  const evidence = [
    ...(d.execStartArgv ? [`ExecStart: ${d.execStartArgv.join(" ")}`] : []),
    ...(d.daemonHosts.length > 0 ? [`daemon.json hosts: ${d.daemonHosts.join(", ")}`] : []),
    ...listening.map(listenerLine),
  ];
  if (ports.length > 0) {
    const plain = ports.some((port) => port === 2375) || !tls;
    const commands: string[] = [];
    let note = "";
    if (fromExec.length > 0 && d.execStartArgv) {
      const line = execStartWithoutTcp(d.execStartArgv);
      if (line) {
        commands.push(
          "sudo mkdir -p /etc/systemd/system/docker.service.d",
          `sudo tee /etc/systemd/system/docker.service.d/runpanel-no-tcp.conf > /dev/null <<'RUNPANEL_EOF'\n[Service]\nExecStart=\nExecStart=${line}\nRUNPANEL_EOF`,
          "sudo systemctl daemon-reload && sudo systemctl restart docker"
        );
      } else {
        note = " Togli i -H tcp:// dalla riga ExecStart di Docker con un override di systemd (sudo systemctl edit docker).";
      }
    }
    if (fromDaemon.length > 0) {
      // A JSON file is edited by a person: the panel names the entries, it does not rewrite them.
      note += ` Togli le voci tcp:// aperte (${d.daemonHosts.filter((host) => exposedDockerHost(host)).join(", ")}) da «hosts» in /etc/docker/daemon.json, poi sudo systemctl restart docker.`;
    }
    items.push(
      issue(
        "docker",
        plain ? "danger" : "warn",
        plain ? `Docker risponde sulla porta ${ports[0]} senza password: chi la raggiunge comanda il server.` : `Docker si raggiunge dalla rete sulla porta ${ports[0]}, con TLS.`,
        {
          subject: "tcp",
          title: "Docker su TCP",
          why: `Chi comanda Docker comanda il server: può montare qualsiasi cartella da root. Se qualcosa usa Docker da un'altra macchina, smette di funzionare.${note}`,
          evidence,
          commands: commands.length > 0 ? { lines: commands, warning: "Docker si riavvia: i container con una restart policy tornano su da soli." } : null,
        }
      )
    );
  }
  if (d.socketMode !== null && (d.socketMode & 0o002) !== 0) {
    items.push(
      issue("docker", "danger", "Il socket di Docker è scrivibile da tutti: ogni utente del server comanda Docker.", {
        subject: "socket",
        title: "Socket di Docker",
        why: "Chi comanda Docker comanda il server.",
        evidence: [`/var/run/docker.sock ${OCTAL(d.socketMode)}`],
        commands: { lines: ["sudo chmod 660 /var/run/docker.sock"], warning: null },
      })
    );
  }
  for (const project of d.projectsWithSocket) {
    items.push(
      issue("docker", "warn", `«${project.name}» monta il socket di Docker: chi controlla l'app comanda il server.`, {
        subject: `project:${project.id}`,
        title: `«${project.name}» comanda Docker`,
        why: "Va bene per strumenti come Portainer o Traefik: se è il caso, accetta il rischio con una nota.",
        evidence: ["/var/run/docker.sock tra i mount del progetto"],
        href: `/projects/${project.id}?tab=settings`,
        hrefLabel: "Apri il progetto",
      })
    );
  }
  if (items.length === 0) {
    return [ok("docker", "Docker non è raggiungibile dalla rete.", { evidence: [...evidence, ...(d.socketMode !== null ? [`/var/run/docker.sock ${OCTAL(d.socketMode)}`] : [])] })];
  }
  return items;
}

// --- data dir ---

function dataPermsItem(facts: SecurityFacts): SecurityItem {
  const p = facts.dataPerms;
  if (!p.supported) return info("data-perms", "Su questo sistema i file non hanno i permessi di Unix.");
  const wrong = p.entries.filter((entry) => (entry.mode & 0o077) !== 0);
  const evidence = p.entries.map((entry) => `${OCTAL(entry.mode)} ${entry.path}${(entry.mode & 0o077) !== 0 ? ` (deve essere ${OCTAL(entry.want)})` : ""}`);
  if (wrong.length === 0) return ok("data-perms", "La cartella dati e i file del pannello li legge solo il pannello.", { evidence });
  const dirs = wrong.filter((entry) => entry.kind === "dir").map((entry) => shellQuote(entry.path));
  const files = wrong.filter((entry) => entry.kind === "file").map((entry) => shellQuote(entry.path));
  const lines = [[...(dirs.length > 0 ? [`chmod 700 ${dirs.join(" ")}`] : []), ...(files.length > 0 ? [`chmod 600 ${files.join(" ")}`] : [])].join(" && ")];
  return issue("data-perms", "warn", wrong.length === 1 ? "Un elemento della cartella dati è leggibile da altri utenti del server." : `${wrong.length} elementi della cartella dati sono leggibili da altri utenti del server.`, {
    why: "Dentro ci sono le variabili cifrate, la chiave per leggerle e i backup.",
    evidence,
    commands: { lines, warning: "Da eseguire come l'utente che fa girare il pannello." },
    fix: {
      id: "data-perms",
      label: "Correggi",
      confirm: `Il pannello mette ${[
        ...(dirs.length > 0 ? [`a 0700 ${wrong.filter((entry) => entry.kind === "dir").map((entry) => entry.path).join(", ")}`] : []),
        ...(files.length > 0 ? [`a 0600 ${wrong.filter((entry) => entry.kind === "file").map((entry) => entry.path).join(", ")}`] : []),
      ].join(" e ")}, come fa con quello che crea. Nient'altro cambia, e le app continuano a girare.`,
    },
  });
}

// --- Report ------------------------------------------------------------------------------------------------------

export interface SecurityCounts {
  /** How many checks there are, not items: «Controlli». */
  checks: number;
  toFix: number;
  accepted: number;
  unverifiable: number;
}

export interface SecurityReport {
  checkedAt: string;
  root: boolean;
  containerised: boolean;
  /** False on anything but a Linux server outside a container: everything is neutral. */
  applicable: boolean;
  distro: string | null;
  items: SecurityItem[];
  counts: SecurityCounts;
}

export function isApplicable(facts: SecurityFacts): boolean {
  return facts.platform === "linux" && !facts.containerised;
}

function ackFor(acks: readonly SecurityAck[], check: SecurityCheckId, subject: string): SecurityAck | null {
  return acks.find((ack) => ack.check === check && ack.subject === subject) ?? acks.find((ack) => ack.check === check && ack.subject === "") ?? null;
}

export function countItems(items: readonly SecurityItem[]): SecurityCounts {
  return {
    checks: SECURITY_CHECKS.length,
    toFix: items.filter((entry) => entry.state === "issue" && !entry.accepted).length,
    accepted: items.filter((entry) => entry.state === "issue" && entry.accepted).length,
    unverifiable: items.filter((entry) => entry.state === "unverifiable").length,
  };
}

/** Every item for these facts, with the accepted risks marked and this request taken into account. */
export function evaluateSecurity(facts: SecurityFacts, options: EvaluateOptions = {}): SecurityReport {
  const acks = options.acks ?? [];
  const applicable = isApplicable(facts);
  let items: SecurityItem[];
  if (!applicable) {
    const text = facts.containerised
      ? "Il pannello gira in un container: questo controllo guarderebbe il container, non il server."
      : "Si controlla solo su un server Linux.";
    items = SECURITY_CHECKS.map((check) => info(check, text));
  } else {
    items = [
      ...sshItems(facts, acks),
      firewallItem(facts),
      ...portsItems(facts),
      updatesItem(facts),
      rebootItem(facts, options.timeZone ?? "UTC"),
      fail2banItem(facts),
      autoUpdatesItem(facts),
      httpItem(facts, options.request ?? null),
      ...dockerItems(facts),
      dataPermsItem(facts),
    ];
  }
  items = items.map((entry) => (entry.state === "issue" ? { ...entry, accepted: ackFor(acks, entry.check, entry.subject) } : entry));
  return {
    checkedAt: facts.checkedAt,
    root: facts.root,
    containerised: facts.containerised,
    applicable,
    distro: facts.distro?.name ?? null,
    items,
    counts: countItems(items),
  };
}

/**
 * What the API hands to someone who is not the owner: the verdicts and the
 * accepted risks with their notes; no commands, no buttons, and not who
 * accepted them.
 */
export function forViewer(items: readonly SecurityItem[], owner: boolean): SecurityItem[] {
  return owner
    ? [...items]
    : items.map((entry) => ({ ...entry, commands: null, fix: null, accepted: entry.accepted ? { ...entry.accepted, by: null } : null }));
}

/** A one-click fix that applies to these facts now, and whether it needs root that the panel lacks. */
export function fixAvailability(facts: SecurityFacts, fix: SecurityFixId): { ok: true } | { ok: false; reason: string } {
  if (!isApplicable(facts)) return { ok: false, reason: "Su questo sistema il controllo di sicurezza non si applica." };
  const report = evaluateSecurity(facts);
  if (report.items.some((entry) => entry.fix?.id === fix)) return { ok: true };
  // The fixes are named after their checks.
  const open = report.items.some((entry) => entry.check === fix && entry.state === "issue");
  if (open && fix !== "data-perms" && !facts.root) return { ok: false, reason: "Serve il pannello da root: usa i comandi da incollare." };
  return { ok: false, reason: open ? "Non si può fare con un clic: guarda i comandi da incollare." : "Non c'è niente da correggere." };
}

// --- Notifications ------------------------------------------------------------------------------------------------

export interface SecurityNotice {
  check: SecurityCheckId;
  title: string;
  items: string[];
}

/**
 * Which checks to announce (`security.issue`): one that has a red item, not
 * accepted, that was not red at the previous check — and no check more than
 * once a day. Returns the notices and the updated times.
 */
export function securityNotices(
  previous: readonly SecurityItem[] | null,
  current: readonly SecurityItem[],
  lastNotified: Readonly<Record<string, string>>,
  now: number
): { notices: SecurityNotice[]; notified: Record<string, string> } {
  const wasRed = new Set((previous ?? []).filter((entry) => entry.tone === "danger").map((entry) => `${entry.check}|${entry.subject}`));
  const fresh = current.filter((entry) => entry.tone === "danger" && entry.state === "issue" && !entry.accepted && !wasRed.has(`${entry.check}|${entry.subject}`));
  const notified: Record<string, string> = { ...lastNotified };
  const notices: SecurityNotice[] = [];
  for (const check of unique(fresh.map((entry) => entry.check))) {
    const last = Date.parse(lastNotified[check] ?? "");
    if (Number.isFinite(last) && now - last < NOTIFY_GAP_MS) continue;
    const mine = fresh.filter((entry) => entry.check === check);
    notices.push({ check, title: mine.length === 1 ? mine[0].title : CHECK_TITLE[check], items: mine.slice(0, 5).map((entry) => entry.text) });
    notified[check] = new Date(now).toISOString();
  }
  return { notices, notified };
}

/** The row of the Diagnostica: «Sicurezza: 2 punti da sistemare». */
export function diagnosticSummary(report: SecurityReport): { tone: SecurityTone; detail: string } {
  const open = report.items.filter((entry) => entry.state === "issue" && !entry.accepted);
  if (open.length === 0) {
    return { tone: "ok", detail: report.counts.unverifiable > 0 ? `Nessun punto da sistemare (${report.counts.unverifiable} non verificabili)` : "Nessun punto da sistemare" };
  }
  return {
    tone: open.some((entry) => entry.tone === "danger") ? "danger" : "warn",
    detail: `${open.length === 1 ? "1 punto" : `${open.length} punti`} da sistemare`,
  };
}

/** Narrow what came back from `settings`: facts of this version, or nothing. */
export function parseStoredFacts(raw: string | null | undefined): SecurityFacts | null {
  if (!raw) return null;
  try {
    const parsed = JSON.parse(raw) as Partial<SecurityFacts>;
    if (!parsed || parsed.version !== 1 || typeof parsed.checkedAt !== "string") return null;
    return parsed as SecurityFacts;
  } catch {
    return null;
  }
}
