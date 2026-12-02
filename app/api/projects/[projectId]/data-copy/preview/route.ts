import { NextRequest, NextResponse } from "next/server";
import { isDenied, requireProject } from "@/lib/auth-guard";
import { audit } from "@/lib/audit";
import { isBrowserSession } from "@/lib/auth";
import { dataCopyPreviewSchema } from "@/lib/validation";
import { familyHasRules, ruleLabel, validateRules } from "@/lib/data-copy/rules";
import { copyFamily, preview, resolveChoice, savedRules, serviceAllows } from "@/services/data-copy";
import { CopyReadError } from "@/services/data-copy/inspect";

type Params = { params: Promise<{ projectId: string }> };

/**
 * What a copy would do, without doing it: production read in its read-only
 * session, the rules — the saved ones, or a set not saved yet — checked
 * against what it holds, the columns that look personal and would stay as they
 * are, the foreign keys a removal breaks, the size and the time. Nothing is
 * written anywhere.
 *
 * No value leaves through here, except with `samples`: three values per rule
 * before and after, for expert mode, from a browser, to whoever has the
 * console on production's database — what the console would show them.
 */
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
  const parsed = dataCopyPreviewSchema.safeParse(body);
  if (!parsed.success) {
    return NextResponse.json({ error: parsed.error.issues[0]?.message ?? "Dati non validi", details: parsed.error.issues }, { status: 400 });
  }
  const input = parsed.data;

  const family = await copyFamily(projectId);
  if (!family) return NextResponse.json({ error: "Progetto non trovato" }, { status: 404 });
  const choice = await resolveChoice(family, input, denied.principal);
  if (!choice.ok) return NextResponse.json({ error: choice.error, code: choice.code }, { status: choice.status });

  let rules = familyHasRules(choice.family) ? await savedRules(choice.source.id, choice.sourceDatabase) : [];
  if (input.rules && familyHasRules(choice.family)) {
    const checked = validateRules(input.rules, choice.family);
    if (checked.problems.length > 0) {
      const first = checked.problems[0];
      return NextResponse.json(
        { error: first.index >= 0 ? `Regola ${first.index + 1}: ${first.message}` : first.message, problems: checked.problems },
        { status: 400 }
      );
    }
    rules = checked.rules;
  }

  // Production's values — a sample, or whether a condition typed here finds
  // rows — only to whoever may read them anyway: its console. Samples only
  // from a browser, for expert mode: never into an assistant's context.
  const hasConsole = await serviceAllows(denied.principal, choice.source.id, "console");
  const samples = input.samples === true && isBrowserSession(denied.session) && hasConsole;
  try {
    const result = await preview({ choice, rules, samples, conditionCounts: hasConsole });
    const shown = result.rules.filter((report) => report.samples && report.samples.length > 0);
    if (samples && shown.length > 0) {
      // Values of production read in the clear, as the data browser reads them: said where its reads are.
      await audit({
        userId: denied.session.user.id,
        category: "terminal",
        action: "service.browse.read",
        scope: "service",
        scopeId: choice.source.id,
        detail: `Esempi per l'anteprima della copia in «${choice.environment.name}»: ${shown.map((report) => ruleLabel(report.rule)).slice(0, 10).join(", ")}`,
        request,
      });
    }
    return NextResponse.json({ ...result, samplesShown: samples }, { headers: { "Cache-Control": "no-store" } });
  } catch (err) {
    if (err instanceof CopyReadError) return NextResponse.json({ error: err.message, code: "unreachable" }, { status: err.status });
    throw err;
  }
}
