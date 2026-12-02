/**
 * The badges a project can show in a README: how its last deploy went, and
 * how much it answered. An image anyone with the address can fetch, so what
 * it may say is decided here, free of imports, where `badges-unit` drives it.
 *
 * Only fixed words and numbers ever reach the picture: `deploy`, `uptime`, a
 * state from a short list, a percentage. Never the project's name, its slug,
 * its server or its commit — nothing anyone typed. The text is escaped all the
 * same, so a word added here one day cannot open the SVG.
 *
 * Drawn flat, like the badges people already have in their READMEs: a grey
 * label and a coloured value. The width of each half comes from a table of
 * Verdana's character widths at 11px, and `textLength` holds the text to it,
 * so no font has to be loaded and nothing is measured at run time. Every
 * colour keeps white text at a contrast of 4.5:1 or more.
 */

export const BADGE_FILES = ["deploy.svg", "uptime.svg"] as const;
export type BadgeFile = (typeof BADGE_FILES)[number];

export const BADGE_LANGS = ["it", "en"] as const;
export type BadgeLang = (typeof BADGE_LANGS)[number];

export const UPTIME_PERIODS = ["24h", "30d"] as const;
export type UptimePeriod = (typeof UPTIME_PERIODS)[number];

export type BadgeTone = "success" | "warning" | "danger" | "accent" | "neutral";

/** How the last deploy went: under way, it worked, it failed, or there was none. */
export type DeployBadgeState = "running" | "passing" | "failing" | "none";

export const DEPLOY_BADGE_STATES: readonly DeployBadgeState[] = ["running", "passing", "failing", "none"];

/**
 * Deploy rows that are not deploys (migration 066): a push waiting for its CI,
 * one that was not deployed. The badge reads the newest row that is not one
 * of these, as the project page does.
 */
export const NOT_A_DEPLOY = ["waiting", "skipped"] as const;

/** Fixed: white text on each of them reads at 4.5:1 or better. */
export const BADGE_COLORS: Record<BadgeTone | "label", string> = {
  label: "#555555",
  success: "#2e7d32",
  warning: "#9a6700",
  danger: "#c62828",
  accent: "#1565c0",
  neutral: "#6b6b6b",
};

export function isBadgeFile(value: unknown): value is BadgeFile {
  return typeof value === "string" && (BADGE_FILES as readonly string[]).includes(value);
}

export function isBadgeLang(value: unknown): value is BadgeLang {
  return typeof value === "string" && (BADGE_LANGS as readonly string[]).includes(value);
}

export function isUptimePeriod(value: unknown): value is UptimePeriod {
  return typeof value === "string" && (UPTIME_PERIODS as readonly string[]).includes(value);
}

// --- The settings ----------------------------------------------------------------------------

export interface BadgeSettings {
  deploy: boolean;
  uptime: boolean;
  uptimePeriod: UptimePeriod;
  lang: BadgeLang;
}

/** No row: every badge off, in Italian, over 30 days. */
export const DEFAULT_BADGE_SETTINGS: BadgeSettings = { deploy: false, uptime: false, uptimePeriod: "30d", lang: "it" };

/**
 * A row's settings, and nothing else of it: the four fields, never the
 * address's secret or its hash. Also what a project's configuration backup
 * carries, so an archive cannot hand out a working address.
 */
export function badgeSettingsOf(
  row: { deploy: number; uptime: number; uptime_period: string; lang: string } | null | undefined
): BadgeSettings {
  if (!row) return { ...DEFAULT_BADGE_SETTINGS };
  return {
    deploy: row.deploy === 1,
    uptime: row.uptime === 1,
    uptimePeriod: isUptimePeriod(row.uptime_period) ? row.uptime_period : DEFAULT_BADGE_SETTINGS.uptimePeriod,
    lang: isBadgeLang(row.lang) ? row.lang : DEFAULT_BADGE_SETTINGS.lang,
  };
}

/** An archive's settings, rebuilt field by field; null for anything that is not them. */
export function readBadgeSettings(raw: unknown): BadgeSettings | null {
  if (typeof raw !== "object" || raw === null) return null;
  const value = raw as Record<string, unknown>;
  if (typeof value.deploy !== "boolean" || typeof value.uptime !== "boolean") return null;
  if (!isUptimePeriod(value.uptimePeriod) || !isBadgeLang(value.lang)) return null;
  return { deploy: value.deploy, uptime: value.uptime, uptimePeriod: value.uptimePeriod, lang: value.lang };
}

