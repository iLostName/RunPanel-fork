/**
 * Moving a project to another server of the cluster: the rules and the
 * words, free of imports.
 *
 * The server the project leaves drives the move, one step after the other,
 * each written in the move's journal before the next starts, so any of them
 * can be run again after an interruption (services/project-move/). Everything
 * that decides what happens lives here, so `project-move-unit` proves it
 * without a store, Docker, nginx, a second server or a clock:
 *
 *  - the steps and the states (`MOVE_STEPS`, `nextStep`, `canAbort`), what a
 *    failure does at each step (`onFailure`) and what undoing them takes from
 *    any point (`rollbackActions`);
 *  - the check before anything is touched (`planMove`): what blocks, what
 *    asks to be confirmed, the port and the slug on the other server, the
 *    variable groups it lacks, the databases other projects read, the time
 *    the site stays in maintenance;
 *  - the DNS: the words for a record changed by hand (`dnsInstructions`) and
 *    the requests that change it on Cloudflare and put it back
 *    (`cloudflareSwitchCalls`, `cloudflareRestoreCalls`);
 *  - the sentences the page, the notifications and the trash say.
 *
 * The package that crosses servers is sealed in lib/move-seal.ts, which needs
 * `node:crypto`: kept apart, so the browser can import this file.
 */

/** Bumped when the server that receives changes in a way an older sender must notice. */
export const MOVE_PROTOCOL = 1;

export const MOVE_STEPS = ["check", "prepare", "window", "export", "transfer", "import", "deploy", "switch", "dns", "finish"] as const;
export type MoveStep = (typeof MOVE_STEPS)[number];

/**
 * `running` a step is under way; `waiting` for a person or for the DNS;
 * `paused` stopped by a restart of the panel or after a failure past the
 * switch, until someone resumes or aborts it; `done`, `aborted`, `failed`
 * are final — `failed` only when even undoing it did not finish.
 */
export type MoveState = "running" | "waiting" | "paused" | "done" | "aborted" | "failed";
export const MOVE_STATES: readonly MoveState[] = ["running", "waiting", "paused", "done", "aborted", "failed"];
export type MoveDirection = "out" | "in";

/** What the guards answer while a move holds the project. */
export const MOVING_MESSAGE = "Il progetto si sta spostando";
export const MOVING_CODE = "moving";

/** A move paused inside the maintenance window goes back by itself after this long: the site is down. */
export const AUTO_ROLLBACK_MS = 10 * 60_000;

/** The TTL a record gets while it moves: a minute, so a change and its undoing travel fast. */
export const MOVE_DNS_TTL = 60;

/** The size of the piece that measures the line between the two servers. */
export const PROBE_BYTES = 8 * 1024 * 1024;

/** The note on the maintenance page while the site moves. */
export const MOVE_MAINTENANCE_NOTE = "Stiamo spostando il sito";

/** The backup's policy name, as the runs list shows it. */
export function moveBackupName(to: string): string {
  return `Trasloco su «${to}»`;
}

export function isMoveStep(value: unknown): value is MoveStep {
  return typeof value === "string" && (MOVE_STEPS as readonly string[]).includes(value);
}

export function isMoveState(value: unknown): value is MoveState {
  return typeof value === "string" && (MOVE_STATES as readonly string[]).includes(value);
}

/** Still under way: running, waiting for someone, or paused. */
export function isActiveState(state: string): boolean {
  return state === "running" || state === "waiting" || state === "paused";
}

export function stepIndex(step: string): number {
  return (MOVE_STEPS as readonly string[]).indexOf(step);
}

export function nextStep(step: MoveStep): MoveStep | null {
  const index = stepIndex(step);
  return index >= 0 && index < MOVE_STEPS.length - 1 ? MOVE_STEPS[index + 1] : null;
}

/** Whether `a` comes before `b`. */
export function isBefore(a: MoveStep, b: MoveStep): boolean {
  return stepIndex(a) < stepIndex(b);
}

/**
 * The site is closed to its visitors: from the window until the new server
 * serves it. Inside it, a pause that nobody decides on goes back by itself.
 */
export function inMaintenanceWindow(step: MoveStep, switched = false): boolean {
  if (stepIndex(step) < stepIndex("window")) return false;
  if (step === "switch") return !switched;
  return isBefore(step, "switch");
}

/**
 * «Annulla e riaccendi»: until the DNS has changed. Once the move is
 * finishing, the old copy is on its way to the trash and there is nothing to
 * light up again.
 */
export function canAbort(input: { state: string; step: MoveStep }): boolean {
  return isActiveState(input.state) && isBefore(input.step, "finish");
}

/** «Riprendi» brings a paused move back to the step it stopped at. */
export function canResume(input: { state: string }): boolean {
  return input.state === "paused";
}

/**
 * What a step that keeps failing does. Before the switch the old server is
 * still the one with every byte: undo it all, and the site is back. From the
 * switch on, the new server may already be receiving visitors and writes:
 * stop, say so, and let a person decide.
 */
export function onFailure(step: MoveStep): "rollback" | "pause" {
  return isBefore(step, "switch") ? "rollback" : "pause";
}

