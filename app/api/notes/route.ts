import { NextRequest, NextResponse } from "next/server";
import { isDenied, requireUser } from "@/lib/auth-guard";
import { PROJECT_ACTIONS, projectAccess, satisfies } from "@/lib/authz";
import { getDb } from "@/lib/db";
import { parseRepoSlug } from "@/lib/github";
import { projectRefs } from "@/lib/principal";
import { listNotes, type NotesFilter } from "@/services/project-notes";

const NO_STORE = { headers: { "Cache-Control": "no-store" } } as const;

/**
 * The notes of every project this account can see, on this server — what an
 * AI assistant asks for when it is told to work through the notes, before it
 * knows which project it is in.
 *
 *   ?status=pending   (default) what is still to do: open, doing, question
 *   ?status=done | all
 *   ?project=<id, slug or name>   one project, even with no notes
 *   ?repo=<owner/name or a clone URL, https or ssh>
 *                     the projects deployed from that repository: how an
 *                     assistant finds the project of the folder it works in
 *
 * Without `project` or `repo`, only the projects that have notes to show.
 * Production projects only: an environment shares its production's notes.
 */

/** `owner/name` out of what `git remote get-url origin` prints, or the slug itself. */
function repoKey(value: string): string | null {
  const trimmed = value.trim();
  if (/^[\w.-]+\/[\w.-]+$/.test(trimmed)) return trimmed.replace(/\.git$/i, "").toLowerCase();
  const https = parseRepoSlug(trimmed);
  if (https) return https.full.toLowerCase();
  const ssh = /^(?:ssh:\/\/)?git@(?:www\.)?github\.com[:/]([\w.-]+)\/([\w.-]+?)(?:\.git)?\/?$/i.exec(trimmed);
  return ssh ? `${ssh[1]}/${ssh[2]}`.toLowerCase() : null;
}

export async function GET(request: NextRequest) {
  const denied = await requireUser();
  if (isDenied(denied)) return denied;

  const search = request.nextUrl.searchParams;
  const asked = search.get("status");
  const filter: NotesFilter = asked === "done" || asked === "all" ? asked : "pending";
  const wantProject = search.get("project")?.trim().toLowerCase() || null;
  const wantRepoRaw = search.get("repo")?.trim() || null;
  const wantRepo = wantRepoRaw ? repoKey(wantRepoRaw) : null;
  if (wantRepoRaw && !wantRepo) {
    return NextResponse.json({ error: "repo va scritto owner/nome, oppure come indirizzo del repository su GitHub" }, { status: 400 });
  }

  const db = await getDb();
  const [rows, refs] = await Promise.all([
    db
      .selectFrom("projects")
      .select(["id", "name", "slug", "source_url", "environment_of", "created_at"])
      .where("environment_of", "is", null)
      .where("trashed_at", "is", null)
      .orderBy("name", "asc")
      .execute(),
    projectRefs(),
  ]);

  const out = [];
  for (const row of rows) {
    const ref = refs.get(row.id);
    const access = ref ? projectAccess(denied.principal, ref) : null;
    if (!access || access.level === null) continue;
    const repo = parseRepoSlug(row.source_url)?.full ?? null;
    if (wantProject && ![row.id.toLowerCase(), row.slug.toLowerCase(), row.name.toLowerCase()].includes(wantProject)) continue;
    if (wantRepo && repo?.toLowerCase() !== wantRepo) continue;
    const notes = await listNotes(row, filter);
    if (!wantProject && !wantRepo && notes.length === 0) continue;
    out.push({
      id: row.id,
      name: row.name,
      slug: row.slug,
      repo,
      canEdit: satisfies(access, PROJECT_ACTIONS.settings),
      notes,
    });
  }

  if ((wantProject || wantRepo) && out.length === 0) {
    return NextResponse.json(
      { error: `Nessun progetto ${wantProject ? `«${search.get("project")}»` : `deployato da ${wantRepoRaw}`} su questo server, fra quelli che puoi vedere`, projects: [] },
      { status: 404, ...NO_STORE }
    );
  }
  return NextResponse.json({ status: filter, projects: out }, NO_STORE);
}
