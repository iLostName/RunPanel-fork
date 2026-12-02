import { NextRequest, NextResponse } from "next/server";
import { z } from "zod";
import { isDenied, requirePermission } from "@/lib/auth-guard";
import { hasPermission } from "@/lib/authz";
import { parseRepoSlug } from "@/lib/github";
import { githubEndpoints } from "@/lib/github-oauth";
import { resolveGithub, usableAccounts } from "@/services/github-accounts";
import { isBranchName } from "@/lib/git-ref";
import { DETECT_FILES, detectApp, type DetectInput, type ExampleVars } from "@/lib/app-detect";
import { normalizeRoot } from "@/lib/watch-paths";
import { parseDotenv } from "@/lib/dotenv-parse";
import { EXAMPLE_FILES, exampleKeys, exampleText } from "@/lib/env-check";

/**
 * What a repository is, before a project exists: the new project wizard's
 * "Cosa abbiamo trovato".
 *
 * Two sources. A GitHub repository is read through GitHub's API, root listing
 * and the few manifests `detectApp` looks at, without cloning anything. A ZIP is
 * read in the browser, which sends the same list and files. Either way the
 * recognition is `lib/app-detect.ts`, and the deploy pipeline still decides for
 * itself at build time.
 *
 * Read-only: nothing is created, cloned or stored.
 */

const MAX_FILE_BYTES = 200_000;

const bodySchema = z.discriminatedUnion("source", [
  z.object({
    source: z.literal("github"),
    url: z.string().min(1).max(500),
    branch: z.string().max(255).optional(),
    /** The account whose list the repository was picked from, when it was. */
    account: z.string().max(40).nullable().optional(),
    /** «Cartella dell'app» (lib/watch-paths.ts): look in this folder of the repository instead of its root. */
    path: z.string().max(200).optional(),
  }),
  z.object({
    source: z.literal("files"),
    files: z.array(z.string().max(255)).max(5000),
    contents: z.record(z.string(), z.string().max(MAX_FILE_BYTES)).optional(),
  }),
]);

interface Candidate {
  token: string | null;
  account: { id: string; login: string } | null;
}

/**
 * The tokens to try a repository with, in order: the account it was picked
 * from, or the one a project would pick by itself; then every other connected
 * account. A private repository answers 404 to an account that cannot see it,
 * so a URL typed by hand finds its account here, and the wizard records it.
 */
async function candidates(url: string, account: string | null): Promise<Candidate[]> {
  const first = await resolveGithub({ accountId: account, repo: url });
  if (!first.token) return [{ token: null, account: null }];
  const list: Candidate[] = [{ token: first.token, account: first.accountId ? { id: first.accountId, login: first.login ?? "" } : null }];
  for (const other of await usableAccounts()) {
    if (other.token === first.token) continue;
    list.push({ token: other.token, account: other.id ? { id: other.id, login: other.login } : null });
  }
  return list;
}

/**
 * The repository's example file, as names and the comment next to each: what
 * the wizard proposes as empty variables. Its values are dropped right here,
 * never answered.
 */
function exampleVars(contents: DetectInput["contents"]): ExampleVars | null {
  for (const file of EXAMPLE_FILES) {
    const text = contents[file];
    if (typeof text !== "string") continue;
    return { file, keys: exampleKeys(parseDotenv(exampleText(text).text)) };
  }
  return null;
}

function githubHeaders(token: string | null): Record<string, string> {
  return {
    Accept: "application/vnd.github+json",
    "X-GitHub-Api-Version": "2022-11-28",
    "User-Agent": "RunPanel",
    ...(token ? { Authorization: `Bearer ${token}` } : {}),
  };
}