/**
 * Whether the backup a move took stays pinned: while the move is under way,
 * and once it is done for as long as the copy it left behind waits in the
 * trash — it is the point to come back to. Undone, or its trash entry purged
 * or restored, the pin goes and the archive is a run like any other: never
 * deleted here. `trashState` is the entry's, null once it is gone.
 */
export function moveBackupPinned(input: { moveState: string; trashState: string | null }): boolean {
  if (isActiveState(input.moveState)) return true;
  if (input.moveState !== "done") return false;
  return input.trashState === "trashed" || input.trashState === "failed" || input.trashState === "restoring" || input.trashState === "purging";
}

/** A move paused inside the window, past its ten minutes. */
export function autoRollbackDue(input: { state: string; step: MoveStep; switched: boolean; pausedAt: string | null }, now: number): boolean {
  if (input.state !== "paused" || !input.pausedAt) return false;
  if (!inMaintenanceWindow(input.step, input.switched)) return false;
  const at = Date.parse(input.pausedAt);
  return Number.isFinite(at) && now - at >= AUTO_ROLLBACK_MS;
}

// --- Undoing it ------------------------------------------------------------------------------------

/**
 * One thing undone, in this order:
 *
 *  - `dns-back` the records Cloudflare changed, put back as they were;
 *  - `target-trash` the new server stops the app and puts its copy in its
 *    trash: past the switch it may hold writes the old one does not have;
 *  - `target-delete` before it, the new server deletes for real what it
 *    made: copies of what the old server still has;
 *  - `source-maintenance` the planned maintenance back as it was;
 *  - `source-settings` autostart, auto-deploy, scheduled restart and tasks back;
 *  - `source-start` the app started again from its last deploy, if it was up;
 *  - `source-release` the project out of the move: its pages answer again.
 */
export type RollbackAction = "dns-back" | "target-trash" | "target-delete" | "source-maintenance" | "source-settings" | "source-start" | "source-release";

export interface RollbackInput {
  /** The new server answered that it made the project. */
  targetCreated: boolean;
  /** The maintenance went on and the settings off, on this server. */
  windowOpened: boolean;
  /** The app answered before the window (running, asleep, or serving after a failed deploy). */
  wasUp: boolean;
  /** The new server serves the names. */
  switched: boolean;
  /** Cloudflare records were changed. */
  dnsChanged: boolean;
}

/** How the planned maintenance was before the window, to put it back. */
export interface MaintenanceBefore {
  planned: number;
  note: string | null;
  until: string | null;
  since: string | null;
}

/**
 * The journal of the server the project leaves, sealed in `project_moves`.
 * Each part is written before what it describes is done — `prepareSent`
 * before the request, `window` with the settings as they were before any is
 * switched off, `switched` before the new server is told to serve, each
 * Cloudflare record as it is changed — so
 * a move interrupted anywhere is undone as if that part had happened, which
 * undoes nothing that was not there.
 */
export interface OutJournal {
  v: 1;
  targetName: string;
  options: { dns: "cloudflare" | "manual" | "none"; backupPolicyId: string | null; accept: string[] };
  plan: { slug: string; port: number | null; servicePorts: Record<string, number>; newDomains: string[]; estimateSeconds: number };
  prepareSent?: boolean;
  created?: { slug: string; port: number | null; at: string };
  window?: {
    wasUp: boolean;
    asleep: boolean;
    maintenance: MaintenanceBefore | null;
    autostart: number | null;
    autoDeploy: number;
    restartCron: string | null;
    /** The ids of the tasks that were on. */
    tasks: string[];
    at: string;
  };
  export?: { runId: string; file: string; fileName: string; sha256: string; bytes: number; keyId: string; password: string };
  transfer?: { ref: string; bytes: number; at: string };
  imported?: { at: string };
  deployed?: { deploymentId: string | null; started: boolean; at: string };
  /** Written before the new server is told to serve; `done` once it does and the records moved. */
  switched?: {
    done: boolean;
    at: string | null;
    targetAddresses: AddressSet;
    cloudflare: { hostname: string; zoneId: string; before: CloudflareRecord[]; after: CloudflareRecord[] }[];
    manual: { hostname: string; before: AddressSet; lines: string[] }[];
  };
  dnsDone?: { at: string; by: "check" | "person" | "finish" };
  finished?: { targetDone: boolean; trashId: string | null; at: string };
  pausedAt?: string | null;
  /** The suite's pause (`testPauseStep`) happened already: once per move. */
  testHeld?: boolean;
  /** What happened, step by step, for expert mode: names and numbers, never a value or a password. */
  lines: { at: string; step: MoveStep; text: string }[];
}

/** The flags `rollbackActions` reads, from a journal as it stands. */
export function rollbackInputOf(journal: Pick<OutJournal, "prepareSent" | "created" | "window" | "switched">): RollbackInput {
  return {
    targetCreated: Boolean(journal.created || journal.prepareSent),
    windowOpened: Boolean(journal.window),
    wasUp: journal.window?.wasUp === true,
    switched: Boolean(journal.switched),
    dnsChanged: (journal.switched?.cloudflare.length ?? 0) > 0,
  };
}

/**
 * What undoing the move takes, from wherever it stopped. The new server is
 * dealt with first, so the app never runs on both at once; this server last.
 */
