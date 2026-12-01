import crypto from "crypto";
import { getDb, nowIso } from "@/lib/db";
import type { ProjectMaintenanceTable } from "@/lib/db/schema";
import {
  NOTE_MAX,
  normalizeDesign,
  normalizeUntil,
  parseDesign,
  renderMaintenancePage,
  type MaintenanceDesign,
} from "@/lib/maintenance-page";

/**
 * A project's maintenance page, as the store keeps it and nginx serves it.
 *
 * The page itself is `lib/maintenance-page.ts`, the nginx block that serves it
 * `services/proxy/render.ts`; this is the part in between. No row is every
 * default: the page on with the generic words, no planned maintenance.
 */

export interface PlannedState {
  on: boolean;
  note: string;
  /** ISO-8601, or null when the owner did not say. */
  until: string | null;
  since: string | null;
}

export interface MaintenanceState {
  design: MaintenanceDesign;
  planned: PlannedState;
  /** The secret link's token; null while the project has no row yet. */
  bypassToken: string | null;
}

/** 24 random bytes: 32 characters nginx compares as they are. */
export function newBypassToken(): string {
  return crypto.randomBytes(24).toString("base64url");
}

/** What `services/proxy/render.ts` accepts as a link's token. */
const BYPASS_TOKEN_PATTERN = /^[A-Za-z0-9_-]{22,64}$/;

export function maintenanceState(row: ProjectMaintenanceTable | undefined | null): MaintenanceState {
  return {
    design: parseDesign(row?.design ?? null),
    planned: {
      on: row?.planned === 1,
      note: row?.planned_note ?? "",
      until: normalizeUntil(row?.planned_until ?? null),
      since: row?.planned_since ?? null,
    },
    bypassToken: row?.bypass_token ?? null,
  };
}

async function readRow(projectId: string): Promise<ProjectMaintenanceTable | undefined> {
  const db = await getDb();
  return db.selectFrom("project_maintenance").selectAll().where("project_id", "=", projectId).executeTakeFirst();
}

export async function loadMaintenance(projectId: string): Promise<MaintenanceState> {
  return maintenanceState(await readRow(projectId));
}

/** Every row, for an apply that writes every block. */
export async function loadAllMaintenance(): Promise<Map<string, ProjectMaintenanceTable>> {
  const db = await getDb();
  const rows = await db.selectFrom("project_maintenance").selectAll().execute();
  return new Map(rows.map((row) => [row.project_id, row]));
}

/** What the project page's header needs: whether a planned maintenance is on, and until when. */
export async function plannedSummary(projectId: string): Promise<{ until: string | null; since: string | null } | null> {
  const row = await readRow(projectId);
  return row?.planned === 1 ? { until: normalizeUntil(row.planned_until), since: row.planned_since } : null;
}

/** What nginx needs for one project: the page to write beside its blocks, and how they treat it. */
export interface SitePage {
  html: string;
  planned: boolean;
  bypassToken: string | null;
}

/**
 * The page for one project, or null when it has none: switched off and no
 * planned maintenance. A planned maintenance always has one — showing the
 * page is the whole point of it.
 *
 * Never throws: a design this version cannot render falls back to the
 * default page rather than costing the project its block.
 */
export function sitePageFor(row: ProjectMaintenanceTable | undefined): SitePage | null {
  const state = maintenanceState(row);
  const planned = state.planned.on;
  if (!state.design.enabled && !planned) return null;
  const context = { planned: planned ? { note: state.planned.note, until: state.planned.until } : null };
  let html: string;
  try {
    html = renderMaintenancePage(state.design, context);
  } catch {
    html = renderMaintenancePage(normalizeDesign({}), context);
  }
  // nginx refuses a token it could read as syntax, and that refusal would hold
  // back every name of the server. One that is not ours — a store edited by
  // hand — keeps the site closed with a link nobody has, until a new one is made.
  const token = state.bypassToken && BYPASS_TOKEN_PATTERN.test(state.bypassToken) ? state.bypassToken : newBypassToken();
  return { html, planned, bypassToken: planned ? token : null };
}

