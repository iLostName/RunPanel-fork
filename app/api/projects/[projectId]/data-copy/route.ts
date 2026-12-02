import { NextRequest, NextResponse } from "next/server";
import { isDenied, requireProject } from "@/lib/auth-guard";
import { audit } from "@/lib/audit";
import { isBrowserSession } from "@/lib/auth";
import { generateId } from "@/lib/utils";
import { dataCopyStartSchema } from "@/lib/validation";
import { familyHasRules, rulesHash } from "@/lib/data-copy/rules";
import { copyFamily, overview, resolveChoice, savedRules, serviceAllows } from "@/services/data-copy";
import { startDataCopy } from "@/services/data-copy/run";

type Params = { params: Promise<{ projectId: string }> };

const NO_STORE = { "Cache-Control": "no-store" };

/**
 * «Copia i dati da produzione», asked of a staging or a preview.
 *
 * GET is what the dialog opens on: production's databases and the
 * environment's, the rules production keeps for each, the last copies. POST
 * starts one, 202 `{ copyId }`, and `GET …/data-copy/{copyId}` follows it.
 *
 * Starting writes into the environment's database and reads production's:
 * `settings` on the environment — whose grants are production's — the
 * console on the database read, and the right to manage the databases of the
 * one written. The destination is only ever the environment's own: the
 * guards (lib/data-copy/guards.ts) refuse anything else with a 400, and the
 * copy asks them again before it empties anything.
 */
export async function GET(_request: NextRequest, { params }: Params) {
  const { projectId } = await params;
  const denied = await requireProject(projectId, "settings");
  if (isDenied(denied)) return denied;

  const family = await copyFamily(projectId);
  if (!family) return NextResponse.json({ error: "Progetto non trovato" }, { status: 404 });
  return NextResponse.json(await overview(family, denied.principal), { headers: NO_STORE });
}

export async function POST(request: NextRequest, { params }: Params) {
  const { projectId } = await params;
  const denied = await requireProject(projectId, "settings");
  if (isDenied(denied)) return denied;

  let body: unknown;
  try {
    body = await request.json();
  } catch {
    return NextResponse.json({ error: "Richiesta non valida" }, { status: 400 });
  }
  const parsed = dataCopyStartSchema.safeParse(body);
  if (!parsed.success) {
    return NextResponse.json({ error: parsed.error.issues[0]?.message ?? "Dati non validi", details: parsed.error.issues }, { status: 400 });
  }
  const input = parsed.data;

  const family = await copyFamily(projectId);
  if (!family) return NextResponse.json({ error: "Progetto non trovato" }, { status: 404 });
  const choice = await resolveChoice(family, input, denied.principal);
  if (!choice.ok) return NextResponse.json({ error: choice.error, code: choice.code }, { status: choice.status });

  // Reading production is what its console allows; writing the environment's database, managing its databases.
  if (!(await serviceAllows(denied.principal, choice.source.id, "console"))) {
    return NextResponse.json({ error: "Per copiare i dati serve la console sul database della produzione." }, { status: 403 });
  }
  if (!(await serviceAllows(denied.principal, choice.target.id, "databases"))) {
    return NextResponse.json({ error: "Per scrivere nel database dell'ambiente serve poterne gestire i database." }, { status: 403 });
  }
  if (input.confirm.trim() !== choice.environment.name) {
    return NextResponse.json({ error: "Per confermare scrivi il nome dell'ambiente esattamente com'è.", code: "confirm" }, { status: 400 });
  }

  const withRules = familyHasRules(choice.family);
  const rules = withRules ? await savedRules(choice.source.id, choice.sourceDatabase) : [];
  const hash = rulesHash(rules);
  if (withRules && input.rulesHash && input.rulesHash !== hash) {
    return NextResponse.json(
      { error: "Le regole sono cambiate dall'anteprima: rifai l'anteprima e conferma di nuovo.", code: "rules_changed", rulesHash: hash },
      { status: 409 }
    );
  }
  if (!withRules && input.plain !== true) {
    return NextResponse.json(
      { error: "Questo database si copia così com'è, senza regole: conferma «Copia senza anonimizzazione».", code: "plain_required" },
      { status: 400 }
    );
  }

  const outcome = await startDataCopy({
    copyId: generateId(),
    environment: choice.environment,
    production: choice.production,
    source: choice.source,
    target: choice.target,
    sourceDatabase: choice.sourceDatabase,
    targetDatabase: choice.targetDatabase,
    rules,
    rulesHash: withRules ? hash : null,
    acceptedPlain: input.acceptedPlain ?? [],
    plain: !withRules,
    userId: denied.session.user.id,
    announceSuccess: !isBrowserSession(denied.session),
  });
  if (!outcome.ok) return NextResponse.json({ error: outcome.error, code: outcome.code }, { status: outcome.status });

  const source = choice.source.display_name || choice.source.name;
  const target = choice.target.display_name || choice.target.name;
  await audit({
    userId: denied.session.user.id,
    category: "backup",
    action: "data-copy.start",
    scope: "project",
    scopeId: choice.environment.id,
    detail: `«${source}» → «${target}»: ${withRules ? `${rules.length} ${rules.length === 1 ? "regola" : "regole"}` : "così com'è, senza regole"}`,
    request,
  });

  return NextResponse.json({ copyId: outcome.copyId }, { status: 202 });
}