export function rollbackActions(input: RollbackInput): RollbackAction[] {
  const actions: RollbackAction[] = [];
  if (input.switched && input.dnsChanged) actions.push("dns-back");
  if (input.switched) actions.push("target-trash");
  else if (input.targetCreated) actions.push("target-delete");
  if (input.windowOpened) {
    actions.push("source-maintenance", "source-settings");
    if (input.wasUp) actions.push("source-start");
  }
  actions.push("source-release");
  return actions;
}

// --- Words ------------------------------------------------------------------------------------

const MINUTE = 60;

/** «6 minuti», «1 minuto», «meno di un minuto». */
export function minutesLabel(seconds: number): string {
  if (!Number.isFinite(seconds) || seconds < 45) return "meno di un minuto";
  const minutes = Math.max(1, Math.round(seconds / MINUTE));
  return minutes === 1 ? "1 minuto" : `${minutes} minuti`;
}

/** Bytes the Italian way: «3,4 GB», «120 GB», «40 MB». */
export function sizeLabel(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes < 0) return "—";
  if (bytes < 1024) return `${Math.round(bytes)} B`;
  const units = ["KB", "MB", "GB", "TB", "PB"];
  let value = bytes / 1024;
  let unit = 0;
  while (value >= 1024 && unit < units.length - 1) {
    value /= 1024;
    unit++;
  }
  const text = value >= 10 ? String(Math.round(value)) : value.toFixed(1).replace(".", ",").replace(/,0$/, "");
  return `${text} ${units[unit]}`;
}

/** The phases the page draws, each one or more steps of the machine. */
export interface MovePhase {
  id: "prepare" | "window" | "copy" | "import" | "deploy" | "check" | "dns" | "finish";
  steps: readonly MoveStep[];
}

export const MOVE_PHASES: readonly MovePhase[] = [
  { id: "prepare", steps: ["check", "prepare"] },
  { id: "window", steps: ["window"] },
  { id: "copy", steps: ["export", "transfer"] },
  { id: "import", steps: ["import"] },
  { id: "deploy", steps: ["deploy"] },
  { id: "check", steps: ["switch"] },
  { id: "dns", steps: ["dns"] },
  { id: "finish", steps: ["finish"] },
];

/** «Preparo «or»» · «Manutenzione accesa» · «Copia dei dati 45%» · … */
export function phaseLabel(phase: MovePhase["id"], to: string, percent: number | null = null): string {
  switch (phase) {
    case "prepare":
      return `Preparo «${to}»`;
    case "window":
      return "Manutenzione accesa";
    case "copy":
      return percent === null ? "Copia dei dati" : `Copia dei dati ${percent}%`;
    case "import":
      return "Ripristino";
    case "deploy":
      return "Deploy";
    case "check":
      return "Controllo";
    case "dns":
      return "DNS";
    case "finish":
      return "Fine";
  }
}

export function phaseOf(step: MoveStep): MovePhase["id"] {
  return MOVE_PHASES.find((phase) => phase.steps.includes(step))?.id ?? "prepare";
}

/** Where each phase stands for a move at `step`: done, the current one, or still to come. */
export function phaseStates(step: MoveStep, state: string): { id: MovePhase["id"]; status: "done" | "current" | "todo" }[] {
  const current = phaseOf(step);
  const at = MOVE_PHASES.findIndex((phase) => phase.id === current);
  return MOVE_PHASES.map((phase, index) => ({
    id: phase.id,
    status: state === "done" || index < at ? "done" : index === at ? "current" : "todo",
  }));
}

export function incomingLabel(from: string): string {
  return `In arrivo da «${from}»`;
}

/** The detail of the trash's entry on the server left behind. */
export function movedDetail(to: string): string {
  return `spostato su «${to}»`;
}

/** «Spostato su «or» il 2 dicembre», for the page a link to the old copy opens. */
export function movedNotice(to: string, day: string): string {
  return `Spostato su «${to}»${day ? ` il ${day}` : ""}`;
}

/** The extra confirmation before bringing back a copy that moved. */
export function restoreTwiceWarning(name: string, to: string): string {
  return `«${name}» gira già su «${to}»: ripristinarlo qui lo fa girare in due posti.`;
}

export const MOVED_RESTORE_CODE = "moved_elsewhere";

export function doneSentence(name: string, to: string, downtimeMs: number | null): string {
  return downtimeMs === null || downtimeMs <= 0
    ? `${name} è su «${to}»`
    : `${name} è su «${to}»: ${minutesLabel(downtimeMs / 1000)} di manutenzione`;
}

export function abortedSentence(name: string, from: string): string {
  return `Trasloco annullato: ${name} è tornato su «${from}»`;
}

export const PAUSED_SENTENCE = "Trasloco interrotto: riprendi o annulla";

export function dnsNeededSentence(lines: readonly string[]): string {
  return lines.length > 0 ? `Serve il DNS: ${lines[0].charAt(0).toLowerCase()}${lines[0].slice(1)}` : "Serve il DNS";
}

// --- The DNS -------------------------------------------------------------------------------------

export interface AddressSet {
  v4: readonly string[];
  v6: readonly string[];
}

const join = (values: readonly string[]) => values.join(", ");
/** «a», «a e b», «a, b e c». */
const andList = (values: readonly string[]) => (values.length <= 1 ? (values[0] ?? "") : `${values.slice(0, -1).join(", ")} e ${values[values.length - 1]}`);