/**
 * Whether a restore putting `restored` over `current` makes a fresh address.
 * The archive carries none, so a restore that switches the badges on, from
 * none or from all off, gets a new one: an address retired by switching
 * everything off is never brought back by a backup. While a badge is already
 * on, the address its README carries stays as it is.
 */
export function restoreNeedsFreshToken(current: Pick<BadgeSettings, "deploy" | "uptime"> | null, restored: Pick<BadgeSettings, "deploy" | "uptime">): boolean {
  const wasOn = current !== null && (current.deploy || current.uptime);
  return (restored.deploy || restored.uptime) && !wasOn;
}

/**
 * The newest deploy row's status, as the badge says it. `pending` and
 * `building` are under way; `running` is the live one and `superseded` one
 * that worked and was replaced, so both worked. Anything else — no row, or a
 * status this file does not know — is no deploy at all.
 */
export function deployBadgeState(status: string | null | undefined): DeployBadgeState {
  switch (status) {
    case "pending":
    case "building":
      return "running";
    case "running":
    case "superseded":
      return "passing";
    case "failed":
      return "failing";
    default:
      return "none";
  }
}

/** The same thresholds as the bars of the status page (`dayTone`): green from 99,95%, yellow from 99%. */
export function uptimeTone(ratio: number | null): BadgeTone {
  if (ratio === null || !Number.isFinite(ratio)) return "neutral";
  if (ratio >= 0.9995) return "success";
  if (ratio >= 0.99) return "warning";
  return "danger";
}

/**
 * «99,95%» or «99.95%», truncated rather than rounded, as everywhere in the
 * panel: a month with four minutes down is not 100%. The nudge keeps 0.9995
 * from reading as 99,94% through floating point.
 */
export function badgePercent(ratio: number, lang: BadgeLang): string {
  if (ratio >= 1) return "100%";
  const truncated = Math.floor(Math.max(0, ratio) * 10_000 + 1e-7) / 100;
  const text = truncated.toFixed(2);
  return `${lang === "it" ? text.replace(".", ",") : text}%`;
}

const DEPLOY_WORDS: Record<BadgeLang, Record<DeployBadgeState, string>> = {
  it: { running: "in corso", passing: "riuscito", failing: "fallito", none: "nessuno" },
  en: { running: "running", passing: "passing", failing: "failing", none: "none" },
};

const DEPLOY_TONES: Record<DeployBadgeState, BadgeTone> = {
  running: "accent",
  passing: "success",
  failing: "danger",
  none: "neutral",
};

export interface BadgeText {
  label: string;
  message: string;
  tone: BadgeTone;
}

export function deployBadgeText(state: DeployBadgeState, lang: BadgeLang): BadgeText {
  return { label: "deploy", message: DEPLOY_WORDS[lang][state], tone: DEPLOY_TONES[state] };
}

export function uptimeBadgeText(ratio: number | null, period: UptimePeriod, lang: BadgeLang): BadgeText {
  const span = period === "24h" ? "24h" : lang === "it" ? "30g" : "30d";
  const valid = ratio !== null && Number.isFinite(ratio);
  return {
    label: `uptime ${span}`,
    message: valid ? badgePercent(ratio, lang) : lang === "it" ? "n/d" : "n/a",
    tone: uptimeTone(valid ? ratio : null),
  };
}

/** What every address that has no badge gets, whatever the reason: one picture, byte for byte. */
export const UNAVAILABLE_TEXT: BadgeText = { label: "badge", message: "non disponibile", tone: "neutral" };

/** The «Deploy su RunPanel» button of a README, served as a static file. */
export function deployButtonText(lang: BadgeLang): BadgeText {
  return { label: lang === "it" ? "Deploy su" : "Deploy on", message: "RunPanel", tone: "accent" };
}

/** Where `deployButtonText` is served from, under `public/`. */
export function deployButtonFile(lang: BadgeLang): string {
  return lang === "it" ? "deploy-su-runpanel.svg" : "deploy-on-runpanel.svg";
}

// --- Drawing it ------------------------------------------------------------------------------

