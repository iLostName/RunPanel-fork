import { NextRequest, NextResponse } from "next/server";
import { isDenied, requireProject } from "@/lib/auth-guard";
import { audit } from "@/lib/audit";
import { getDb } from "@/lib/db";
import { serviceFamily } from "@/lib/service-versions";
import { dataCopyRulesSchema } from "@/lib/validation";
import { databaseNameProblem, environmentProblem } from "@/lib/data-copy/guards";
import { familyHasRules, rulesHash, validateRules } from "@/lib/data-copy/rules";
import { copyFamily, serviceAllows } from "@/services/data-copy";
import { replaceRules } from "@/services/data-copy/store";
import { decrypt } from "@/lib/crypto";

type Params = { params: Promise<{ projectId: string }> };

/**
 * The rules production keeps for one of its databases, saved from one of its
 * environments: the whole set at once, in its order. They are production's,
 * so `settings` is asked of production too — the same grants as the
 * environment's, and a production in the trash answers 410 — and they apply
 * to the staging's copies and every preview's.
 */
export async function PUT(request: NextRequest, { params }: Params) {
  const { projectId } = await params;
  const denied = await requireProject(projectId, "settings");
  if (isDenied(denied)) return denied;

  let body: unknown;
  try {
    body = await request.json();
  } catch {
    return NextResponse.json({ error: "Richiesta non valida" }, { status: 400 });
  }
  const parsed = dataCopyRulesSchema.safeParse(body);
  if (!parsed.success) {
    return NextResponse.json({ error: parsed.error.issues[0]?.message ?? "Dati non validi", details: parsed.error.issues }, { status: 400 });
  }

  const family = await copyFamily(projectId);
  if (!family) return NextResponse.json({ error: "Progetto non trovato" }, { status: 404 });
  const problem = environmentProblem(family.environment, family.production);
  if (problem || !family.production) return NextResponse.json({ error: problem, code: "not_environment" }, { status: 409 });
  const production = family.production;
  const owner = await requireProject(production.id, "settings");
  if (isDenied(owner)) return owner;

  const db = await getDb();
  const service = await db.selectFrom("services").selectAll().where("id", "=", parsed.data.serviceId).executeTakeFirst();
  if (!service || service.project_id !== production.id || service.trashed_at || !(await serviceAllows(denied.principal, service.id, "view"))) {
    return NextResponse.json({ error: "Database della produzione non trovato" }, { status: 404 });
  }
  const engine = serviceFamily(service.type);
  if (!familyHasRules(engine)) {
    return NextResponse.json(
      { error: "Le regole valgono per PostgreSQL, MySQL e MariaDB: questo database si copia così com'è.", code: "no_rules" },
      { status: 400 }
    );
  }
  let database = parsed.data.database ?? null;
  if (!database) {
    try {
      database = (JSON.parse(decrypt(service.credentials)) as { database?: string }).database ?? null;
    } catch {
      database = null;
    }
  }
  const named = databaseNameProblem(engine, database, "source");
  if (named || !database) return NextResponse.json({ error: named ?? "Scegli il database.", code: "database" }, { status: 400 });

  const { rules, problems } = validateRules(parsed.data.rules, engine);
  if (problems.length > 0) {
    return NextResponse.json(
      { error: problems[0].index >= 0 ? `Regola ${problems[0].index + 1}: ${problems[0].message}` : problems[0].message, problems },
      { status: 400 }
    );
  }

  await replaceRules({ productionId: production.id, serviceId: service.id, database, rules, userId: denied.session.user.id });
  await audit({
    userId: denied.session.user.id,
    category: "config",
    action: "data-copy.rules",
    scope: "project",
    scopeId: production.id,
    detail: `«${service.display_name || service.name}» (${database}): ${rules.length} ${rules.length === 1 ? "regola" : "regole"}`,
    request,
  });
  return NextResponse.json({ serviceId: service.id, database, rules, hash: rulesHash(rules) });
}