/**
 * What to change by hand at the DNS provider, one sentence per record:
 * «Cambia il record A di shop.esempio.it da 203.0.113.7 a 198.51.100.9.»
 * A name that today goes through a wildcard (`*.esempio.it`) needs a record
 * of its own: changing the wildcard would move every other name with it.
 */
export function dnsInstructions(input: { hostname: string; from: AddressSet; to: AddressSet; wildcard: string | null }): string[] {
  const { hostname, from, to } = input;
  const lines: string[] = [];
  const family = (type: "A" | "AAAA", before: readonly string[], after: readonly string[]) => {
    if (after.length > 0) {
      if (before.length === 0) lines.push(`Crea un record ${type} per ${hostname} con ${join(after)}.`);
      else if (join(before) !== join(after)) lines.push(`Cambia il record ${type} di ${hostname} da ${join(before)} a ${join(after)}.`);
    } else if (before.length > 0) {
      lines.push(`Togli il record ${type} di ${hostname} (${join(before)}): il server nuovo non ha un indirizzo ${type === "A" ? "IPv4" : "IPv6"}.`);
    }
  };
  family("A", from.v4, to.v4);
  family("AAAA", from.v6, to.v6);
  if (input.wildcard && lines.length > 0) {
    const types = [to.v4.length > 0 ? "A" : null, to.v6.length > 0 ? "AAAA" : null].filter(Boolean).join(" e ");
    lines.push(`Oggi il nome passa dal record jolly ${input.wildcard}: aggiungi un record ${types || "A"} solo per ${hostname}.`);
  }
  return lines;
}

/** The same records put back, after a move undone past the switch. */
export function dnsRollbackInstructions(input: { hostname: string; before: AddressSet; now: AddressSet }): string[] {
  const lines: string[] = [];
  const family = (type: "A" | "AAAA", before: readonly string[], now: readonly string[]) => {
    if (before.length > 0 && join(before) !== join(now)) lines.push(`Rimetti il record ${type} di ${input.hostname} a ${join(before)}.`);
    if (before.length === 0 && now.length > 0) lines.push(`Togli il record ${type} di ${input.hostname} che punta a ${join(now)}.`);
  };
  family("A", input.before.v4, input.now.v4);
  family("AAAA", input.before.v6, input.now.v6);
  return lines;
}

/**
 * Whether a name answers through a wildcard: its addresses are the ones a
 * random name of the same domain gets, and there are some. The service asks
 * both of them; this decides.
 */
export function viaWildcard(exact: readonly string[], random: readonly string[]): boolean {
  if (exact.length === 0 || random.length === 0) return false;
  const a = [...exact].sort().join(",");
  const b = [...random].sort().join(",");
  return a === b;
}

/** `*.esempio.it` for `shop.esempio.it` under the domain `esempio.it`; null for the apex. */
export function wildcardFor(hostname: string, domain: string): string | null {
  return hostname !== domain && hostname.endsWith(`.${domain}`) ? `*.${hostname.slice(hostname.indexOf(".") + 1)}` : null;
}

// --- Cloudflare ------------------------------------------------------------------------------------

export interface CloudflareRecord {
  id: string;
  type: "A" | "AAAA";
  name: string;
  content: string;
  ttl: number;
  proxied: boolean;
}

export interface CloudflareCall {
  method: "POST" | "PATCH" | "DELETE";
  path: string;
  body: Record<string, unknown> | null;
}

const recordsPath = (zoneId: string) => `/zones/${encodeURIComponent(zoneId)}/dns_records`;
const recordPath = (zoneId: string, id: string) => `${recordsPath(zoneId)}/${encodeURIComponent(id)}`;

/**
 * The requests that point a name at the new server: per family, the first
 * record of that name changed in place (its proxy kept as it was, the TTL a
 * minute), any other of the same family removed — a second A record would
 * keep sending visitors to the old server — and one created when there was
 * none. A family the new server has no address for loses its records, which
 * would point at the old one. `existing` is every A and AAAA of exactly that
 * name, as Cloudflare listed them: what the journal keeps to put them back.
 */
export function cloudflareSwitchCalls(input: {
  zoneId: string;
  name: string;
  existing: readonly CloudflareRecord[];
  to: { v4: string | null; v6: string | null };
}): CloudflareCall[] {
  const calls: CloudflareCall[] = [];
  const own = input.existing.filter((record) => record.name === input.name);
  // A record created fresh follows whatever the name had: proxied through Cloudflare or not.
  const proxied = own.some((record) => record.proxied);
  for (const [type, content] of [
    ["A", input.to.v4],
    ["AAAA", input.to.v6],
  ] as const) {
    const records = own.filter((record) => record.type === type);
    if (!content) {
      for (const record of records) calls.push({ method: "DELETE", path: recordPath(input.zoneId, record.id), body: null });
      continue;
    }
    const [first, ...rest] = records;
    if (first) {
      calls.push({
        method: "PATCH",
        path: recordPath(input.zoneId, first.id),
        body: { type, name: input.name, content, ttl: MOVE_DNS_TTL, proxied: first.proxied },
      });
      for (const record of rest) calls.push({ method: "DELETE", path: recordPath(input.zoneId, record.id), body: null });
    } else {
      calls.push({ method: "POST", path: recordsPath(input.zoneId), body: { type, name: input.name, content, ttl: MOVE_DNS_TTL, proxied } });
    }
  }
  return calls;
}