/** Verdana at 11px, in pixels: shields' own table, rounded to tenths. */
const WIDTHS: Record<string, number> = {
  " ": 3.9, "!": 4.3, '"': 5.1, "#": 9, $: 7, "%": 11.8, "&": 8, "'": 3, "(": 5, ")": 5, "*": 7, "+": 9,
  ",": 4, "-": 5, ".": 4, "/": 5, ":": 5, ";": 5, "<": 9, "=": 9, ">": 9, "?": 6, "@": 11,
  A: 7.5, B: 7.5, C: 7.7, D: 8.5, E: 7, F: 6.3, G: 8.5, H: 8.3, I: 4.6, J: 5, K: 7.6, L: 6.1, M: 9.3,
  N: 8.2, O: 8.7, P: 6.6, Q: 8.7, R: 7.6, S: 7.5, T: 6.8, U: 8, V: 7.5, W: 10.9, X: 7.5, Y: 6.8, Z: 7.5,
  a: 6.6, b: 6.9, c: 5.7, d: 6.9, e: 6.6, f: 3.9, g: 6.9, h: 7, i: 3, j: 3.8, k: 6.5, l: 3, m: 10.7,
  n: 7, o: 6.7, p: 6.9, q: 6.9, r: 4.7, s: 5.7, t: 4.3, u: 7, v: 6.5, w: 9, x: 6.5, y: 6.5, z: 5.8,
};
const DEFAULT_WIDTH = 7;
const DIGIT_WIDTH = 7;
const PADDING = 6;
const HEIGHT = 20;

/** The text's width at 11px Verdana, to a tenth of a pixel. */
export function textWidth(text: string): number {
  let width = 0;
  for (const char of text) {
    width += /[0-9]/.test(char) ? DIGIT_WIDTH : (WIDTHS[char] ?? DEFAULT_WIDTH);
  }
  return Math.round(width * 10) / 10;
}

/** For a text node or an attribute: the five characters XML gives meaning to. */
export function escapeXml(text: string): string {
  return text.replace(/[&<>"']/g, (char) => {
    switch (char) {
      case "&":
        return "&amp;";
      case "<":
        return "&lt;";
      case ">":
        return "&gt;";
      case '"':
        return "&quot;";
      default:
        return "&#39;";
    }
  });
}

const round = (value: number) => Math.round(value * 10) / 10;

/** A flat badge: the label on grey, the message on the tone's colour, white text on both. */
export function renderBadge({ label, message, tone }: BadgeText): string {
  const labelText = textWidth(label);
  const messageText = textWidth(message);
  const labelWidth = Math.ceil(labelText + PADDING * 2);
  const messageWidth = Math.ceil(messageText + PADDING * 2);
  const width = labelWidth + messageWidth;
  const title = escapeXml(`${label}: ${message}`);
  return [
    `<svg xmlns="http://www.w3.org/2000/svg" width="${width}" height="${HEIGHT}" role="img" aria-label="${title}">`,
    `<title>${title}</title>`,
    `<clipPath id="r"><rect width="${width}" height="${HEIGHT}" rx="3" fill="#fff"/></clipPath>`,
    `<g clip-path="url(#r)">`,
    `<rect width="${labelWidth}" height="${HEIGHT}" fill="${BADGE_COLORS.label}"/>`,
    `<rect x="${labelWidth}" width="${messageWidth}" height="${HEIGHT}" fill="${BADGE_COLORS[tone]}"/>`,
    `</g>`,
    `<g fill="#fff" text-anchor="middle" font-family="Verdana,Geneva,DejaVu Sans,sans-serif" text-rendering="geometricPrecision" font-size="11">`,
    `<text x="${round(labelWidth / 2)}" y="14" textLength="${labelText}">${escapeXml(label)}</text>`,
    `<text x="${round(labelWidth + messageWidth / 2)}" y="14" textLength="${messageText}">${escapeXml(message)}</text>`,
    `</g>`,
    `</svg>`,
    "",
  ].join("\n");
}

// --- What another server answers ---------------------------------------------------------------

/**
 * What a badge says, before it is drawn: the value a server of the cluster
 * sends for one of its projects (`/api/cluster/badge`), and what the panel
 * serving the address draws.
 */
export type BadgeValue =
  | { file: "deploy.svg"; state: DeployBadgeState; lang: BadgeLang }
  | { file: "uptime.svg"; ratio: number | null; period: UptimePeriod; lang: BadgeLang };

export function badgeText(value: BadgeValue): BadgeText {
  return value.file === "deploy.svg" ? deployBadgeText(value.state, value.lang) : uptimeBadgeText(value.ratio, value.period, value.lang);
}

/**
 * Another server's answer, rebuilt field by field: nothing it sends reaches
 * the picture unless it is one of the values above. Null for anything else,
 * which is drawn as no badge at all.
 */
