import { getDb } from "@/lib/db";
import { HDR_MEMBER } from "@/lib/cluster-sign";
import { panelBaseUrl } from "@/lib/panel-url";
import { statusPagePath } from "@/lib/status-page";
import { repoOfSourceUrl } from "@/lib/deploy-link";
import {
  BADGE_FILES,
  NOT_A_DEPLOY,
  badgePath,
  badgeUrls,
  deployBadgeState,
  readmeSnippets,
  type BadgeFile,
  type BadgeLang,
  type DeployBadgeState,
  type UptimePeriod,
} from "@/lib/badge";
import { clusterState } from "../cluster/state";
import { readStatusPageConfig } from "../status-page/store";
import { uptimeSummary } from "../uptime/summary";
import { badgeSettingsOf, openBadgeToken, readBadges } from "./store";

/**
 * The badges as the settings page reads them.
 *
 * Whoever can see the project sees whether they are on and what they would
 * say; only whoever can change its settings gets their addresses, which work
 * for anyone who has them.
 *
 * The addresses start at this panel's public address (`panelBaseUrl`). A
 * request forwarded by another panel of the cluster is for a page that panel
 * serves, so the paths name this server (`/badge/<server>/…`) and the base is
 * left to that page, which knows its own address: this server does not.
 */

export interface BadgesView {
  deploy: boolean;
  uptime: boolean;
  uptimePeriod: UptimePeriod;
  lang: BadgeLang;
  /** May change them and see their addresses: `settings` on the project. */
  canEdit: boolean;
  /** What they would say now, for the preview: drawn in the page with the same function. */
  preview: { deploy: DeployBadgeState; up24h: number | null; up30d: number | null };
  /** Both badges' paths, on or off; null without `settings`, or before the first save made a secret. */
  paths: Record<BadgeFile, string> | null;
  /** This panel's public address; null when forwarded, or not known. */
  base: string | null;
  /** False: GitHub cannot reach `base` (localhost, a private network), so the badge will not show. */
  reachable: boolean | null;
  /** The public status page, when the project is on it: the uptime badge leads there. */
  statusPageUrl: string | null;
  /** The badges that are on, ready for a README; null when `base` is. */
  urls: Partial<Record<BadgeFile, string>> | null;
  markdown: string | null;
  html: string | null;
  /** Where the «Deploy su RunPanel» link starts: the project's own repository, branch and runtime. */
  source: { repo: string | null; branch: string | null; runtime: string };
}

async function statusPageUrlFor(projectId: string, origin: string): Promise<string | null> {
  try {
    const config = await readStatusPageConfig();
    if (!config?.enabled || !config.projects.some((entry) => entry.server === null && entry.projectId === projectId)) return null;
    return `${origin}${statusPagePath(config.slug)}`;
  } catch {
    return null;
  }
}

export async function badgesView(projectId: string, opts: { canEdit: boolean; request: Request }): Promise<BadgesView> {
  const db = await getDb();
  const [row, project, last, summary] = await Promise.all([
    readBadges(projectId),
    db.selectFrom("projects").select(["source_url", "source_branch", "runtime_type"]).where("id", "=", projectId).executeTakeFirst(),
    db
      .selectFrom("deployments")
      .select("status")
      .where("project_id", "=", projectId)
      .where("status", "not in", [...NOT_A_DEPLOY])
      .orderBy("started_at", "desc")
      .limit(1)
      .executeTakeFirst(),
    uptimeSummary(projectId, Date.now(), 0),
  ]);
  const settings = badgeSettingsOf(row);

  const view: BadgesView = {
    ...settings,
    canEdit: opts.canEdit,
    preview: { deploy: deployBadgeState(last?.status), up24h: summary.up24h, up30d: summary.up30d },
    paths: null,
    base: null,
    reachable: null,
    statusPageUrl: null,
    urls: null,
    markdown: null,
    html: null,
    source: {
      repo: repoOfSourceUrl(project?.source_url),
      branch: project?.source_branch ?? null,
      runtime: project?.runtime_type ?? "node",
    },
  };
  if (!opts.canEdit) return view;

  const forwarded = Boolean(opts.request.headers.get(HDR_MEMBER));
  const token = row ? openBadgeToken(row.token_sealed) : null;
  if (token) {
    const member = forwarded ? ((await clusterState())?.selfId ?? null) : null;
    view.paths = Object.fromEntries(BADGE_FILES.map((file) => [file, badgePath(token, file, member)])) as Record<BadgeFile, string>;
  }
  if (forwarded) return view;

  const base = await panelBaseUrl(opts.request);
  if (!base) return view;
  view.base = base.origin;
  view.reachable = base.reachable;
  view.statusPageUrl = await statusPageUrlFor(projectId, base.origin);
  if (view.paths) {
    const on = Object.fromEntries(
      BADGE_FILES.filter((file) => (file === "deploy.svg" ? settings.deploy : settings.uptime)).map((file) => [file, view.paths![file]])
    );
    const readme = { base: base.origin, paths: on, statusPageUrl: view.statusPageUrl };
    view.urls = badgeUrls(readme);
    const snippets = readmeSnippets(readme);
    view.markdown = snippets.markdown || null;
    view.html = snippets.html || null;
  }
  return view;
}