/**
 * The records put back as they were: each one changed returns to its old
 * content, TTL and proxy; each one removed is created again; each one the
 * move created goes. `after` is what exists now, by id.
 */
export function cloudflareRestoreCalls(input: {
  zoneId: string;
  before: readonly CloudflareRecord[];
  after: readonly CloudflareRecord[];
}): CloudflareCall[] {
  const calls: CloudflareCall[] = [];
  const beforeIds = new Set(input.before.map((record) => record.id));
  for (const record of input.after) {
    if (!beforeIds.has(record.id)) calls.push({ method: "DELETE", path: recordPath(input.zoneId, record.id), body: null });
  }
  const afterIds = new Set(input.after.map((record) => record.id));
  for (const record of input.before) {
    const body = { type: record.type, name: record.name, content: record.content, ttl: record.ttl, proxied: record.proxied };
    calls.push(
      afterIds.has(record.id)
        ? { method: "PATCH", path: recordPath(input.zoneId, record.id), body }
        : { method: "POST", path: recordsPath(input.zoneId), body }
    );
  }
  return calls;
}

/** A record as Cloudflare lists it, or null for anything else. */
export function readCloudflareRecord(raw: unknown): CloudflareRecord | null {
  if (!raw || typeof raw !== "object") return null;
  const r = raw as Record<string, unknown>;
  if (typeof r.id !== "string" || (r.type !== "A" && r.type !== "AAAA") || typeof r.name !== "string" || typeof r.content !== "string") return null;
  return {
    id: r.id,
    type: r.type,
    name: r.name.toLowerCase(),
    content: r.content,
    ttl: typeof r.ttl === "number" && r.ttl > 0 ? r.ttl : 1,
    proxied: r.proxied === true,
  };
}

/** The real API, or the suite's stand-in: only on this machine's loopback, and in a production build only with the override allowed. */
export const CLOUDFLARE_API = "https://api.cloudflare.com/client/v4";
export const TEST_CLOUDFLARE_API_ENV = "RUNPANEL_CLOUDFLARE_API";

/**
 * The suite's way to hold a move before one step, as a restart of the panel
 * would: there it pauses, once per move, and waits for «Riprendi» or
 * «Annulla». Fenced like every test override: a production build ignores it
 * unless `RUNPANEL_ALLOW_TEST_OVERRIDES=1` says so too. Not documented.
 */
export const TEST_MOVE_PAUSE_ENV = "RUNPANEL_TEST_MOVE_PAUSE";

export function testPauseStep(env: Readonly<Record<string, string | undefined>>): MoveStep | null {
  const raw = env[TEST_MOVE_PAUSE_ENV]?.trim();
  if (!raw || !isMoveStep(raw)) return null;
  if (env.NODE_ENV === "production" && env.RUNPANEL_ALLOW_TEST_OVERRIDES !== "1") return null;
  return raw;
}

export function cloudflareApiBase(env: Readonly<Record<string, string | undefined>>): string {
  const raw = env[TEST_CLOUDFLARE_API_ENV]?.trim();
  if (!raw) return CLOUDFLARE_API;
  if (env.NODE_ENV === "production" && env.RUNPANEL_ALLOW_TEST_OVERRIDES !== "1") return CLOUDFLARE_API;
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    return CLOUDFLARE_API;
  }
  const host = url.hostname.replace(/^\[|\]$/g, "");
  const loopback = host === "localhost" || host === "::1" || /^127(?:\.\d{1,3}){3}$/.test(host);
  if ((url.protocol !== "http:" && url.protocol !== "https:") || !loopback) return CLOUDFLARE_API;
  return `${url.origin}${url.pathname.replace(/\/+$/, "")}`;
}

// --- The estimate ---------------------------------------------------------------------------------

/** How fast an archive is written and read back on a server: rough, on the safe side. */
const EXPORT_BYTES_PER_SECOND = 60 * 1024 * 1024;
const IMPORT_BYTES_PER_SECOND = 40 * 1024 * 1024;
/** Stopping, the requests between the servers, starting: what any move costs. */
const FIXED_SECONDS = 45;

export interface DowntimeEstimate {
  seconds: number;
  text: string;
}

/**
 * How long the site stays in maintenance: the archive written, sent at the
 * measured speed, read back, plus the last build, plus the fixed part.
 */
export function estimateDowntime(input: { bytes: number; bytesPerSecond: number | null; buildSeconds: number | null; willStart: boolean }): DowntimeEstimate {
  const bytes = Math.max(0, input.bytes);
  const speed = input.bytesPerSecond && input.bytesPerSecond > 0 ? input.bytesPerSecond : null;
  const transfer = speed ? bytes / speed : bytes / (10 * 1024 * 1024);
  const build = input.willStart ? Math.max(0, input.buildSeconds ?? 0) : 0;
  const seconds = Math.ceil(bytes / EXPORT_BYTES_PER_SECOND + transfer + bytes / IMPORT_BYTES_PER_SECOND + build + FIXED_SECONDS);
  const parts = [`${sizeLabel(bytes)}${speed ? ` a ${sizeLabel(speed)}/s misurati` : ""}`];
  if (input.willStart && input.buildSeconds && input.buildSeconds > 0) parts.push(`più la build (${minutesLabel(input.buildSeconds)} l'ultima volta)`);
  return { seconds, text: `Il sito resterà in manutenzione circa ${minutesLabel(seconds)}: ${parts.join(", ")}.` };
}

