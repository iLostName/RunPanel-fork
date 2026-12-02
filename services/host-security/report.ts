import { getDb } from "@/lib/db";
import { getSetting, setSetting } from "@/lib/settings";
import {
  CHECK_INTERVAL_MS,
  FIRST_CHECK_DELAY_MS,
  MANUAL_CHECK_GAP_MS,
  diagnosticSummary,
  evaluateSecurity,
  forViewer,
  isApplicable,
  parseStoredFacts,
  securityNotices,
  type RequestContext,
  type SecurityAck,
  type SecurityCounts,
  type SecurityFacts,
  type SecurityItem,
} from "@/lib/host-security";
import { notify } from "@/services/notify";
import { detectContainer } from "../autostart/probe";
import { collectSecurityFacts } from "./probe";

/**
 * The security check over time: one look at the machine every six hours —
 * the first five minutes after the panel starts, behind
 * `RUNPANEL_DISABLE_SCHEDULERS` — and one more when somebody presses
 * «Ricontrolla», at most once a minute.
 *
 * The last look is kept in `settings` (`security_report`) as the facts it
 * found, never the verdicts: those are worked out again at every read
 * (`lib/host-security.ts`), so a risk accepted a second ago, or the request
 * being answered, is taken into account without looking again. The facts hold
 * no secret: settings of SSH, ports, counts, names of projects.
 *
 * A check that turns red — a database open to everyone, Docker on TCP — is
 * announced (`security.issue`, off by default on the channels), at most once
 * a day per check.
 */

export const REPORT_SETTING = "security_report";
const NOTIFIED_SETTING = "security_notified";

const globalRef = globalThis as typeof globalThis & {
  __runpanelSecurityRun?: Promise<SecurityFacts | null> | null;
  __runpanelSecurityStartedAt?: number;
  __runpanelSecurityAttemptAt?: string | null;
  __runpanelSecurityError?: string | null;
  __runpanelSecurityTimer?: NodeJS.Timeout;
  __runpanelSecurityFirst?: NodeJS.Timeout;
};

export async function loadFacts(): Promise<SecurityFacts | null> {
  return parseStoredFacts(await getSetting(REPORT_SETTING));
}

/** The accepted risks, with who accepted them by email. */
export async function loadAcks(): Promise<SecurityAck[]> {
  const db = await getDb();
  const rows = await db
    .selectFrom("security_acks")
    .leftJoin("users", "users.id", "security_acks.user_id")
    .select(["security_acks.id", "security_acks.check_id", "security_acks.subject", "security_acks.note", "security_acks.created_at", "users.email"])
    .orderBy("security_acks.created_at", "asc")
    .execute();
  return rows.map((row) => ({ id: row.id, check: row.check_id, subject: row.subject, note: row.note, by: row.email ?? null, at: row.created_at }));
}

async function timeZone(): Promise<string> {
  return (await getSetting("timezone").catch(() => null)) ?? "UTC";
}

export function securityRunning(): boolean {
  return Boolean(globalRef.__runpanelSecurityRun);
}

/** Announce the checks that turned red since the last look, once a day per check at most. */
async function announce(previous: SecurityFacts | null, current: SecurityFacts): Promise<void> {
  if (!isApplicable(current)) return;
  const acks = await loadAcks();
  const before = previous && isApplicable(previous) ? evaluateSecurity(previous, { acks }).items : null;
  const now = evaluateSecurity(current, { acks }).items;
  let lastNotified: Record<string, string> = {};
  try {
    lastNotified = JSON.parse((await getSetting(NOTIFIED_SETTING)) ?? "{}") as Record<string, string>;
  } catch {
    lastNotified = {};
  }
  const { notices, notified } = securityNotices(before, now, lastNotified, Date.now());
  if (notices.length === 0) return;
  await setSetting(NOTIFIED_SETTING, JSON.stringify(notified));
  for (const notice of notices) void notify({ key: "security.issue", check: notice.check, title: notice.title, items: notice.items });
}

async function runOnce(): Promise<SecurityFacts | null> {
  try {
    const previous = await loadFacts();
    const facts = await collectSecurityFacts();
    await setSetting(REPORT_SETTING, JSON.stringify(facts));
    globalRef.__runpanelSecurityError = null;
    await announce(previous, facts).catch((err) => {
      console.error("[security] Avviso non inviato:", err instanceof Error ? err.message : err);
    });
    return facts;
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    globalRef.__runpanelSecurityError = message.slice(0, 300);
    console.error("[security] Controllo non riuscito:", message);
    return null;
  } finally {
    globalRef.__runpanelSecurityAttemptAt = new Date().toISOString();
  }
}

/** One look at the machine; a second caller while one runs gets the same one. */
export function runSecurityCheck(): Promise<SecurityFacts | null> {
  if (globalRef.__runpanelSecurityRun) return globalRef.__runpanelSecurityRun;
  globalRef.__runpanelSecurityStartedAt = Date.now();
  const started = runOnce().finally(() => {
    globalRef.__runpanelSecurityRun = null;
  });
  globalRef.__runpanelSecurityRun = started;
  return started;
}