/**
 * The look and the words, from the settings' save bar. Only the design: a
 * planned maintenance started meanwhile, from the other button, stays as it is.
 */
export async function saveDesign(projectId: string, design: MaintenanceDesign): Promise<MaintenanceState> {
  const db = await getDb();
  const now = nowIso();
  const json = JSON.stringify(normalizeDesign(design));
  await db
    .insertInto("project_maintenance")
    .values({
      project_id: projectId,
      design: json,
      planned: 0,
      planned_note: null,
      planned_until: null,
      planned_since: null,
      bypass_token: newBypassToken(),
      updated_at: now,
    })
    .onConflict((oc) => oc.column("project_id").doUpdateSet({ design: json, updated_at: now }))
    .execute();
  return loadMaintenance(projectId);
}

export interface PlannedInput {
  on: boolean;
  note?: string;
  until?: string | null;
}

/**
 * Start, change or end a planned maintenance. Changing the note or the
 * expected end of one already on keeps when it began; ending one clears both,
 * so the next starts blank. The design is left as it is.
 */
export async function setPlanned(projectId: string, input: PlannedInput): Promise<MaintenanceState> {
  const db = await getDb();
  const now = nowIso();
  const existing = await readRow(projectId);
  const note = input.on ? (input.note ?? "").replace(/\r\n?/g, "\n").trim().slice(0, NOTE_MAX) : "";
  const values = {
    planned: input.on ? 1 : 0,
    planned_note: input.on && note ? note : null,
    planned_until: input.on ? normalizeUntil(input.until ?? null) : null,
    planned_since: input.on ? (existing?.planned === 1 && existing.planned_since ? existing.planned_since : now) : null,
    updated_at: now,
  };
  await db
    .insertInto("project_maintenance")
    .values({ project_id: projectId, design: null, bypass_token: newBypassToken(), ...values })
    .onConflict((oc) => oc.column("project_id").doUpdateSet(values))
    .execute();
  return loadMaintenance(projectId);
}

/** A new secret link: whoever had the old one sees the maintenance again, from their next page. */
export async function rotateBypass(projectId: string): Promise<MaintenanceState> {
  const db = await getDb();
  const now = nowIso();
  const token = newBypassToken();
  await db
    .insertInto("project_maintenance")
    .values({
      project_id: projectId,
      design: null,
      planned: 0,
      planned_note: null,
      planned_until: null,
      planned_since: null,
      bypass_token: token,
      updated_at: now,
    })
    .onConflict((oc) => oc.column("project_id").doUpdateSet({ bypass_token: token, updated_at: now }))
    .execute();
  return loadMaintenance(projectId);
}

/**
 * A copy of a project — a duplicate, a staging, a preview — takes its page's
 * look and words, never its planned maintenance or its secret link: a
 * staging must not start out closed because production was being worked on.
 */
export async function copyMaintenance(fromProjectId: string, toProjectId: string): Promise<void> {
  const source = await readRow(fromProjectId);
  if (!source?.design) return;
  const db = await getDb();
  await db
    .insertInto("project_maintenance")
    .values({
      project_id: toProjectId,
      design: source.design,
      planned: 0,
      planned_note: null,
      planned_until: null,
      planned_since: null,
      bypass_token: newBypassToken(),
      updated_at: nowIso(),
    })
    .onConflict((oc) => oc.column("project_id").doUpdateSet({ design: source.design, updated_at: nowIso() }))
    .execute();
}

/** The stored design, as a project archive carries it: null when it is every default. */
export async function exportedDesign(projectId: string): Promise<string | null> {
  return (await readRow(projectId))?.design ?? null;
}

/** A restored archive's design, read the way this version reads any. */
export async function restoreDesign(projectId: string, design: string | null): Promise<void> {
  if (design === null) {
    const db = await getDb();
    await db.updateTable("project_maintenance").set({ design: null, updated_at: nowIso() }).where("project_id", "=", projectId).execute();
    return;
  }
  await saveDesign(projectId, parseDesign(design));
}