export async function POST(request: NextRequest) {
  const denied = await requirePermission("projects.create");
  if (isDenied(denied)) return denied;

  let body: unknown;
  try {
    body = await request.json();
  } catch {
    return NextResponse.json({ error: "Richiesta non valida" }, { status: 400 });
  }
  const parsed = bodySchema.safeParse(body);
  if (!parsed.success) {
    return NextResponse.json({ error: "Richiesta non valida", details: parsed.error.issues }, { status: 400 });
  }

  if (parsed.data.source === "files") {
    const contents: DetectInput["contents"] = {};
    for (const name of DETECT_FILES) {
      const value = parsed.data.contents?.[name];
      if (typeof value === "string") contents[name] = value;
    }
    return NextResponse.json({ supported: true, detection: detectApp({ files: parsed.data.files, contents, env: exampleVars(contents) }) });
  }

  const slug = parseRepoSlug(parsed.data.url);
  if (!slug) {
    return NextResponse.json({
      supported: false,
      reason: "In anticipo riconosciamo solo i repository su GitHub: questo lo riconosceremo al primo deploy.",
    });
  }
  const branch = parsed.data.branch?.trim() || "";
  if (branch && !isBranchName(branch)) {
    return NextResponse.json({ error: "Nome del branch non valido" }, { status: 400 });
  }
  // A folder of the repository, held to what the deploy itself accepts.
  const folder = normalizeRoot(parsed.data.path ?? "");
  if (folder === null) {
    return NextResponse.json({ error: "Cartella dell'app non valida: un percorso dentro il repository, con / come separatore" }, { status: 400 });
  }
  const inFolder = folder ? `/${folder.split("/").map(encodeURIComponent).join("/")}` : "";

  // The panel's tokens read private repositories, so only for whoever may use them.
  const tries: Candidate[] = hasPermission(denied.principal, "github")
    ? await candidates(parsed.data.url, parsed.data.account ?? null)
    : [{ token: null, account: null }];
  const ref = branch ? `?ref=${encodeURIComponent(branch)}` : "";
  // api.github.com, or the test suite's stand-in for it (lib/github-oauth.ts).
  const apiBase = githubEndpoints(process.env).api;

  let listing: Response | null = null;
  let used: Candidate = tries[0];
  for (const candidate of tries) {
    try {
      listing = await fetch(`${apiBase}/repos/${slug.full}/contents${inFolder}${ref}`, {
        headers: githubHeaders(candidate.token),
        cache: "no-store",
      });
    } catch {
      return NextResponse.json({ supported: true, error: "GitHub non risponde: riprova tra poco." });
    }
    used = candidate;
    if (listing.status !== 404) break;
  }
  if (!listing) return NextResponse.json({ supported: true, error: "GitHub non risponde: riprova tra poco." });
  const token = used.token;
  const headers = githubHeaders(token);
  if (listing.status === 404) {
    return NextResponse.json({
      supported: true,
      error: folder
        ? `La cartella ${folder} non c'è nel repository, o il repository non è raggiungibile: controlla il percorso e il branch.`
        : token
          ? "Repository o branch non trovato: controlla l'indirizzo e il nome del branch."
          : "Repository non trovato. Se è privato, collega prima GitHub dal pannello.",
    });
  }
  if (listing.status === 403 || listing.status === 429) {
    return NextResponse.json({
      supported: true,
      error: token
        ? "GitHub ha raggiunto il limite di richieste: riprova tra qualche minuto."
        : "GitHub limita le richieste senza un account collegato: collega GitHub o riprova tra poco.",
    });
  }
  if (!listing.ok) {
    return NextResponse.json({ supported: true, error: `GitHub ha risposto ${listing.status}: riprova tra poco.` });
  }

  const entries = (await listing.json().catch(() => [])) as { name?: unknown; type?: unknown; size?: unknown }[];
  const files = Array.isArray(entries) ? entries.flatMap((e) => (typeof e.name === "string" ? [e.name] : [])) : [];

  const contents: DetectInput["contents"] = {};
  const fetchFile = async (dir: string, name: (typeof DETECT_FILES)[number]) => {
    try {
      const res = await fetch(`${apiBase}/repos/${slug.full}/contents${dir}/${name}${ref}`, {
        headers: { ...headers, Accept: "application/vnd.github.raw+json" },
        cache: "no-store",
      });
      if (!res.ok) return;
      const text = await res.text();
      if (text.length <= MAX_FILE_BYTES) contents[name] = text;
    } catch {
      /* one manifest missing only makes the guess vaguer */
    }
  };
  await Promise.all(DETECT_FILES.filter((name) => files.includes(name)).map((name) => fetchFile(inFolder, name)));

  // An app's folder without its own example file: the repository's, at the
  // root, as the deploy looks for it. One more listing, only then.
  if (folder && !EXAMPLE_FILES.some((name) => files.includes(name))) {
    try {
      const root = await fetch(`${apiBase}/repos/${slug.full}/contents${ref}`, { headers, cache: "no-store" });
      const rootEntries = root.ok ? ((await root.json().catch(() => [])) as { name?: unknown }[]) : [];
      const atRoot = Array.isArray(rootEntries) ? EXAMPLE_FILES.find((name) => rootEntries.some((e) => e.name === name)) : undefined;
      if (atRoot) await fetchFile("", atRoot);
    } catch {
      /* the variables are only a proposal */
    }
  }

  // `account`: the one that could read it, for the project to go through.
  return NextResponse.json({
    supported: true,
    repo: slug.full,
    account: used.account,
    // The folder looked in, when one was asked for.
    ...(folder ? { path: folder } : {}),
    detection: detectApp({ files, contents, env: exampleVars(contents) }),
  });
}
