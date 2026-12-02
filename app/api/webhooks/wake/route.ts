/**
 * What nginx calls when an app that sleeps does not answer (lib/sleep.ts).
 *
 * Only nginx, on this machine, from the wake location of the app's names
 * (`services/proxy/render.ts`): the project is the one whose wake token came
 * with the request, compared in constant time. No session and no cookie — the
 * location strips the app's cookies and password before they get here — and
 * the same 404, with no name or id in it, for a token nobody has and for an
 * app whose sleep is off.
 *
 * What it answers, the app asleep:
 *   - a page (a browser, or the waking page's own check, HEAD): at once, 503
 *     with the waking page, `Retry-After` and the maintenance header the page
 *     looks for, while the app starts;
 *   - anything else — an API, a webhook: it waits for the app up to 25 s and
 *     sends the request back to the same address (307: the method and the
 *     body go again), or 503 with `Retry-After` when it is not up yet.
 * Not asleep (stopped by hand, crashed, deploying) or waiting after a wake that
 * failed: 502, which nginx turns into the maintenance page, as without sleep.
 *
 * Its answers carry the maintenance header so the traffic statistics never
 * count them as visits (lib/traffic.ts). Nothing here writes to the store per
 * request: a wake writes once, the rate limit once per wake.
 *
 * Machine-facing words in English, like the GitHub webhook's: the waking page
 * itself speaks the visitor's language.
 */
import { NextRequest } from "next/server";
import { getDb } from "@/lib/db";
import { MAINTENANCE_HEADER } from "@/lib/maintenance-page";
import { WAKE_WAIT_MS, isAsleep, wakeDecision, wakeRedirectTarget, wantsPage } from "@/lib/sleep";
import { WAKE_HEADER, WAKE_URI_HEADER } from "@/services/proxy/render";
import { isWaking, wakeInFlight, wakePage, wakeProject, type WakeOutcome } from "@/services/sleep";
import { projectForWakeToken, sleepSettingsOf } from "@/services/sleep/store";

/** How many requests may wait for one app, and for all of them: past it, "try again" at once. */
const WAITERS_PER_PROJECT = 32;
const WAITERS_TOTAL = 256;

const globalRef = globalThis as typeof globalThis & { __runpanelWakeWaiters?: { total: number; byProject: Map<string, number> } };

function waiters() {
  return (globalRef.__runpanelWakeWaiters ??= { total: 0, byProject: new Map() });
}

function admit(projectId: string): boolean {
  const state = waiters();
  const mine = state.byProject.get(projectId) ?? 0;
  if (state.total >= WAITERS_TOTAL || mine >= WAITERS_PER_PROJECT) return false;
  state.total++;
  state.byProject.set(projectId, mine + 1);
  return true;
}

function leave(projectId: string): void {
  const state = waiters();
  state.total = Math.max(0, state.total - 1);
  const mine = (state.byProject.get(projectId) ?? 1) - 1;
  if (mine > 0) state.byProject.set(projectId, mine);
  else state.byProject.delete(projectId);
}

const NO_STORE = "no-store";

function notFound(): Response {
  return new Response("Not found\n", { status: 404, headers: { "Content-Type": "text/plain; charset=utf-8", "Cache-Control": NO_STORE } });
}

/** nginx's own answer when nobody is there, which it turns into the maintenance page when the project has one. */
function notAnswering(): Response {
  return new Response("<html><head><title>502 Bad Gateway</title></head><body><center><h1>502 Bad Gateway</h1></center></body></html>\n", {
    status: 502,
    headers: { "Content-Type": "text/html; charset=utf-8", "Cache-Control": NO_STORE },
  });
}

function tryLater(seconds = 10): Response {
  return new Response("The app is waking up: try again in a few seconds.\n", {
    status: 503,
    headers: {
      "Content-Type": "text/plain; charset=utf-8",
      "Retry-After": String(seconds),
      "Cache-Control": NO_STORE,
      [MAINTENANCE_HEADER]: "1",
    },
  });
}

async function wakingPage(projectId: string): Promise<Response> {
  return new Response(await wakePage(projectId), {
    status: 503,
    headers: {
      "Content-Type": "text/html; charset=utf-8",
      "Retry-After": "5",
      "Cache-Control": NO_STORE,
      // The page's own check waits for an answer without it: the app's.
      [MAINTENANCE_HEADER]: "1",
      "X-Robots-Tag": "noindex",
    },
  });
}

/** Null when the time is up or the client went away. */
function within<T>(promise: Promise<T>, ms: number, signal: AbortSignal): Promise<T | null> {
  return new Promise((resolve) => {
    const done = (value: T | null) => {
      clearTimeout(timer);
      signal.removeEventListener("abort", gone);
      resolve(value);
    };
    const gone = () => done(null);
    const timer = setTimeout(gone, ms);
    signal.addEventListener("abort", gone, { once: true });
    promise.then(done, gone);
  });
}

/** The wake to wait for: the one under way, or what the store says now that it is over. */
async function pending(projectId: string): Promise<WakeOutcome> {
  const running = wakeInFlight(projectId);
  if (running) return running;
  const db = await getDb();
  const project = await db.selectFrom("projects").select("status").where("id", "=", projectId).executeTakeFirst();
  return { ok: project?.status === "running" };
}

export async function GET(request: NextRequest) {
  try {
    return await answer(request);
  } catch (err) {
    // The store not answering, say: what nginx would have said, so the
    // visitor gets the maintenance page rather than the panel's error.
    console.error("[sleep] Wake request failed:", err instanceof Error ? err.message : err);
    return notAnswering();
  }
}

async function answer(request: NextRequest): Promise<Response> {
  const projectId = await projectForWakeToken(request.headers.get(WAKE_HEADER) ?? "");
  if (!projectId) return notFound();
  const db = await getDb();
  const project = await db
    .selectFrom("projects")
    .select(["id", "status", "asleep_since", "environment", "environment_of", "trashed_at"])
    .where("id", "=", projectId)
    .executeTakeFirst();
  // In the trash: never woken — the same 404 as a token that names nothing.
  if (!project || project.trashed_at) return notFound();

  const asleep = isAsleep(project);
  const waking = isWaking(projectId);
  const { settings, row } = await sleepSettingsOf(project);
  if (!settings.enabled && !asleep && !waking) return notFound();

  const nextWakeAt = row?.next_wake_at ? Date.parse(row.next_wake_at) : Number.NaN;
  const verdict = wakeDecision({ asleep, waking, nextWakeAt: Number.isFinite(nextWakeAt) ? nextWakeAt : null, now: Date.now() });
  if (verdict === "not-asleep" || verdict === "backoff") return notAnswering();

  // Started whoever asks first, a page or not; `wakeProject` never throws.
  const started = verdict === "start" ? wakeProject(projectId, "request") : null;
  if (wantsPage(request.method, request.headers.get("accept"))) return wakingPage(projectId);

  if (!admit(projectId)) return tryLater();
  try {
    const wake = started ?? pending(projectId).catch((): WakeOutcome => ({ ok: false }));
    const outcome = await within(wake, WAKE_WAIT_MS, request.signal);
    if (!outcome?.ok) return tryLater();
    const target = wakeRedirectTarget(request.headers.get(WAKE_URI_HEADER));
    // Up, but the address cannot be said back: asking again reaches the app.
    if (!target) return tryLater(1);
    return new Response(null, {
      status: 307,
      headers: { Location: target, "Cache-Control": NO_STORE, [MAINTENANCE_HEADER]: "1" },
    });
  } finally {
    leave(projectId);
  }
}
