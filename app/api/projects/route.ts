import { NextRequest, NextResponse } from "next/server";
import { isDenied, requirePermission, requireUser } from "@/lib/auth-guard";
import { withAudit } from "@/lib/audit";
import { getDb, nowIso } from "@/lib/db";
import { isVisible, projectRefs, visibleServiceIds } from "@/lib/principal";
import { projectAccess } from "@/lib/authz";
import { redactProject } from "@/lib/project-redact";
import { grantCreator } from "@/lib/users";
import { generateId, slugify } from "@/lib/utils";
import { isReservedSlug } from "@/lib/project-slug";
import { nameInTrashMessage } from "@/lib/trash";
import { createProjectSchema } from "@/lib/validation";
import { activeSummaries } from "@/services/project-move/store";
import crypto from "crypto";

export async function GET() {
  const denied = await requireUser();
  if (isDenied(denied)) return denied;

  try {
    const db = await getDb();

    // Only what this account can at least read; the services nested under a
    // project are filtered too, since a service grant can be narrower.
    const [refs, canSeeService] = await Promise.all([projectRefs(), visibleServiceIds(denied.principal)]);
    const accessOf = (id: string) => {
      const ref = refs.get(id);
      return ref ? projectAccess(denied.principal, ref) : { level: null, terminal: false };
    };
    // Not the trash: it has its own page (GET /api/trash).
    const projects = (await db.selectFrom("projects").selectAll().where("trashed_at", "is", null).orderBy("created_at", "desc").execute())
      .filter((p) => accessOf(p.id).level !== null)
      .map((p) => redactProject(p, accessOf(p.id).level === "manage"));

    // Deployment stats in one grouped pass rather than two correlated
    // subqueries per project. `count` comes back as a string on Postgres and a
    // number on SQLite, so normalise it.
    const stats = await db
      .selectFrom("deployments")
      .select(["project_id"])
      .select((eb) => [
        eb.fn.count("id").as("deploy_count"),
        eb.fn.max("started_at").as("last_deploy_at"),
      ])
      // A push waiting for its CI or skipped is not a deploy (lib/ci-gate.ts).
      .where("status", "not in", ["waiting", "skipped"])
      .groupBy("project_id")
      .execute();

    const statsByProject = new Map(
      stats.map((s) => [
        s.project_id,
        { deploy_count: Number(s.deploy_count), last_deploy_at: s.last_deploy_at },
      ])
    );

    // Batch load all services (avoids N+1)
    const allServices = await db
      .selectFrom("services")
      .selectAll()
      .where("project_id", "is not", null)
      .where("trashed_at", "is", null)
      .execute();

    const servicesByProject = new Map<string, typeof allServices>();
    for (const svc of allServices) {
      const pid = svc.project_id;
      if (!pid || !isVisible(canSeeService, svc.id)) continue;
      const list = servicesByProject.get(pid);
      if (list) list.push(svc);
      else servicesByProject.set(pid, [svc]);
    }

    // `permission` as on the single project, so a list can hide what its rows
    // cannot do; each server answers for its own rows.
    // Where each app answers, for the cards: an address says more than
    // "Node.js · :3000" to whoever just wants to open it. Applied names only,
    // and no www twins, which only redirect.
    const hostRows = await db
      .selectFrom("project_hosts")
      .select(["project_id", "hostname", "status"])
      .where("apply_error", "is", null)
      .where("redirect_to", "is", null)
      .orderBy("hostname", "asc")
      .execute();
    const hostsByProject = new Map<string, { hostname: string; url: string }[]>();
    for (const host of hostRows) {
      const entry = { hostname: host.hostname, url: `${host.status === "active" ? "https" : "http"}://${host.hostname}` };
      const list = hostsByProject.get(host.project_id);
      if (list) list.push(entry);
      else hostsByProject.set(host.project_id, [entry]);
    }

    // A move to another server under way: the row says so, arriving or leaving (lib/project-move.ts).
    const moves = projects.some((p) => p.move_id) ? await activeSummaries() : new Map();
    const result = projects.map((p) => ({
      ...p,
      move: moves.get(p.id) ?? null,
      permission: accessOf(p.id),
      deploy_count: statsByProject.get(p.id)?.deploy_count ?? 0,
      last_deploy_at: statsByProject.get(p.id)?.last_deploy_at ?? null,
      services: servicesByProject.get(p.id) ?? [],
      hosts: hostsByProject.get(p.id) ?? [],
      // Asleep: `status` stays `stopped`, this says since when (lib/sleep.ts).
      asleepSince: p.status === "stopped" ? p.asleep_since : null,
    }));

    return NextResponse.json(result);
  } catch (err: unknown) {
    console.error("[api/projects] Error:", err instanceof Error ? err.message : err);
    return NextResponse.json({ error: "Impossibile leggere i progetti" }, { status: 500 });
  }
}

export async function POST(request: NextRequest) {
  return withAudit(request, { category: "config", action: "project.create", scope: "permission", scopeId: "projects.create" }, async () => {
    const denied = await requirePermission("projects.create");
    if (isDenied(denied)) return denied;

    // A malformed body is a bad request, not a 500.
    let body: unknown;
    try {
      body = await request.json();
    } catch {
      return NextResponse.json({ error: "Richiesta non valida" }, { status: 400 });
    }
    const parsed = createProjectSchema.safeParse(body);
    if (!parsed.success) {
      return NextResponse.json(
        { error: "Dati non validi", details: parsed.error.issues },
        { status: 400 }
      );
    }

    const { name } = parsed.data;
    const id = generateId();
    const slug = slugify(name);

    if (isReservedSlug(slug)) {
      return NextResponse.json(
        { error: `Il nome diventa "${slug}", che il pannello riserva ai propri container: scegline un altro` },
        { status: 400 }
      );
    }

    const db = await getDb();

    const existing = await db
      .selectFrom("projects")
      // The trash too: a slug waiting there stays taken, and the answer says where it is.
      .select(["id", "trashed_at"])
      .where("slug", "=", slug)
      .executeTakeFirst();

    if (existing) {
      return NextResponse.json(
        {
          error: existing.trashed_at
            ? nameInTrashMessage("project")
            : `Esiste già un progetto con il nome interno "${slug}": scegline un altro`,
          ...(existing.trashed_at ? { code: "name_in_trash" } : {}),
        },
        { status: 409 }
      );
    }

    const now = nowIso();

    // A project starts as an empty container — the app and its services are
    // added afterwards.
    await db
      .insertInto("projects")
      .values({
        id,
        name,
        slug,
        app_name: null,
        source_type: "upload",
        source_url: null,
        source_branch: "main",
        runtime_type: "node",
        builder_config: "{}",
        port: null,
        status: "stopped",
        auto_deploy: 0,
        webhook_secret: crypto.randomBytes(20).toString("hex"),
        created_at: now,
        updated_at: now,
      })
      .execute();

    const project = await db
      .selectFrom("projects")
      .selectAll()
      .where("id", "=", id)
      .executeTakeFirst();

    // Allowed to create, so allowed to open what was created.
    await grantCreator(denied.session.user.id, "project", id);

    return NextResponse.json(project, { status: 201 });
  });
}
