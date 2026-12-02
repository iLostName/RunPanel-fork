import crypto from "crypto";
import { getDb, nowIso } from "@/lib/db";
import type { ProjectSleepTable } from "@/lib/db/schema";
import { parsePreviewSettings } from "@/lib/previews";
import { effectiveSleepSettings, isAsleep, isWakeToken, parseSleepSettings, type SleepSettings } from "@/lib/sleep";

/**
 * A project's sleep as the store keeps it: the switch, the wake token, the
 * counters. No row is off.
 *
 * Apart from the rest of `services/sleep` because the proxy reads it on every
 * apply, and the rest of the sleep code reads the proxy: here there is
 * nothing of either to import.
 */

/** 24 random bytes: 32 characters nginx sends as they are. */
export function newWakeToken(): string {
  return crypto.randomBytes(24).toString("base64url");
}

export async function loadSleepRow(projectId: string): Promise<ProjectSleepTable | undefined> {
  const db = await getDb();
  return db.selectFrom("project_sleep").selectAll().where("project_id", "=", projectId).executeTakeFirst();
}

/**
 * The project's row, made the first time it is needed — with a fresh token
 * and the switch off. A token this version would not hand nginx (a store
 * edited by hand) is replaced.
 */
export async function ensureSleepRow(projectId: string): Promise<ProjectSleepTable> {
  const db = await getDb();
  const existing = await loadSleepRow(projectId);
  if (existing && isWakeToken(existing.wake_token)) return existing;
  const token = newWakeToken();
  await db
    .insertInto("project_sleep")
    .values({ project_id: projectId, enabled: 0, idle_minutes: 30, wake_token: token, wakes_count: 0, wake_failures: 0, updated_at: nowIso() })
    .onConflict((oc) => oc.column("project_id").doUpdateSet({ wake_token: token, updated_at: nowIso() }))
    .execute();
  forgetWakeTokens();
  return (await loadSleepRow(projectId))!;
}

/** The switch and the minutes. The token and the counters stay. */
export async function saveSleepSettings(projectId: string, settings: SleepSettings): Promise<ProjectSleepTable> {
  await ensureSleepRow(projectId);
  const db = await getDb();
  await db
    .updateTable("project_sleep")
    .set({ enabled: settings.enabled ? 1 : 0, idle_minutes: settings.idleMinutes, updated_at: nowIso() })
    .where("project_id", "=", projectId)
    .execute();
  return (await loadSleepRow(projectId))!;
}

export async function updateSleepRow(projectId: string, values: Partial<Omit<ProjectSleepTable, "project_id">>): Promise<void> {
  const db = await getDb();
  await db
    .updateTable("project_sleep")
    .set({ ...values, updated_at: nowIso() })
    .where("project_id", "=", projectId)
    .execute();
}

/** What a project sleeps by: its own row, or its production's previews for a preview. */
export async function sleepSettingsOf(project: { id: string; environment: string | null; environment_of: string | null }): Promise<{
  settings: SleepSettings;
  row: ProjectSleepTable | undefined;
  /** For a preview: the production whose previews decide. */
  previewOf: string | null;
}> {
  const db = await getDb();
  const row = await loadSleepRow(project.id);
  const own = parseSleepSettings(row);
  if (project.environment !== "preview" || !project.environment_of) return { settings: own, row, previewOf: null };
  const production = await db.selectFrom("projects").select("preview_settings").where("id", "=", project.environment_of).executeTakeFirst();
  const preview = parsePreviewSettings(production?.preview_settings ?? null);
  return { settings: effectiveSleepSettings(own, { sleepMinutes: preview.sleepMinutes }), row, previewOf: project.environment_of };
}

export interface SleepCandidate {
  projectId: string;
  settings: SleepSettings;
  token: string;
  asleep: boolean;
}

/**
 * Every project whose names carry the wake: the sleep on — its own, or its
 * production's previews' — or asleep right now, whatever the switch says
 * since: an app left asleep must stay reachable. Only with a token nginx can
 * take; one without is never put to sleep either (`sleepDecision`).
 */
export async function loadWakeTargets(): Promise<Map<string, SleepCandidate>> {
  const db = await getDb();
  // Not the trash: it has no names in nginx, and never wakes.
  const [rows, projects] = await Promise.all([
    db.selectFrom("project_sleep").selectAll().execute(),
    db
      .selectFrom("projects")
      .select(["id", "status", "asleep_since", "environment", "environment_of", "preview_settings"])
      .where("trashed_at", "is", null)
      .execute(),
  ]);
  const byId = new Map(projects.map((project) => [project.id, project]));
  const out = new Map<string, SleepCandidate>();
  for (const row of rows) {
    const project = byId.get(row.project_id);
    if (!project || !isWakeToken(row.wake_token)) continue;
    const production = project.environment === "preview" && project.environment_of ? byId.get(project.environment_of) : undefined;
    const settings = effectiveSleepSettings(
      parseSleepSettings(row),
      project.environment === "preview" ? { sleepMinutes: parsePreviewSettings(production?.preview_settings ?? null).sleepMinutes } : null
    );
    const asleep = isAsleep(project);
    if (settings.enabled || asleep) out.set(row.project_id, { projectId: row.project_id, settings, token: row.wake_token, asleep });
  }
  return out;
}

// --- The wake route's lookup ----------------------------------------------------------------

/** A token's project is remembered this long: the route reads the store at most once a minute, whatever comes knocking. */
const TOKENS_FRESH_MS = 60_000;

interface TokenCache {
  at: number;
  /** By the token's SHA-256, so the lookup is no clue to the token itself. */
  byHash: Map<string, { projectId: string; token: string }>;
}

const globalRef = globalThis as typeof globalThis & {
  __runpanelWakeTokens?: TokenCache | null;
  __runpanelWakeTokensLoading?: Promise<TokenCache> | null;
};

function tokenHash(token: string): string {
  return crypto.createHash("sha256").update(token).digest("hex");
}

async function loadTokens(): Promise<TokenCache> {
  const db = await getDb();
  const rows = await db.selectFrom("project_sleep").select(["project_id", "wake_token"]).execute();
  const byHash = new Map<string, { projectId: string; token: string }>();
  for (const row of rows) {
    if (isWakeToken(row.wake_token)) byHash.set(tokenHash(row.wake_token), { projectId: row.project_id, token: row.wake_token });
  }
  return { at: Date.now(), byHash };
}

/**
 * The project a wake token belongs to, or null. From memory, refreshed once
 * a minute by one read whoever asks meanwhile; the token is compared in
 * constant time once found. A token that is not one never reaches the store.
 */
export async function projectForWakeToken(token: string, now = Date.now()): Promise<string | null> {
  if (!isWakeToken(token)) return null;
  let cache = globalRef.__runpanelWakeTokens ?? null;
  if (!cache || now - cache.at > TOKENS_FRESH_MS) {
    globalRef.__runpanelWakeTokensLoading ??= loadTokens().finally(() => {
      globalRef.__runpanelWakeTokensLoading = null;
    });
    cache = await globalRef.__runpanelWakeTokensLoading;
    globalRef.__runpanelWakeTokens = cache;
  }
  const entry = cache.byHash.get(tokenHash(token));
  if (!entry) return null;
  const known = Buffer.from(entry.token);
  const given = Buffer.from(token);
  return known.length === given.length && crypto.timingSafeEqual(known, given) ? entry.projectId : null;
}

/** After a token is made or a row goes: the next lookup reads the store. */
export function forgetWakeTokens(): void {
  globalRef.__runpanelWakeTokens = null;
}