// --- The check ------------------------------------------------------------------------------------

export type PlanLevel = "ok" | "confirm" | "block";

export interface PlanItem {
  /** Stable, so a confirmation can name it (`accept`). */
  id: string;
  level: PlanLevel;
  text: string;
}

export type AppState = "running" | "stopped" | "asleep" | "error" | "deploying";

export interface SourceHost {
  hostname: string;
  domain: string;
  /** The name is under sslip.io or nip.io: it is made again with the new server's address. */
  instant: boolean;
  /** Its addresses now, as the public resolvers answer. */
  current: AddressSet;
  /** `*.esempio.it` when the name answers through a wildcard. */
  wildcard: string | null;
  /**
   * Its domain is on this server's Cloudflare account, whose token can change
   * the record: the server the project leaves drives the move, and changes it.
   */
  cloudflare: boolean;
  /** Every address it has now is one of Cloudflare's proxies (the orange cloud). */
  proxied: boolean;
}

export interface SourceFacts {
  name: string;
  slug: string;
  port: number | null;
  runtime: string;
  /** It is a staging or a preview itself. */
  environmentOf: string | null;
  stagings: number;
  previews: number;
  app: AppState;
  /** The archive, as estimated: code, volumes, databases. */
  bytes: number;
  services: { id: string; name: string; type: string; port: number }[];
  /** Volumes of a Docker or Compose project. */
  volumes: string[];
  hosts: SourceHost[];
  /** Host folders the project mounts: not copied. */
  mounts: string[];
  /** Shared variable groups attached, by name. */
  groups: string[];
  /** Projects that stay here and read one of its databases with `${{ db.… }}`. */
  readers: { service: string; project: string }[];
  /** Cron checks (Salute › Cron) tied to it: they stay here. */
  heartbeats: string[];
  /** How long the last good build took, in seconds. */
  buildSeconds: number | null;
  /** The contract reaches the host: the `host` permission is needed on the other side too. */
  needsHost: boolean;
  /** Something on this server holds it: a deploy, a backup, a restore, another move. */
  busy: string | null;
  /** A backup destination on this server's disk: where the move's archive is written. */
  localDestination: boolean;
  /** Bytes per second between the two servers, measured; null when the measure failed. */
  bytesPerSecond: number | null;
}

export interface TargetFacts {
  protocol: number;
  version: string | null;
  freeBytes: number | null;
  docker: boolean;
  /** nginx and certbot ready to serve the names. */
  proxy: boolean;
  ports: readonly number[];
  slugs: readonly string[];
  hostnames: readonly string[];
  domains: readonly { name: string; cloudflare: boolean }[];
  groups: readonly string[];
  addresses: AddressSet;
  /** A project with the same id is already there. */
  projectExists: boolean;
  busy: string | null;
  /** The account may make domains there (the `host` permission). */
  canCreateDomains: boolean;
  /** The account may give a project the host there. */
  canHost: boolean;
  policies: readonly { id: string; name: string }[];
  /**
   * The domains asked about that the server's own Cloudflare account covers:
   * there its certificates are proved through Cloudflare's DNS, and renewed so.
   */
  cloudflareDomains: readonly string[];
}

export interface MovePlan {
  items: PlanItem[];
  blocked: boolean;
  /** The ids of the items that ask to be confirmed. */
  confirms: string[];
  slug: string;
  port: number | null;
  /** The port each database will publish there, by id. */
  servicePorts: Record<string, number>;
  /** How the names change server: by the panel on Cloudflare, by hand, or not at all. */
  dns: "cloudflare" | "manual" | "none";
  /** Domains to create there, by name. */
  newDomains: string[];
  /** The archive and the room it needs there: twice, the archive and what it unpacks to. */
  neededBytes: number;
  estimate: DowntimeEstimate;
}

/** The first port at or above `wanted` that is in neither list. */
function freePort(wanted: number, used: ReadonlySet<number>): number {
  for (let port = Math.max(1, wanted); port <= 65535; port++) if (!used.has(port)) return port;
  for (let port = 1024; port < wanted; port++) if (!used.has(port)) return port;
  return wanted;
}

/** The slug, or `-2`, `-3`… when it is taken there. */
export function freeSlug(slug: string, taken: ReadonlySet<string>): string {
  if (!taken.has(slug)) return slug;
  for (let n = 2; n < 100; n++) {
    const candidate = `${slug.slice(0, 60)}-${n}`;
    if (!taken.has(candidate)) return candidate;
  }
  return `${slug.slice(0, 50)}-${Date.now().toString(36)}`;
}

/** The new server's instant name: `app.203-0-113-7.sslip.io` → `app.198-51-100-9.sslip.io`. */
export function instantHostFor(hostname: string, domain: string, targetDomain: string | null): string | null {
  if (!targetDomain || !hostname.endsWith(`.${domain}`)) return null;
  return `${hostname.slice(0, -(domain.length + 1))}.${targetDomain}`;
}