export function readBadgeValue(raw: unknown, file: BadgeFile): BadgeValue | null {
  if (typeof raw !== "object" || raw === null) return null;
  const value = raw as Record<string, unknown>;
  if (!isBadgeLang(value.lang)) return null;
  if (file === "deploy.svg") {
    return typeof value.state === "string" && (DEPLOY_BADGE_STATES as readonly string[]).includes(value.state)
      ? { file, state: value.state as DeployBadgeState, lang: value.lang }
      : null;
  }
  if (!isUptimePeriod(value.period)) return null;
  const ratio = value.ratio;
  if (ratio !== null && !(typeof ratio === "number" && Number.isFinite(ratio))) return null;
  return { file, ratio: ratio === null ? null : Math.max(0, Math.min(1, ratio)), period: value.period, lang: value.lang };
}

// --- The address ---------------------------------------------------------------------------------

/** 16 random bytes in base64url: 22 characters. */
export const BADGE_TOKEN_LENGTH = 22;

export function isBadgeTokenShape(value: unknown): value is string {
  return typeof value === "string" && value.length === BADGE_TOKEN_LENGTH && /^[A-Za-z0-9_-]+$/.test(value);
}

/** The panel's ids (members of the cluster): `nanoid`, URL-safe. */
export function isMemberIdShape(value: unknown): value is string {
  return typeof value === "string" && /^[A-Za-z0-9_-]{1,64}$/.test(value);
}

/**
 * Answers one address may have computed in a minute: each is a read of the
 * store or a call to another server. The cache answers the rest, and past it
 * the address gets the grey badge until the minute turns. A README's badges
 * are a handful of addresses, asked again every five minutes at most.
 */
export const BADGE_MISS_RATE = { max: 60, windowMs: 60_000 } as const;

/** Calls to one other server of the cluster at once, for the badges it holds: past them, the grey badge. */
export const BADGE_MEMBER_IN_FLIGHT_MAX = 8;

/** How long the list of the cluster's servers is kept: an address naming one that is not there costs a look at memory. */
export const BADGE_MEMBERS_TTL_MS = 30_000;

/**
 * Where a badge is served: `/badge/<token>/<file>` for a project of the panel
 * serving it, `/badge/<member>/<token>/<file>` for one of another server of
 * the cluster, which that panel asks.
 */
export function badgePath(token: string, file: BadgeFile, member: string | null = null): string {
  return member ? `/badge/${member}/${token}/${file}` : `/badge/${token}/${file}`;
}

// --- For a README ------------------------------------------------------------------------------

function escapeHtml(text: string): string {
  return text.replace(/[&<>"']/g, (char) => `&#${char.charCodeAt(0)};`);
}

/** `![alt](image)`, or `[![alt](image)](link)` with a link. */
export function badgeMarkdown(alt: string, imageUrl: string, linkUrl: string | null = null): string {
  const image = `![${alt.replace(/[[\]]/g, "")}](${imageUrl})`;
  return linkUrl ? `[${image}](${linkUrl})` : image;
}

/** The same as an HTML tag, for a README that is not Markdown. */
export function badgeHtml(alt: string, imageUrl: string, linkUrl: string | null = null): string {
  const image = `<img src="${escapeHtml(imageUrl)}" alt="${escapeHtml(alt)}">`;
  return linkUrl ? `<a href="${escapeHtml(linkUrl)}">${image}</a>` : image;
}

export interface ReadmeBadges {
  /** The panel's address, without a trailing slash. */
  base: string;
  /** Each badge that is on, by its path (`badgePath`). */
  paths: Partial<Record<BadgeFile, string>>;
  /** The public status page, when the project is on it: the uptime badge leads there. */
  statusPageUrl: string | null;
}

/** The full address of each badge that is on. */
export function badgeUrls({ base, paths }: ReadmeBadges): Partial<Record<BadgeFile, string>> {
  const root = base.replace(/\/+$/, "");
  const out: Partial<Record<BadgeFile, string>> = {};
  for (const file of BADGE_FILES) {
    const path = paths[file];
    if (path) out[file] = `${root}${path}`;
  }
  return out;
}

/** What to paste in a README: the badges that are on, side by side. Empty when none is. */
export function readmeSnippets(input: ReadmeBadges): { markdown: string; html: string } {
  const urls = badgeUrls(input);
  const markdown: string[] = [];
  const html: string[] = [];
  if (urls["deploy.svg"]) {
    markdown.push(badgeMarkdown("deploy", urls["deploy.svg"]));
    html.push(badgeHtml("deploy", urls["deploy.svg"]));
  }
  if (urls["uptime.svg"]) {
    markdown.push(badgeMarkdown("uptime", urls["uptime.svg"], input.statusPageUrl));
    html.push(badgeHtml("uptime", urls["uptime.svg"], input.statusPageUrl));
  }
  return { markdown: markdown.join(" "), html: html.join(" ") };
}