/** «Ricontrolla»: started, already running, or too soon after the last one. */
export function requestSecurityCheck(now = Date.now()): { status: "started" | "running" } | { status: "too-soon"; retryAfterSec: number } {
  if (globalRef.__runpanelSecurityRun) return { status: "running" };
  const last = globalRef.__runpanelSecurityStartedAt ?? 0;
  if (now - last < MANUAL_CHECK_GAP_MS) return { status: "too-soon", retryAfterSec: Math.max(1, Math.ceil((MANUAL_CHECK_GAP_MS - (now - last)) / 1000)) };
  void runSecurityCheck();
  return { status: "started" };
}

export function startSecurityChecks(): void {
  if (globalRef.__runpanelSecurityTimer) return;
  const tick = () => {
    // A look that throws must not stop the timer: the next one tries again.
    void runSecurityCheck().catch((err) => {
      console.error("[security] Giro fallito:", err instanceof Error ? err.message : err);
    });
  };
  globalRef.__runpanelSecurityTimer = setInterval(tick, CHECK_INTERVAL_MS);
  globalRef.__runpanelSecurityTimer.unref?.();
  globalRef.__runpanelSecurityFirst = setTimeout(tick, FIRST_CHECK_DELAY_MS);
  globalRef.__runpanelSecurityFirst.unref?.();
}

export interface SecurityView {
  checks: SecurityItem[];
  /** When the facts shown were read; null before the first check. */
  checkedAt: string | null;
  running: boolean;
  /** When the last attempt ended, failed or not: what the page waits on after «Ricontrolla». */
  lastAttemptAt: string | null;
  lastError: string | null;
  root: boolean | null;
  containerised: boolean | null;
  /** False off Linux or in a container, where every verdict is neutral; null before the first check on a server. */
  applicable: boolean | null;
  distro: string | null;
  counts: SecurityCounts | null;
  /** Whether this account sees the commands and the buttons. */
  owner: boolean;
  /** Whether this server looks by itself every six hours. */
  scheduled: boolean;
}

/** The page's answer: the verdicts, and for the owner the commands and the fixes. */
export async function securityView(options: { owner: boolean; request: RequestContext | null }): Promise<SecurityView> {
  const [facts, acks, zone] = await Promise.all([loadFacts(), loadAcks(), timeZone()]);
  const common = {
    running: securityRunning(),
    lastAttemptAt: globalRef.__runpanelSecurityAttemptAt ?? null,
    lastError: options.owner ? (globalRef.__runpanelSecurityError ?? null) : null,
    owner: options.owner,
    scheduled: Boolean(globalRef.__runpanelSecurityTimer),
  };
  if (!facts) {
    // Whether there will be anything to check is known without looking: two
    // files and the platform, so the page says so before the first check.
    const containerised = process.platform === "linux" && detectContainer().containerised;
    const applicable = process.platform === "linux" && !containerised ? null : false;
    return { ...common, checks: [], checkedAt: null, root: null, containerised, applicable, distro: null, counts: null };
  }
  const report = evaluateSecurity(facts, { acks, request: options.request, timeZone: zone });
  return {
    ...common,
    checks: forViewer(report.items, options.owner),
    checkedAt: report.checkedAt,
    root: report.root,
    containerised: report.containerised,
    applicable: report.applicable,
    distro: report.distro,
    counts: report.counts,
  };
}

export interface SecuritySummary {
  checkedAt: string;
  applicable: boolean;
  toFix: number;
  accepted: number;
  unverifiable: number;
}

/**
 * The counts of the last report and when it was taken, for whoever sums up
 * the week (M4). Null before the first check. Reads the store only.
 */
export async function securitySummary(): Promise<SecuritySummary | null> {
  const facts = await loadFacts();
  if (!facts) return null;
  const report = evaluateSecurity(facts, { acks: await loadAcks() });
  return {
    checkedAt: report.checkedAt,
    applicable: report.applicable,
    toFix: report.counts.toFix,
    accepted: report.counts.accepted,
    unverifiable: report.counts.unverifiable,
  };
}

/**
 * The Diagnostica's row, «Sicurezza: 2 punti da sistemare», with a link to the
 * page. None before the first check, nor where the check does not apply.
 */
export async function securityDiagnosticCheck(): Promise<{ id: string; title: string; tone: "ok" | "warn" | "danger" | "neutral"; detail: string; href: string } | null> {
  const facts = await loadFacts();
  if (!facts || !isApplicable(facts)) return null;
  const summary = diagnosticSummary(evaluateSecurity(facts, { acks: await loadAcks() }));
  return { id: "security", title: "Sicurezza", tone: summary.tone, detail: summary.detail, href: "/security" };
}