/**
 * The check before anything is touched: every fact of the two servers
 * turned into a sentence that is green, asks to be confirmed, or blocks.
 */
export function planMove(input: { source: SourceFacts; target: TargetFacts; from: string; to: string; instantDomain: string | null }): MovePlan {
  const { source, target, to } = input;
  const items: PlanItem[] = [];
  const add = (id: string, level: PlanLevel, text: string) => items.push({ id, level, text });

  // Before anything else: a server that cannot take part.
  if (target.protocol < MOVE_PROTOCOL) {
    add("version", "block", `«${to}» ha una versione di RunPanel che non sa ancora ricevere un progetto: aggiornalo da Impostazioni › Aggiornamenti.`);
  }
  if (target.projectExists) add("exists", "block", `Su «${to}» c'è già un progetto con lo stesso identificativo: è già stato spostato lì?`);
  if (source.busy) add("busy-source", "block", source.busy);
  if (target.busy) add("busy-target", "block", `Su «${to}»: ${target.busy.charAt(0).toLowerCase()}${target.busy.slice(1)}`);
  if (source.environmentOf) add("environment", "block", "È un ambiente di un altro progetto: si sposta solo un progetto senza ambienti.");
  if (source.stagings > 0) add("staging", "block", "Il progetto ha uno staging: per ora si sposta solo un progetto senza ambienti.");
  else if (source.previews > 0) add("previews", "block", "Il progetto ha delle anteprime aperte: per ora si sposta solo un progetto senza ambienti.");
  if (source.app === "deploying") add("deploying", "block", "Un deploy è in corso: aspetta che finisca.");
  if (!source.localDestination) {
    add("destination", "block", "Su questo server non c'è una destinazione di backup sul disco, dove scrivere l'archivio: aggiungine una in Backup › Destinazioni.");
  }

  // Room: the archive, and what it unpacks to.
  const neededBytes = Math.ceil(source.bytes * 2);
  if (target.freeBytes !== null) {
    if (target.freeBytes < neededBytes) {
      add("space", "block", `Su «${to}» servono ${sizeLabel(neededBytes)}: liberi solo ${sizeLabel(target.freeBytes)}.`);
    } else {
      add("space", "ok", `Su «${to}» servono ${sizeLabel(neededBytes)}: liberi ${sizeLabel(target.freeBytes)}.`);
    }
  }

  // What it runs on.
  const needsDocker = source.runtime === "docker" || source.runtime === "compose" || source.services.length > 0;
  if (needsDocker && !target.docker) add("docker", "block", `Su «${to}» Docker non risponde: serve per ${source.services.length > 0 ? "i database del progetto" : "l'app"}.`);
  if (source.needsHost && !target.canHost) {
    add("host", "block", `Su «${to}» non hai il permesso «Accesso all'host», che questo progetto chiede.`);
  }

  // Port and slug there.
  const usedPorts = new Set(target.ports);
  let port: number | null = null;
  if (source.port !== null) {
    port = freePort(source.port, usedPorts);
    usedPorts.add(port);
    if (port !== source.port) add("port", "ok", `La porta ${source.port} è occupata su «${to}»: il progetto userà la ${port}.`);
  }
  const servicePorts: Record<string, number> = {};
  for (const service of source.services) {
    const chosen = freePort(service.port, usedPorts);
    usedPorts.add(chosen);
    servicePorts[service.id] = chosen;
    if (chosen !== service.port) add(`service-port:${service.id}`, "ok", `La porta ${service.port} del database «${service.name}» è occupata su «${to}»: userà la ${chosen}.`);
  }
  const slug = freeSlug(source.slug, new Set(target.slugs));
  if (slug !== source.slug) add("slug", "ok", `Il nome interno «${source.slug}» è già usato su «${to}»: il progetto userà «${slug}».`);

  // Variables.
  const targetGroups = new Set(target.groups);
  for (const group of source.groups) {
    if (!targetGroups.has(group)) add(`group:${group}`, "block", `Il gruppo di variabili «${group}» non c'è su «${to}»: crealo prima.`);
  }

  // What stays here.
  for (const reader of source.readers) {
    add(
      `reader:${reader.service}:${reader.project}`,
      "confirm",
      reader.service
        ? `Il database «${reader.service}» è letto da «${reader.project}», che resta qui: quel riferimento smetterà di funzionare.`
        : `«${reader.project}», che resta qui, legge l'indirizzo di «${source.name}»: quel riferimento smetterà di funzionare.`
    );
  }
  if (source.volumes.length > 0 && slug !== source.slug) {
    add("slug-volumes", "block", `I volumi del progetto portano nel nome «${source.slug}», che su «${to}» è già usato: liberalo prima.`);
  }
  for (const mount of source.mounts) add(`mount:${mount}`, "confirm", `Il progetto monta ${mount} dall'host: la cartella non viene copiata.`);
  for (const check of source.heartbeats) {
    add(`heartbeat:${check}`, "confirm", `Il controllo dei cron «${check}» resta su questo server, senza progetto: potrai ricollegarlo.`);
  }

  // Names.
  const takenNames = new Set(target.hostnames);
  const targetCloudflare = new Set([...target.cloudflareDomains, ...target.domains.filter((domain) => domain.cloudflare).map((domain) => domain.name)]);
  const domains = new Map(target.domains.map((domain) => [domain.name, domain]));
  const newDomains: string[] = [];
  const uncovered = new Map<string, { all: string[]; proxied: string[] }>();
  let cloudflare = 0;
  let manual = 0;
  for (const host of source.hosts) {
    if (host.instant) {
      const fresh = instantHostFor(host.hostname, host.domain, input.instantDomain);
      add(
        `instant:${host.hostname}`,
        "confirm",
        fresh ? `${host.hostname} diventa ${fresh}: un indirizzo nuovo, con l'IP di «${to}».` : `${host.hostname} non ha un equivalente su «${to}», che non ha un indirizzo pubblico: resta fuori.`
      );
      continue;
    }
    if (takenNames.has(host.hostname)) {
      add(`taken:${host.hostname}`, "block", `${host.hostname} è già di un altro progetto su «${to}».`);
      continue;
    }
    const domain = domains.get(host.domain);
    if (!domain) {
      if (target.canCreateDomains) {
        if (!newDomains.includes(host.domain)) {
          newDomains.push(host.domain);
          add(`domain:${host.domain}`, "ok", `Il dominio ${host.domain} non c'è su «${to}»: lo aggiunge il trasloco.`);
        }
      } else {
        add(`domain:${host.domain}`, "block", `Il dominio ${host.domain} non c'è su «${to}», e non hai il permesso di aggiungerlo: chiedi al proprietario.`);
      }
    }
    if (host.cloudflare && target.addresses.v4.length + target.addresses.v6.length > 0) {
      cloudflare++;
      add(`dns:${host.hostname}`, "ok", `${host.domain} è su Cloudflare: il record di ${host.hostname} lo cambia il pannello.`);
    } else {
      manual++;
    }
    // The record is this server's to change; the certificate there, the other's to get and renew.
    if (host.cloudflare && !targetCloudflare.has(host.domain)) {
      const names = uncovered.get(host.domain) ?? { all: [], proxied: [] };
      names.all.push(host.hostname);
      if (host.proxied) names.proxied.push(host.hostname);
      uncovered.set(host.domain, names);
    }
  }
  // Behind the orange cloud, without the token the other server may never prove the name is its own.
  for (const [domain, names] of uncovered) {
    if (names.proxied.length > 0) {
      const many = names.proxied.length > 1;
      add(
        `certificate:${domain}`,
        "block",
        `${andList(names.proxied)} ${many ? "passano" : "passa"} dal proxy di Cloudflare: senza il token Cloudflare di ${domain}, su «${to}» ${many ? "i certificati potrebbero" : "il certificato potrebbe"} non arrivare mai. Aggiungilo in Domini su «${to}», poi rifai il controllo.`
      );
    } else {
      const many = names.all.length > 1;
      add(
        `certificate:${domain}`,
        "confirm",
        `${domain} è su Cloudflare qui, ma su «${to}» manca il suo token: ${many ? "i certificati" : "il certificato"} di ${andList(names.all)} ${many ? "arriveranno" : "arriverà"} solo dopo il cambio del DNS e si ${many ? "rinnoveranno" : "rinnoverà"} via HTTP. Per ${many ? "averli" : "averlo"} subito, aggiungi il token in Domini su «${to}».`
      );
    }
  }
  if (manual > 0) {
    add("dns-manual", "ok", `Alla fine dovrai cambiare ${manual === 1 ? "un record DNS" : `${manual} record DNS`}: ti diciamo quale.`);
    add("ttl", "ok", "Abbassa il TTL dei record a un minuto il giorno prima: il cambio arriva prima ai visitori.");
  }
  if (source.hosts.some((host) => !host.instant) && !target.proxy) {
    add("proxy", "block", `Su «${to}» nginx non è pronto: senza, i nomi del progetto non si possono servire.`);
  }

  // The app.
  const willStart = source.app === "running" || source.app === "asleep" || source.app === "error";
  if (source.app === "asleep") add("asleep", "ok", `L'app dorme: si sposta come un'app ferma, e su «${to}» si avvia di nuovo e torna a dormire da sola.`);
  if (source.app === "stopped") add("stopped", "ok", `L'app è ferma: arriva ferma su «${to}», senza deploy.`);

  const estimate = estimateDowntime({ bytes: source.bytes, bytesPerSecond: source.bytesPerSecond, buildSeconds: source.buildSeconds, willStart });
  add("estimate", "ok", estimate.text);

  const blocked = items.some((item) => item.level === "block");
  return {
    items,
    blocked,
    confirms: items.filter((item) => item.level === "confirm").map((item) => item.id),
    slug,
    port,
    servicePorts,
    dns: cloudflare + manual === 0 ? "none" : manual === 0 ? "cloudflare" : "manual",
    newDomains,
    neededBytes,
    estimate,
  };
}

/** The confirmations a start must carry: every `confirm` of the plan, by id. */
export function missingConfirms(plan: Pick<MovePlan, "confirms">, accepted: readonly string[]): string[] {
  const given = new Set(accepted);
  return plan.confirms.filter((id) => !given.has(id));
}
