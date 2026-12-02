/**
 * The page nginx shows instead of a project that does not answer, and the
 * planned maintenance that shows it on purpose.
 *
 * nginx serves it from a file beside the project's block whenever it cannot
 * get an answer from the app — refused, timed out, cut short: its own 502 and
 * 504 — with 503 and `Retry-After`, so a search engine reads the outage as
 * temporary and keeps the pages it has. A planned maintenance shows it to
 * every visitor, the app answering or not, except to whoever opened the
 * secret link. The nginx half is `services/proxy/render.ts`.
 *
 * Everything here is pure and free of imports: the unit suite loads it
 * directly, and the settings page renders its live preview with the very
 * function that writes the file nginx serves, so what the owner sees there is
 * byte for byte what a visitor gets.
 *
 * Nothing the panel knows about the project reaches the page by itself: not
 * its name inside the panel, its port, its server or why it stopped. The page
 * says what the owner typed, or the generic words below.
 *
 * The illustrations are Solar icons by 480 Design (CC BY 4.0), the same set
 * the panel uses.
 */

// --- Shared with the nginx block (services/proxy/render.ts, checked by the suite) ---

/** The header nginx adds to the page, which the page's own check looks for. */
export const MAINTENANCE_HEADER = "X-RunPanel-Maintenance";

// --- Limits ------------------------------------------------------------------------

export const TITLE_MAX = 120;
export const MESSAGE_MAX = 1500;
export const FOOTER_MAX = 200;
export const NOTE_MAX = 600;
export const LINKS_MAX = 3;
export const LINK_LABEL_MAX = 40;
export const LINK_URL_MAX = 500;
/** Characters of the logo's `data:` URI: about 150 KB of image, kept small because every visitor downloads it. */
export const LOGO_MAX = 200_000;
export const CSS_MAX = 20_000;
export const HTML_MAX = 300_000;
export const RETRY_MIN = 5;
export const RETRY_MAX = 600;
export const RETRY_CHOICES = [10, 20, 30, 60] as const;

// --- What the owner sets -------------------------------------------------------------

/** `template`: the page built from the fields below. `html`: the owner's own page, served exactly as typed. */
export type MaintenanceMode = "template" | "html";
export type MaintenanceBackground = "aurora" | "gradient" | "solid" | "dots" | "grid";
export type MaintenanceFont = "system" | "rounded" | "serif" | "mono";
/** `auto` follows the visitor's browser: Italian for Italian, English for everyone else. */
export type MaintenanceLanguage = "auto" | "it" | "en";
export type MaintenanceIcon =
  | "toolbox"
  | "gear"
  | "rocket"
  | "coffee"
  | "moon"
  | "hourglass"
  | "plug"
  | "roller"
  | "sparkles"
  | "cloud"
  | "none";

export interface MaintenancePalette {
  background: string;
  text: string;
  accent: string;
}

export interface MaintenanceLink {
  label: string;
  /** `https:`, `http:`, `mailto:` or `tel:` — nothing a click could run. */
  url: string;
}

export interface MaintenanceDesign {
  /** Shown whenever nginx cannot reach the app. Off, the visitor gets nginx's own error. */
  enabled: boolean;
  mode: MaintenanceMode;
  /** The preset the colours came from, or `custom` once they were changed by hand. */
  preset: string;
  palette: MaintenancePalette;
  /** For visitors whose device is set to dark; null shows `palette` to everyone. */
  darkPalette: MaintenancePalette | null;
  background: MaintenanceBackground;
  font: MaintenanceFont;
  icon: MaintenanceIcon;
  /** A `data:image/…;base64,` URI, or null. */
  logo: string | null;
  /** The content on a raised card rather than straight on the background. */
  card: boolean;
  /** Empty: the generic words, in the page's language. */
  title: string;
  message: string;
  links: MaintenanceLink[];
  footer: string;
  /** The page asks every few seconds whether the site is back, and reloads itself when it is. */
  autoRetry: boolean;
  retrySeconds: number;
  language: MaintenanceLanguage;
  /** Added after the template's own style. */
  customCss: string;
  /** The whole page, for `mode: "html"`. */
  customHtml: string;
}

/** A planned maintenance, as the page needs it. */
export interface PlannedMaintenance {
  note: string;
  /** ISO-8601, when the owner expects the site back; null when they did not say. */
  until: string | null;
}

// --- Presets -------------------------------------------------------------------------

export interface MaintenancePreset {
  id: string;
  label: string;
  palette: MaintenancePalette;
  dark: MaintenancePalette | null;
}

export const PRESETS: readonly MaintenancePreset[] = [
  {
    id: "aurora",
    label: "Aurora",
    palette: { background: "#f7f7fc", text: "#16161d", accent: "#6c5ce7" },
    dark: { background: "#0c0b16", text: "#ecebff", accent: "#9d8cff" },
  },
  {
    id: "ocean",
    label: "Oceano",
    palette: { background: "#f2f8fc", text: "#0b2233", accent: "#0a7cbb" },
    dark: { background: "#061722", text: "#e3f2fb", accent: "#3fb6f2" },
  },
  {
    id: "forest",
    label: "Bosco",
    palette: { background: "#f4f8f3", text: "#132518", accent: "#2b8549" },
    dark: { background: "#0a140d", text: "#e4f2e7", accent: "#4cc77a" },
  },
  {
    id: "sunset",
    label: "Tramonto",
    palette: { background: "#fff6f0", text: "#2b1710", accent: "#c2410c" },
    dark: { background: "#180d09", text: "#fde9df", accent: "#ff7f50" },
  },
  {
    id: "berry",
    label: "Lampone",
    palette: { background: "#fff4f7", text: "#2a0f19", accent: "#c92a62" },
    dark: { background: "#1a0910", text: "#fde5ee", accent: "#ff6b9a" },
  },
  {
    id: "paper",
    label: "Carta",
    palette: { background: "#f8f4ec", text: "#26211a", accent: "#9a4a24" },
    dark: { background: "#1b1814", text: "#efe7d8", accent: "#d98a5c" },
  },
  {
    id: "night",
    label: "Notte",
    palette: { background: "#0e1117", text: "#e8eaf0", accent: "#f4c542" },
    dark: null,
  },
  {
    id: "mono",
    label: "Essenziale",
    palette: { background: "#ffffff", text: "#111111", accent: "#111111" },
    dark: { background: "#0b0b0b", text: "#f3f3f3", accent: "#f3f3f3" },
  },
];

export const DEFAULT_DESIGN: MaintenanceDesign = {
  enabled: true,
  mode: "template",
  preset: "aurora",
  palette: { ...PRESETS[0].palette },
  darkPalette: PRESETS[0].dark ? { ...PRESETS[0].dark } : null,
  background: "aurora",
  font: "system",
  icon: "toolbox",
  logo: null,
  card: false,
  title: "",
  message: "",
  links: [],
  footer: "",
  autoRetry: true,
  retrySeconds: 20,
  language: "auto",
  customCss: "",
  customHtml: "",
};

export const BACKGROUNDS: readonly { id: MaintenanceBackground; label: string }[] = [
  { id: "aurora", label: "Aurora" },
  { id: "gradient", label: "Sfumato" },
  { id: "solid", label: "Tinta unita" },
  { id: "dots", label: "Puntini" },
  { id: "grid", label: "Griglia" },
];

export const FONTS: readonly { id: MaintenanceFont; label: string; stack: string }[] = [
  {
    id: "system",
    label: "Moderno",
    stack: 'ui-sans-serif, system-ui, -apple-system, "Segoe UI", Roboto, "Helvetica Neue", Arial, "Noto Sans", sans-serif',
  },
  {
    id: "rounded",
    label: "Arrotondato",
    stack: 'ui-rounded, "SF Pro Rounded", "Hiragino Maru Gothic ProN", Quicksand, Comfortaa, Manjari, "Arial Rounded MT Bold", Calibri, system-ui, sans-serif',
  },
  {
    id: "serif",
    label: "Classico",
    stack: 'ui-serif, "New York", "Iowan Old Style", "Palatino Linotype", Palatino, Georgia, Cambria, "Times New Roman", serif',
  },
  {
    id: "mono",
    label: "Tecnico",
    stack: 'ui-monospace, "SF Mono", "Cascadia Code", "Segoe UI Mono", "Roboto Mono", Menlo, Consolas, "Liberation Mono", monospace',
  },
];

type Motion = "swing" | "spin" | "float" | "steam" | "flip" | "pulse" | "twinkle";

interface Illustration {
  id: Exclude<MaintenanceIcon, "none">;
  label: string;
  motion: Motion;
  body: string;
}

export const ICONS: readonly Illustration[] = [
  {
    id: "toolbox",
    label: "Attrezzi",
    motion: "swing",
    body: '<g fill="none" stroke="currentColor" stroke-linecap="round" stroke-width="1.5"><rect width="12.051" height="20" x="2" y="18.051" rx="3" transform="rotate(-90 2 18.051)"/><path d="M16.52 6C16.52 6.00944 16.52 5.99056 16.52 6ZM16.52 6C16.52 4.11438 16.52 3.17157 15.9342 2.58579C15.3484 2 14.4056 2 12.52 2H11.4795C9.59387 2 8.65107 2 8.06528 2.58579C7.47949 3.17157 7.47949 4.11438 7.47949 6"/><path d="M2 12C2.81331 12 4.18669 12 5 12"/><path d="M18.7839 12C19.6644 12 21.1196 12 22 12"/><path d="M8.78388 12C11.2342 12 12.5494 12 14.9997 12"/><path d="M8.40549 11H5.37839C5.16941 11 5 11.1694 5 11.3784V13.0141C5 13.1689 5.0942 13.308 5.23786 13.3655L5.7677 13.5774C6.4894 13.8661 7.29449 13.8661 8.01618 13.5774L8.54602 13.3655C8.68968 13.308 8.78388 13.1689 8.78388 13.0141V11.3784C8.78388 11.1694 8.61447 11 8.40549 11Z"/><path d="M18.4055 11H15.3784C15.1694 11 15 11.1694 15 11.3784V13.0141C15 13.1689 15.0942 13.308 15.2379 13.3655L15.7677 13.5774C16.4894 13.8661 17.2945 13.8661 18.0162 13.5774L18.546 13.3655C18.6897 13.308 18.7839 13.1689 18.7839 13.0141V11.3784C18.7839 11.1694 18.6145 11 18.4055 11Z"/></g>',
  },
  {
    id: "gear",
    label: "Ingranaggio",
    motion: "spin",
    body: '<g fill="none" stroke="currentColor" stroke-width="1.5"><circle cx="12" cy="12" r="3"/><path d="M13.7654 2.15224C13.3978 2 12.9319 2 12 2C11.0681 2 10.6022 2 10.2346 2.15224C9.74457 2.35523 9.35522 2.74458 9.15223 3.23463C9.05957 3.45834 9.0233 3.7185 9.00911 4.09799C8.98826 4.65568 8.70226 5.17189 8.21894 5.45093C7.73564 5.72996 7.14559 5.71954 6.65219 5.45876C6.31645 5.2813 6.07301 5.18262 5.83294 5.15102C5.30704 5.08178 4.77518 5.22429 4.35436 5.5472C4.03874 5.78938 3.80577 6.1929 3.33983 6.99993C2.87389 7.80697 2.64092 8.21048 2.58899 8.60491C2.51976 9.1308 2.66227 9.66266 2.98518 10.0835C3.13256 10.2756 3.3397 10.437 3.66119 10.639C4.1338 10.936 4.43789 11.4419 4.43786 12C4.43783 12.5581 4.13375 13.0639 3.66118 13.3608C3.33965 13.5629 3.13248 13.7244 2.98508 13.9165C2.66217 14.3373 2.51966 14.8691 2.5889 15.395C2.64082 15.7894 2.87379 16.193 3.33973 17C3.80568 17.807 4.03865 18.2106 4.35426 18.4527C4.77508 18.7756 5.30694 18.9181 5.83284 18.8489C6.07289 18.8173 6.31632 18.7186 6.65204 18.5412C7.14547 18.2804 7.73556 18.27 8.2189 18.549C8.70224 18.8281 8.98826 19.3443 9.00911 19.9021C9.02331 20.2815 9.05957 20.5417 9.15223 20.7654C9.35522 21.2554 9.74457 21.6448 10.2346 21.8478C10.6022 22 11.0681 22 12 22C12.9319 22 13.3978 22 13.7654 21.8478C14.2554 21.6448 14.6448 21.2554 14.8477 20.7654C14.9404 20.5417 14.9767 20.2815 14.9909 19.902C15.0117 19.3443 15.2977 18.8281 15.781 18.549C16.2643 18.2699 16.8544 18.2804 17.3479 18.5412C17.6836 18.7186 17.927 18.8172 18.167 18.8488C18.6929 18.9181 19.2248 18.7756 19.6456 18.4527C19.9612 18.2105 20.1942 17.807 20.6601 16.9999C21.1261 16.1929 21.3591 15.7894 21.411 15.395C21.4802 14.8691 21.3377 14.3372 21.0148 13.9164C20.8674 13.7243 20.6602 13.5628 20.3387 13.3608C19.8662 13.0639 19.5621 12.558 19.5621 11.9999C19.5621 11.4418 19.8662 10.9361 20.3387 10.6392C20.6603 10.4371 20.8675 10.2757 21.0149 10.0835C21.3378 9.66273 21.4803 9.13087 21.4111 8.60497C21.3592 8.21055 21.1262 7.80703 20.6602 7C20.1943 6.19297 19.9613 5.78945 19.6457 5.54727C19.2249 5.22436 18.693 5.08185 18.1671 5.15109C17.9271 5.18269 17.6837 5.28136 17.3479 5.4588C16.8545 5.71959 16.2644 5.73002 15.7811 5.45096C15.2977 5.17191 15.0117 4.65566 14.9909 4.09794C14.9767 3.71848 14.9404 3.45833 14.8477 3.23463C14.6448 2.74458 14.2554 2.35523 13.7654 2.15224Z"/></g>',
  },
  {
    id: "rocket",
    label: "Razzo",
    motion: "float",
    body: '<path fill="none" stroke="currentColor" stroke-linecap="round" stroke-linejoin="round" stroke-width="1.5" d="M7.86223 10.4352C7.79729 10.5965 7.76482 10.756 7.76482 10.9233C7.76482 11.6203 8.32805 12.1811 9.45453 13.3029L10.6493 14.4926C11.7758 15.6144 12.339 16.1752 13.0389 16.1752C13.1936 16.1752 13.3416 16.1478 13.4904 16.0931C14.0152 15.9 14.551 15.3665 15.4286 14.4926L20.5153 9.42733C21.2479 8.69785 21.6141 8.33311 21.8071 7.86929C22 7.40547 22 6.88965 22 5.85801L22 5.36519C22 3.77882 22 2.98564 21.5051 2.49282C21.0102 2 20.2137 2 18.6206 2H18.1257C17.0897 2 16.5717 2 16.1059 2.19212C15.6401 2.38424 15.2738 2.74898 14.5412 3.47846L9.45453 8.54376C8.59853 9.39616 8.06776 9.92469 7.86223 10.4352ZM13.4904 16.0931L13.7351 16.3374L14.19 16.7358C14.5583 17.1026 14.7425 17.286 14.9015 17.4887C15.0428 17.6687 15.1691 17.8599 15.2792 18.0603C15.4031 18.286 15.4993 18.527 15.6917 19.0091C15.8483 19.4016 16.3687 19.5053 16.6709 19.2043L16.7441 19.1315C17.7186 18.161 18.8887 16.9959 19.1237 16.4335C19.331 15.9376 19.3999 15.4019 19.323 14.8852C19.2358 14.2993 18.8813 13.7526 18.1724 12.6591L17.8191 12.114M7.86223 10.4352L7.7089 10.282L6.87307 9.44972C6.83214 9.40896 6.81167 9.38858 6.79112 9.36866C6.40655 8.99598 5.9542 8.69967 5.45826 8.49558C5.43176 8.48468 5.40486 8.47403 5.35106 8.45274L5.02164 8.32237C4.57537 8.14575 4.45643 7.57194 4.79601 7.2338C5.77061 6.26333 6.94066 5.09822 7.5054 4.86419C8.00342 4.6578 8.54141 4.58913 9.06028 4.66572C9.64866 4.75257 10.1977 5.10552 11.2958 5.81143L11.8432 6.16332M10.0519 13.8977L11.8441 12.1131M5.5482 12.8865L3.85646 14.5762C3.43177 15.0004 2.74321 15.0004 2.31852 14.5762C1.89383 14.152 1.89383 13.4643 2.31852 13.0401L2.47231 12.8865M11.0757 18.4561L9.38395 20.1458C8.95926 20.57 8.95926 21.2577 9.38395 21.6819C9.80864 22.106 10.4972 22.106 10.9219 21.6819L11.0757 21.5283M10.1024 16.6554L8 18.7579M7.32672 13.8831L5.20981 16M6.93603 17.0453L5.22645 18.7173M17.8182 8.54376C17.1583 9.20085 16.0884 9.20085 15.4286 8.54376C14.7687 7.88666 14.7687 6.82131 15.4286 6.16421C16.0884 5.50712 17.1583 5.50712 17.8182 6.16421C18.478 6.82131 18.478 7.88666 17.8182 8.54376Z"/>',
  },
  {
    id: "coffee",
    label: "Pausa caffè",
    motion: "steam",
    body: '<g fill="none" stroke="currentColor" stroke-width="1.5"><path d="M3.28441 11.2661C3.15113 9.26687 3.08449 8.26726 3.67729 7.63363C4.27009 7 5.27191 7 7.27555 7H12.7245C14.7281 7 15.7299 7 16.3227 7.63363C16.9155 8.26726 16.8489 9.26687 16.7156 11.2661L16.3734 16.3991C16.1964 19.054 16.1079 20.3815 15.2429 21.1907C14.3779 22 13.0475 22 10.3867 22H9.61333C6.95253 22 5.62212 22 4.75712 21.1907C3.89211 20.3815 3.80361 19.054 3.62662 16.3991L3.28441 11.2661Z"/><path d="M17 17H18C20.2091 17 22 15.2091 22 13C22 10.7909 20.2091 9 18 9H17"/><path d="M16 18H4"/><path class="steam" stroke-linecap="round" d="M6.05081 5.0614L6.46143 4.48574C6.6882 4.16781 6.61431 3.72623 6.29638 3.49945C5.97845 3.27267 5.90455 2.8311 6.13133 2.51317L6.54195 1.9375M14.0508 5.0614L14.4614 4.48574C14.6882 4.16781 14.6143 3.72623 14.2964 3.49945C13.9784 3.27267 13.9046 2.8311 14.1313 2.51317L14.5419 1.9375M10.0508 5.0614L10.4614 4.48574C10.6882 4.16781 10.6143 3.72623 10.2964 3.49945C9.97845 3.27267 9.90455 2.8311 10.1313 2.51317L10.5419 1.9375"/></g>',
  },
  {
    id: "moon",
    label: "Luna",
    motion: "float",
    body: '<g fill="none" stroke="currentColor"><path d="M19.9 2.30719C19.739 1.8976 19.1615 1.8976 19.0006 2.30719L18.5702 3.40247C18.521 3.52752 18.4224 3.62651 18.2978 3.67583L17.2066 4.1078C16.7985 4.26934 16.7985 4.849 17.2066 5.01054L18.2978 5.44252C18.4224 5.49184 18.521 5.59082 18.5702 5.71587L19.0005 6.81115C19.1615 7.22074 19.739 7.22074 19.9 6.81116L20.3303 5.71587C20.3795 5.59082 20.4781 5.49184 20.6027 5.44252L21.6939 5.01054C22.102 4.849 22.102 4.26934 21.6939 4.1078L20.6027 3.67583C20.4781 3.62651 20.3795 3.52752 20.3303 3.40247L19.9 2.30719Z"/><path d="M16.0326 8.12967C15.8717 7.72009 15.2941 7.72009 15.1332 8.12967L14.9763 8.52902C14.9271 8.65407 14.8285 8.75305 14.7039 8.80237L14.3061 8.95987C13.898 9.12141 13.898 9.70107 14.3061 9.86261L14.7039 10.0201C14.8285 10.0694 14.9271 10.1684 14.9763 10.2935L15.1332 10.6928C15.2941 11.1024 15.8717 11.1024 16.0326 10.6928L16.1895 10.2935C16.2387 10.1684 16.3373 10.0694 16.4619 10.0201L16.8598 9.86261C17.2678 9.70107 17.2678 9.12141 16.8598 8.95987L16.4619 8.80237C16.3373 8.75305 16.2387 8.65407 16.1895 8.52902L16.0326 8.12967Z"/><path stroke-linejoin="round" stroke-width="1.5" d="M12 22C17.5228 22 22 17.5228 22 12C22 11.5373 21.3065 11.4608 21.0672 11.8568C19.9289 13.7406 17.8615 15 15.5 15C11.9101 15 9 12.0899 9 8.5C9 6.13845 10.2594 4.07105 12.1432 2.93276C12.5392 2.69347 12.4627 2 12 2C6.47715 2 2 6.47715 2 12C2 17.5228 6.47715 22 12 22Z"/></g>',
  },
  {
    id: "hourglass",
    label: "Clessidra",
    motion: "flip",
    body: '<g fill="none" stroke="currentColor" stroke-width="1.5"><path d="M12 12L9.0423 14.9289C6.11981 17.823 4.65857 19.27 5.06765 20.5185C5.10282 20.6258 5.14649 20.7302 5.19825 20.8307C5.80046 22 7.86697 22 12 22C16.133 22 18.1995 22 18.8017 20.8307C18.8535 20.7302 18.8972 20.6258 18.9323 20.5185C19.3414 19.27 17.8802 17.823 14.9577 14.9289L12 12ZM12 12L14.9577 9.07107C17.8802 6.177 19.3414 4.72997 18.9323 3.48149C18.8972 3.37417 18.8535 3.26977 18.8017 3.16926C18.1995 2 16.133 2 12 2C7.86697 2 5.80046 2 5.19825 3.16926C5.14649 3.26977 5.10282 3.37417 5.06765 3.48149C4.65857 4.72997 6.11981 6.177 9.0423 9.07107L12 12Z"/><path stroke-linecap="round" d="M10 5.5H14"/><path stroke-linecap="round" d="M10 18.5H14"/></g>',
  },
  {
    id: "plug",
    label: "Spina staccata",
    motion: "pulse",
    body: '<g fill="none" stroke="currentColor" stroke-width="1.5"><path stroke-linecap="round" d="M12 15.1082V20.1498C12 21.2635 11.0955 22.1875 10.0128 21.9673C5.44193 21.0381 2 16.9659 2 12.0832C2 6.51441 6.47715 2 12 2C17.5228 2 22 6.51441 22 12.0832C22 16.0743 19.7003 19.5239 16.3641 21.1581"/><path stroke-linejoin="round" d="M9 11.8C9 11.3582 9.35817 11 9.8 11H14.2C14.6418 11 15 11.3582 15 11.8V12C15 13.6569 13.6569 15 12 15C10.3431 15 9 13.6569 9 12V11.8Z"/><path stroke-linecap="round" d="M13.5 11V9"/><path stroke-linecap="round" d="M10.5 11V9"/></g>',
  },
  {
    id: "roller",
    label: "Rullo",
    motion: "swing",
    body: '<path fill="none" stroke="currentColor" stroke-linecap="round" stroke-width="1.5" d="M6 4.5C6 3.56538 6 3.09808 6.20096 2.75C6.33261 2.52197 6.52197 2.33261 6.75 2.20096C7.09808 2 7.56538 2 8.5 2H15.5C16.4346 2 16.9019 2 17.25 2.20096C17.478 2.33261 17.6674 2.52197 17.799 2.75C18 3.09808 18 3.56538 18 4.5M6 4.5C6 5.43462 6 5.90192 6.20096 6.25C6.33261 6.47803 6.52197 6.66739 6.75 6.79904C7.09808 7 7.56538 7 8.5 7H15.5C16.4346 7 16.9019 7 17.25 6.79904C17.478 6.66739 17.6674 6.47803 17.799 6.25C18 5.90192 18 5.43462 18 4.5M6 4.5H5.5M18 4.5H19.0449C19.9347 4.5 20.3795 4.5 20.7327 4.63903C21.249 4.84232 21.6577 5.25099 21.861 5.76733C22 6.12047 22 6.56535 22 7.4551C22 8.232 22 8.62044 21.8858 8.94369C21.719 9.41611 21.3809 9.8087 20.9384 10.0438C20.6357 10.2046 20.2516 10.2623 19.4833 10.3775L15.4066 10.989C13.7816 11.2328 12.969 11.3546 12.4845 11.9173C12.1033 12.3599 12.022 12.9628 12.0047 14H12M12 14C12.9428 14 13.4142 14 13.7071 14.2929C14 14.5858 14 15.0572 14 16V20C14 20.9428 14 21.4142 13.7071 21.7071C13.4142 22 12.9428 22 12 22C11.0572 22 10.5858 22 10.2929 21.7071C10 21.4142 10 20.9428 10 20V16C10 15.0572 10 14.5858 10.2929 14.2929C10.5858 14 11.0572 14 12 14Z"/>',
  },
  {
    id: "sparkles",
    label: "Novità in arrivo",
    motion: "twinkle",
    body: '<g fill="none" stroke="currentColor" stroke-width="1.5"><path d="M8.03339 3.65784C8.37932 2.78072 9.62068 2.78072 9.96661 3.65785L11.0386 6.37599C11.1442 6.64378 11.3562 6.85576 11.624 6.96137L14.3422 8.03339C15.2193 8.37932 15.2193 9.62068 14.3422 9.96661L11.624 11.0386C11.3562 11.1442 11.1442 11.3562 11.0386 11.624L9.96661 14.3422C9.62067 15.2193 8.37932 15.2193 8.03339 14.3422L6.96137 11.624C6.85575 11.3562 6.64378 11.1442 6.37599 11.0386L3.65784 9.96661C2.78072 9.62067 2.78072 8.37932 3.65785 8.03339L6.37599 6.96137C6.64378 6.85575 6.85576 6.64378 6.96137 6.37599L8.03339 3.65784Z"/><path d="M16.4885 13.3481C16.6715 12.884 17.3285 12.884 17.5115 13.3481L18.3121 15.3781C18.368 15.5198 18.4802 15.632 18.6219 15.6879L20.6519 16.4885C21.116 16.6715 21.116 17.3285 20.6519 17.5115L18.6219 18.3121C18.4802 18.368 18.368 18.4802 18.3121 18.6219L17.5115 20.6519C17.3285 21.116 16.6715 21.116 16.4885 20.6519L15.6879 18.6219C15.632 18.4802 15.5198 18.368 15.3781 18.3121L13.3481 17.5115C12.884 17.3285 12.884 16.6715 13.3481 16.4885L15.3781 15.6879C15.5198 15.632 15.632 15.5198 15.6879 15.3781L16.4885 13.3481Z"/></g>',
  },
  {
    id: "cloud",
    label: "Nuvola",
    motion: "pulse",
    body: '<g fill="none" stroke="currentColor" stroke-linecap="round" stroke-width="1.5"><path d="M8.66667 11.2426C8.20528 10.9374 7.68059 10.7184 7.11616 10.6089C6.8475 10.5567 6.56983 10.5294 6.28571 10.5294C3.91878 10.5294 2 12.4256 2 14.7647C2 17.1038 3.91878 19 6.28571 19M14.381 8.02721C14.9767 7.81911 15.6178 7.70588 16.2857 7.70588C16.9404 7.70588 17.5693 7.81468 18.1551 8.01498M7.11616 10.6089C6.88706 9.9978 6.7619 9.33687 6.7619 8.64706C6.7619 5.52827 9.32028 3 12.4762 3C15.4159 3 17.8371 5.19371 18.1551 8.01498M18.1551 8.01498C20.393 8.78024 22 10.8811 22 13.3529C22 16.0599 20.0726 18.3221 17.5 18.8722"/><path d="M13.5 17.5L12 19M12 19L10.5 20.5M12 19L10.5 17.5M12 19L13.5 20.5"/></g>',
  },
];

export const MODES: readonly MaintenanceMode[] = ["template", "html"];
export const LANGUAGES: readonly MaintenanceLanguage[] = ["auto", "it", "en"];
export const ICON_IDS: readonly MaintenanceIcon[] = [...ICONS.map((icon) => icon.id), "none"];

export function iconSvg(id: MaintenanceIcon): string {
  const icon = ICONS.find((entry) => entry.id === id);
  return icon ? `<svg viewBox="0 0 24 24" aria-hidden="true" focusable="false">${icon.body}</svg>` : "";
}

// --- Words ---------------------------------------------------------------------------

/**
 * The page's own words, in both languages. `auto` ships both and the page
 * picks one in the visitor's browser; the owner's own title and message stay
 * as typed whatever the language.
 */
export const STRINGS = {
  it: {
    title: "Torniamo subito",
    downMessage: "Il sito non risponde in questo momento. Stiamo già lavorando per rimetterlo in piedi: riprova tra qualche minuto.",
    forcedMessage: "Stiamo facendo un po' di manutenzione per migliorare il sito. Torniamo online a breve: grazie della pazienza.",
    note: "Aggiornamento",
    eta: "Rientro previsto",
    etaAt: "alle {t}",
    etaOn: "{d} alle {t}",
    etaIn: "tra {d}",
    etaSoon: "a momenti",
    days: "g",
    auto: "La pagina si ricarica da sola appena il sito torna.",
    next: "Nuovo controllo tra {s} s",
    retry: "Riprova ora",
    checking: "Controllo in corso…",
    still: "Non ancora: riprovo tra poco.",
    back: "È tornato! Ricarico la pagina…",
    offline: "Sembra che tu sia offline: controlla la connessione.",
  },
  en: {
    title: "We'll be right back",
    downMessage: "The site isn't responding right now. We're already working on it, so please try again in a few minutes.",
    forcedMessage: "We're doing some maintenance to make the site better. We'll be back online shortly. Thanks for your patience.",
    note: "Update",
    eta: "Expected back",
    etaAt: "at {t}",
    etaOn: "{d} at {t}",
    etaIn: "in {d}",
    etaSoon: "any moment now",
    days: "d",
    auto: "This page reloads by itself as soon as the site is back.",
    next: "Checking again in {s}s",
    retry: "Try again now",
    checking: "Checking…",
    still: "Not yet, trying again shortly.",
    back: "It's back! Reloading…",
    offline: "You seem to be offline: check your connection.",
  },
} as const;

export type PageStrings = Record<keyof (typeof STRINGS)["it"], string>;

/**
 * The page of an app that sleeps and is waking up (lib/sleep.ts): the
 * panel serves it, in the project's design, while the app starts again.
 * Whatever the owner wrote for an outage would be wrong here, so these words
 * stand in for it.
 */
export const WAKE_STRINGS = {
  it: {
    title: "Sto svegliando l'app…",
    message: "Il sito si era messo in pausa per risparmiare risorse. Riparte in pochi secondi: la pagina si ricarica da sola.",
    auto: "La pagina si ricarica da sola appena l'app è pronta.",
  },
  en: {
    title: "Waking the app up…",
    message: "The site was paused to save resources. It will be back in a few seconds, and this page reloads by itself.",
    auto: "This page reloads by itself as soon as the app is ready.",
  },
} as const;

/** How often the waking page asks whether the app is up, whatever the design says. */
export const WAKE_RETRY_SECONDS = 3;

/** The page's words with the waking ones in place of the outage's: the same keys, so the page's script needs no change. */
const WAKE_PAGE_STRINGS: Record<"it" | "en", PageStrings> = {
  it: { ...STRINGS.it, title: WAKE_STRINGS.it.title, downMessage: WAKE_STRINGS.it.message, auto: WAKE_STRINGS.it.auto },
  en: { ...STRINGS.en, title: WAKE_STRINGS.en.title, downMessage: WAKE_STRINGS.en.message, auto: WAKE_STRINGS.en.auto },
};

/** The language the page is first rendered in: `auto` starts in Italian and switches in the browser. */
export function staticLanguage(language: MaintenanceLanguage): "it" | "en" {
  return language === "en" ? "en" : "it";
}

// --- Colours -------------------------------------------------------------------------

/** `#abc` and `#AABBCC` become `#aabbcc`; anything else is null. */
export function normalizeHex(value: unknown): string | null {
  if (typeof value !== "string") return null;
  let hex = value.trim().toLowerCase();
  if (/^#[0-9a-f]{3}$/.test(hex)) hex = `#${[...hex.slice(1)].map((c) => c + c).join("")}`;
  return /^#[0-9a-f]{6}$/.test(hex) ? hex : null;
}

function channels(hex: string): [number, number, number] {
  const value = Number.parseInt(hex.slice(1), 16);
  return [(value >> 16) & 255, (value >> 8) & 255, value & 255];
}

function toHex(rgb: readonly number[]): string {
  return `#${rgb.map((c) => Math.max(0, Math.min(255, Math.round(c))).toString(16).padStart(2, "0")).join("")}`;
}

/** `a` moved towards `b` by `t` (0 is `a`, 1 is `b`). */
export function mixColors(a: string, b: string, t: number): string {
  const x = channels(a);
  const y = channels(b);
  return toHex(x.map((c, i) => c + (y[i] - c) * t));
}

/** WCAG relative luminance. */
export function luminance(hex: string): number {
  const [r, g, b] = channels(hex).map((c) => {
    const s = c / 255;
    return s <= 0.03928 ? s / 12.92 : ((s + 0.055) / 1.055) ** 2.4;
  });
  return 0.2126 * r + 0.7152 * g + 0.0722 * b;
}

/** WCAG contrast ratio, from 1 to 21. */
export function contrastRatio(a: string, b: string): number {
  const [hi, lo] = [luminance(a), luminance(b)].sort((x, y) => y - x);
  return (hi + 0.05) / (lo + 0.05);
}

/** The text that reads best on `background`: near-white or near-black. */
export function readableOn(background: string): string {
  return contrastRatio("#ffffff", background) >= contrastRatio("#111114", background) ? "#ffffff" : "#111114";
}

/** The same colour with its hue turned by `degrees`: the aurora's other two lights. */
export function rotateHue(hex: string, degrees: number): string {
  const [r, g, b] = channels(hex).map((c) => c / 255);
  const max = Math.max(r, g, b);
  const min = Math.min(r, g, b);
  const l = (max + min) / 2;
  if (max === min) return hex;
  const d = max - min;
  const s = l > 0.5 ? d / (2 - max - min) : d / (max + min);
  let h = max === r ? (g - b) / d + (g < b ? 6 : 0) : max === g ? (b - r) / d + 2 : (r - g) / d + 4;
  h = (((h * 60 + degrees) % 360) + 360) % 360;
  const q = l < 0.5 ? l * (1 + s) : l + s - l * s;
  const p = 2 * l - q;
  const hue = (t: number) => {
    const k = ((t % 1) + 1) % 1;
    if (k < 1 / 6) return p + (q - p) * 6 * k;
    if (k < 1 / 2) return q;
    if (k < 2 / 3) return p + (q - p) * (2 / 3 - k) * 6;
    return p;
  };
  const hn = h / 360;
  return toHex([hue(hn + 1 / 3), hue(hn), hue(hn - 1 / 3)].map((c) => c * 255));
}

export function isDarkColor(hex: string): boolean {
  return luminance(hex) < 0.18;
}

/** What reads badly in a palette, in words for the settings page. Empty when all is well. */
export function paletteProblems(palette: MaintenancePalette): string[] {
  const problems: string[] = [];
  const text = contrastRatio(palette.text, palette.background);
  if (text < 4.5) problems.push(`Il testo si legge poco sullo sfondo (contrasto ${text.toFixed(1)}:1, ne serve almeno 4.5:1).`);
  if (contrastRatio(palette.accent, palette.background) < 1.6) {
    problems.push("Il colore principale si distingue appena dallo sfondo: pulsanti e illustrazione quasi spariscono.");
  }
  return problems;
}

interface Tokens {
  bg: string;
  text: string;
  muted: string;
  accent: string;
  onAccent: string;
  surface: string;
  border: string;
  soft: string;
  tint: string;
  line: string;
  glow1: string;
  glow2: string;
  glow3: string;
  dark: boolean;
}

function tokensOf(palette: MaintenancePalette): Tokens {
  const dark = isDarkColor(palette.background);
  return {
    bg: palette.background,
    text: palette.text,
    muted: mixColors(palette.text, palette.background, 0.36),
    accent: palette.accent,
    onAccent: readableOn(palette.accent),
    surface: dark ? mixColors(palette.background, "#ffffff", 0.05) : mixColors(palette.background, "#ffffff", 0.72),
    border: mixColors(palette.background, palette.text, dark ? 0.16 : 0.11),
    soft: mixColors(palette.background, palette.accent, dark ? 0.18 : 0.12),
    tint: mixColors(palette.background, palette.accent, dark ? 0.16 : 0.11),
    line: mixColors(palette.background, palette.text, dark ? 0.14 : 0.1),
    // Eight-digit hex: the aurora's lights are see-through.
    glow1: `${palette.accent}${dark ? "66" : "55"}`,
    glow2: `${rotateHue(palette.accent, 48)}${dark ? "55" : "48"}`,
    glow3: `${rotateHue(palette.accent, -56)}${dark ? "4d" : "40"}`,
    dark,
  };
}

function cssVars(t: Tokens): string {
  return [
    `--bg:${t.bg}`,
    `--text:${t.text}`,
    `--muted:${t.muted}`,
    `--accent:${t.accent}`,
    `--on-accent:${t.onAccent}`,
    `--surface:${t.surface}`,
    `--border:${t.border}`,
    `--soft:${t.soft}`,
    `--tint:${t.tint}`,
    `--line:${t.line}`,
    `--glow1:${t.glow1}`,
    `--glow2:${t.glow2}`,
    `--glow3:${t.glow3}`,
    `--ring:${t.accent}55`,
    `color-scheme:${t.dark ? "dark" : "light"}`,
  ].join(";");
}

// --- Reading what is stored, tolerantly ----------------------------------------------

function text(value: unknown, max: number, multiline = false): string {
  if (typeof value !== "string") return "";
  // Control characters out, except the line breaks a message may keep.
  const cleaned = multiline
    ? value.replace(/\r\n?/g, "\n").replace(/[\u0000-\u0008\u000b-\u001f\u007f]/g, "")
    : value.replace(/[\u0000-\u001f\u007f]/g, " ");
  return cleaned.slice(0, max);
}

function palette(value: unknown, fallback: MaintenancePalette): MaintenancePalette {
  const v = (value && typeof value === "object" ? value : {}) as Record<string, unknown>;
  return {
    background: normalizeHex(v.background) ?? fallback.background,
    text: normalizeHex(v.text) ?? fallback.text,
    accent: normalizeHex(v.accent) ?? fallback.accent,
  };
}

/** `data:image/png;base64,…` and its siblings; SVG too, which an `<img>` never runs. */
const LOGO_PATTERN = /^data:image\/(?:png|jpeg|webp|gif|svg\+xml);base64,[A-Za-z0-9+/]+={0,2}$/;

export function isValidLogo(value: unknown): value is string {
  return typeof value === "string" && value.length <= LOGO_MAX && LOGO_PATTERN.test(value);
}

/**
 * What a link may point at: the web, an address to write to, a number to call.
 * Never `javascript:` or `data:` — the page is on the owner's domain.
 */
export function safeLinkUrl(value: unknown): string | null {
  if (typeof value !== "string") return null;
  const url = value.trim();
  if (!url || url.length > LINK_URL_MAX || /[\s<>"'`\\]/.test(url)) return null;
  if (/^mailto:[^@/]+@[^@/]+\.[^@/]+$/i.test(url)) return url;
  if (/^tel:\+?[0-9().-]{3,32}$/i.test(url)) return url;
  if (!/^https?:\/\//i.test(url)) return null;
  try {
    const parsed = new URL(url);
    return parsed.hostname ? url : null;
  } catch {
    return null;
  }
}

/**
 * What someone typed in the link box, made into a link: an address becomes
 * `mailto:`, a phone number `tel:`, a bare name `https://`. Null when it is
 * none of those.
 */
export function linkFromInput(input: string): string | null {
  const value = input.trim();
  if (!value) return null;
  if (safeLinkUrl(value)) return value;
  if (/^[^@\s/]+@[^@\s/]+\.[^@\s/]+$/.test(value)) return safeLinkUrl(`mailto:${value}`);
  if (/^\+?[0-9][0-9 ().-]{4,30}$/.test(value)) return safeLinkUrl(`tel:${value.replace(/[ ]/g, "")}`);
  if (/^[a-z0-9.-]+\.[a-z]{2,}(?:[/?#].*)?$/i.test(value)) return safeLinkUrl(`https://${value}`);
  return null;
}

function links(value: unknown): MaintenanceLink[] {
  if (!Array.isArray(value)) return [];
  const out: MaintenanceLink[] = [];
  for (const entry of value) {
    if (!entry || typeof entry !== "object") continue;
    const e = entry as Record<string, unknown>;
    const url = safeLinkUrl(e.url);
    const label = text(e.label, LINK_LABEL_MAX).trim();
    if (url && label) out.push({ label, url });
    if (out.length === LINKS_MAX) break;
  }
  return out;
}

function pick<T extends string>(value: unknown, allowed: readonly T[], fallback: T): T {
  return allowed.includes(value as T) ? (value as T) : fallback;
}

/**
 * Any value into a design, field by field: what this version cannot read
 * falls back to the default for that field, never to no page at all. Used for
 * what is stored and for the preview of what is being typed.
 */
export function normalizeDesign(value: unknown): MaintenanceDesign {
  const v = (value && typeof value === "object" ? value : {}) as Record<string, unknown>;
  const retry = typeof v.retrySeconds === "number" && Number.isFinite(v.retrySeconds) ? Math.round(v.retrySeconds) : DEFAULT_DESIGN.retrySeconds;
  return {
    enabled: typeof v.enabled === "boolean" ? v.enabled : DEFAULT_DESIGN.enabled,
    mode: pick(v.mode, MODES, DEFAULT_DESIGN.mode),
    preset: typeof v.preset === "string" && /^[a-z0-9-]{1,32}$/.test(v.preset) ? v.preset : DEFAULT_DESIGN.preset,
    palette: palette(v.palette, DEFAULT_DESIGN.palette),
    darkPalette: v.darkPalette === null ? null : v.darkPalette === undefined ? DEFAULT_DESIGN.darkPalette : palette(v.darkPalette, DEFAULT_DESIGN.darkPalette ?? DEFAULT_DESIGN.palette),
    background: pick(v.background, BACKGROUNDS.map((b) => b.id), DEFAULT_DESIGN.background),
    font: pick(v.font, FONTS.map((f) => f.id), DEFAULT_DESIGN.font),
    icon: pick(v.icon, ICON_IDS, DEFAULT_DESIGN.icon),
    logo: isValidLogo(v.logo) ? v.logo : null,
    card: typeof v.card === "boolean" ? v.card : DEFAULT_DESIGN.card,
    title: text(v.title, TITLE_MAX),
    message: text(v.message, MESSAGE_MAX, true),
    links: links(v.links),
    footer: text(v.footer, FOOTER_MAX),
    autoRetry: typeof v.autoRetry === "boolean" ? v.autoRetry : DEFAULT_DESIGN.autoRetry,
    retrySeconds: Math.min(RETRY_MAX, Math.max(RETRY_MIN, retry)),
    language: pick(v.language, LANGUAGES, DEFAULT_DESIGN.language),
    customCss: typeof v.customCss === "string" ? v.customCss.slice(0, CSS_MAX) : "",
    customHtml: typeof v.customHtml === "string" ? v.customHtml.slice(0, HTML_MAX) : "",
  };
}

/** The stored column: NULL, or JSON a newer or older version wrote. */
export function parseDesign(raw: string | null | undefined): MaintenanceDesign {
  if (!raw) return normalizeDesign({});
  try {
    return normalizeDesign(JSON.parse(raw));
  } catch {
    return normalizeDesign({});
  }
}

/** A planned maintenance's expected end, if it is a date at all. */
export function normalizeUntil(value: unknown): string | null {
  if (typeof value !== "string" || !value.trim()) return null;
  const time = Date.parse(value);
  return Number.isNaN(time) ? null : new Date(time).toISOString();
}

/** Whether the custom page is the one served: chosen, and not left empty. */
export function servesCustomHtml(design: MaintenanceDesign): boolean {
  return design.mode === "html" && design.customHtml.trim().length > 0;
}

// --- The page ------------------------------------------------------------------------

function esc(value: string): string {
  return value.replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c] as string);
}

/** Blank lines part paragraphs, single ones break the line. */
function paragraphs(value: string): string {
  return value
    .split(/\n{2,}/)
    .map((block) => block.trim())
    .filter(Boolean)
    .map((block) => `<p>${block.split("\n").map(esc).join("<br>")}</p>`)
    .join("");
}

/** A style the owner typed, kept inside its own element whatever it says. */
function styleSafe(css: string): string {
  return css.replace(/<\/?(style|script)/gi, (match) => match.replace("<", "\\3c "));
}

/** JSON inside a script element: nothing in it can end the element or a line. */
function scriptJson(value: unknown): string {
  return JSON.stringify(value)
    .replace(/</g, "\\u003c")
    .replace(new RegExp(String.fromCharCode(0x2028), "g"), "\\u2028")
    .replace(new RegExp(String.fromCharCode(0x2029), "g"), "\\u2029");
}

const BACKGROUND_LAYER: Record<MaintenanceBackground, string> = {
  aurora: '<div class="bg aurora" aria-hidden="true"><i></i><i></i><i></i></div>',
  gradient: '<div class="bg gradient" aria-hidden="true"></div>',
  solid: "",
  dots: '<div class="bg dots" aria-hidden="true"></div>',
  grid: '<div class="bg grid" aria-hidden="true"></div>',
};

const BASE_CSS = `*,*::before,*::after{box-sizing:border-box}
html{-webkit-text-size-adjust:100%;text-size-adjust:100%}
body{margin:0;min-height:100vh;min-height:100dvh;display:flex;flex-direction:column;background:var(--bg);color:var(--text);font-family:var(--font);line-height:1.55;-webkit-font-smoothing:antialiased;-moz-osx-font-smoothing:grayscale;text-rendering:optimizeLegibility}
.bg{position:fixed;inset:0;z-index:0;pointer-events:none;overflow:hidden}
.aurora i{position:absolute;border-radius:50%;filter:blur(64px);will-change:transform;animation:drift 28s ease-in-out infinite alternate}
.aurora i:nth-child(1){width:64vmax;height:64vmax;top:-30vmax;left:-20vmax;background:radial-gradient(circle,var(--glow1) 0%,transparent 65%)}
.aurora i:nth-child(2){width:58vmax;height:58vmax;bottom:-30vmax;right:-22vmax;background:radial-gradient(circle,var(--glow2) 0%,transparent 65%);animation-duration:34s;animation-delay:-9s}
.aurora i:nth-child(3){width:44vmax;height:44vmax;top:32%;left:42%;background:radial-gradient(circle,var(--glow3) 0%,transparent 65%);animation-duration:40s;animation-delay:-18s}
.gradient{background:linear-gradient(160deg,var(--bg) 8%,var(--tint) 100%)}
.dots{background-image:radial-gradient(var(--line) 1.3px,transparent 1.5px);background-size:22px 22px;-webkit-mask-image:radial-gradient(ellipse 72% 62% at 50% 46%,#000 25%,transparent 100%);mask-image:radial-gradient(ellipse 72% 62% at 50% 46%,#000 25%,transparent 100%)}
.grid{background-image:linear-gradient(var(--line) 1px,transparent 1px),linear-gradient(90deg,var(--line) 1px,transparent 1px);background-size:46px 46px;background-position:center;-webkit-mask-image:radial-gradient(ellipse 70% 60% at 50% 46%,#000 20%,transparent 100%);mask-image:radial-gradient(ellipse 70% 60% at 50% 46%,#000 20%,transparent 100%)}
main{position:relative;z-index:1;flex:1;display:flex;align-items:center;justify-content:center;padding:max(32px,env(safe-area-inset-top)) max(20px,env(safe-area-inset-right)) 32px max(20px,env(safe-area-inset-left))}
.box{width:100%;max-width:580px;text-align:center;animation:rise .8s cubic-bezier(.16,1,.3,1) both}
.card .box{max-width:600px;background:var(--surface);border:1px solid var(--border);border-radius:28px;padding:48px 40px;box-shadow:0 1px 2px rgba(0,0,0,.05),0 30px 70px -30px rgba(0,0,0,.35)}
.logo{display:block;max-width:220px;max-height:56px;width:auto;height:auto;margin:0 auto 32px;object-fit:contain}
.art{width:104px;height:104px;margin:0 auto 28px;display:grid;place-items:center;border-radius:32px;background:var(--soft);color:var(--accent);box-shadow:inset 0 0 0 1px var(--border)}
.art svg{width:58px;height:58px;overflow:visible}
h1{margin:0 0 14px;font-size:clamp(30px,6vw,46px);line-height:1.1;letter-spacing:-.025em;font-weight:750;text-wrap:balance}
.msg{margin:0 auto;max-width:44ch;color:var(--muted);font-size:clamp(16px,2.6vw,18.5px);text-wrap:pretty}
.msg p{margin:0 0 .75em}.msg p:last-child{margin-bottom:0}
.note{margin:26px auto 0;max-width:46ch;padding:14px 18px;border-radius:16px;background:var(--soft);text-align:left;font-size:15.5px;line-height:1.5}
.note p{margin:0}.note p+p{margin-top:.6em}
.note strong{display:block;margin-bottom:4px;font-size:12px;font-weight:700;letter-spacing:.08em;text-transform:uppercase;color:var(--accent)}
.eta{display:inline-flex;align-items:center;gap:10px;max-width:100%;margin-top:24px;padding:9px 16px;border-radius:999px;border:1px solid var(--border);background:var(--surface);font-size:14.5px}
.eta .dot{width:8px;height:8px;border-radius:50%;background:var(--accent);animation:pulse 2.2s ease-out infinite}
.eta b{font-weight:650;white-space:nowrap}
#rp-left{white-space:nowrap}
.links{display:flex;flex-wrap:wrap;justify-content:center;gap:10px;margin-top:30px}
.btn{display:inline-flex;align-items:center;justify-content:center;gap:8px;min-height:46px;padding:0 22px;border-radius:14px;border:1px solid var(--border);background:transparent;color:var(--text);font:inherit;font-size:15.5px;font-weight:600;text-decoration:none;cursor:pointer;transition:transform .15s ease,border-color .15s ease,background-color .15s ease,opacity .15s ease}
.btn:hover{border-color:var(--accent)}
.btn:active{transform:scale(.97)}
.btn:focus-visible{outline:none;box-shadow:0 0 0 4px var(--ring)}
.btn.primary{background:var(--accent);border-color:var(--accent);color:var(--on-accent)}
.btn.primary:hover{opacity:.92}
.retry{display:flex;flex-direction:column;align-items:center;gap:12px;margin-top:34px;color:var(--muted);font-size:14px}
.retry p{margin:0}
.meter{width:180px;height:4px;border-radius:4px;background:var(--border);overflow:hidden}
.meter i{display:block;height:100%;width:100%;border-radius:4px;background:var(--accent);transform:scaleX(0);transform-origin:left center}
.retry .btn{min-height:40px;padding:0 16px;font-size:14px;border-radius:12px}
.status{min-height:1.5em}
footer{position:relative;z-index:1;padding:0 20px max(22px,env(safe-area-inset-bottom));text-align:center;font-size:13px;color:var(--muted)}
@keyframes rise{from{opacity:0;transform:translateY(14px)}to{opacity:1;transform:none}}
@keyframes drift{0%{transform:translate3d(0,0,0) scale(1)}50%{transform:translate3d(7vmax,5vmax,0) scale(1.1)}100%{transform:translate3d(-5vmax,7vmax,0) scale(.95)}}
@keyframes pulse{0%{box-shadow:0 0 0 0 var(--ring)}70%{box-shadow:0 0 0 9px transparent}100%{box-shadow:0 0 0 0 transparent}}
@keyframes spin{to{transform:rotate(360deg)}}
@keyframes float{0%,100%{transform:translateY(3px)}50%{transform:translateY(-5px)}}
@keyframes swing{0%,100%{transform:rotate(-7deg)}50%{transform:rotate(7deg)}}
@keyframes flip{0%,42%{transform:rotate(0)}50%,92%{transform:rotate(180deg)}100%{transform:rotate(360deg)}}
@keyframes fade{0%,100%{opacity:.5}50%{opacity:1}}
@keyframes twinkle{0%,100%{transform:scale(.92);opacity:.75}50%{transform:scale(1.06);opacity:1}}
@keyframes steam{0%{opacity:0;transform:translateY(1.5px)}35%{opacity:1}100%{opacity:0;transform:translateY(-2.5px)}}
.m-spin svg{animation:spin 14s linear infinite}
.m-float svg{animation:float 4.2s ease-in-out infinite}
.m-swing svg{animation:swing 3.6s ease-in-out infinite;transform-origin:50% 30%}
.m-flip svg{animation:flip 6s cubic-bezier(.65,0,.35,1) infinite}
.m-pulse svg{animation:fade 2.8s ease-in-out infinite}
.m-twinkle svg{animation:twinkle 3s ease-in-out infinite}
.m-steam .steam{animation:steam 2.6s ease-in-out infinite}
@media (max-width:520px){.card .box{padding:34px 22px;border-radius:22px}.eta{border-radius:18px;text-align:left}.art{width:88px;height:88px;border-radius:26px;margin-bottom:24px}.art svg{width:48px;height:48px}.links .btn{flex:1 1 100%}}
@media (prefers-reduced-motion:reduce){*,*::before,*::after{animation:none!important;transition:none!important}.meter{display:none}}`;

/** The page's behaviour, the same for every project: the countdown, the language and the check. */
const SCRIPT = `(function(){
var C=JSON.parse(document.getElementById("rp-config").textContent);
var nav=(navigator.languages&&navigator.languages[0])||navigator.language||"it";
var lang=C.lang==="auto"?(String(nav).toLowerCase().indexOf("it")===0?"it":"en"):C.lang;
var S=C.strings[lang]||C.strings.it;
document.documentElement.lang=lang;
var nodes=document.querySelectorAll("[data-t]");
for(var i=0;i<nodes.length;i++){var key=nodes[i].getAttribute("data-t");if(S[key])nodes[i].textContent=S[key];}
if(C.defaultTitle)document.title=S.title;
function fill(s,k,v){return s.split("{"+k+"}").join(v);}
var eta=document.getElementById("rp-eta");
if(eta&&C.until){var end=new Date(C.until);
var when=document.getElementById("rp-when"),left=document.getElementById("rp-left");
var draw=function(){var now=new Date();var t;try{t=new Intl.DateTimeFormat(lang,{hour:"2-digit",minute:"2-digit"}).format(end);}catch(e){t=end.toTimeString().slice(0,5);}
if(end.toDateString()===now.toDateString()){when.textContent=fill(S.etaAt,"t",t);}else{var d;try{d=new Intl.DateTimeFormat(lang,{weekday:"long",day:"numeric",month:"long"}).format(end);}catch(e){d=end.toDateString();}when.textContent=fill(fill(S.etaOn,"d",d),"t",t);}
var m=Math.round((end-now)/60000);if(m<1){left.textContent=" · "+S.etaSoon;return;}
var dd=Math.floor(m/1440),h=Math.floor((m%1440)/60),mm=m%60,parts=[];if(dd)parts.push(dd+" "+S.days);if(h)parts.push(h+" h");if(!dd&&mm)parts.push(mm+" min");left.textContent=" · "+fill(S.etaIn,"d",parts.join(" "));};
draw();setInterval(draw,30000);}
if(!C.retry)return;
var status=document.getElementById("rp-status"),next=document.getElementById("rp-next"),bar=document.getElementById("rp-bar"),button=document.getElementById("rp-retry");
var timer=0,ticker=0,deadline=0,busy=false,waiting=false;
function say(s){status.textContent=s;}
function tick(){var s=Math.max(0,Math.ceil((deadline-Date.now())/1000));next.textContent=fill(S.next,"s",String(s));}
function schedule(){clearTimeout(timer);clearInterval(ticker);var ms=C.retry*1000*(0.85+Math.random()*0.3);deadline=Date.now()+ms;tick();ticker=setInterval(tick,1000);
if(bar){bar.style.transition="none";bar.style.transform="scaleX(0)";void bar.offsetWidth;bar.style.transition="transform "+ms+"ms linear";bar.style.transform="scaleX(1)";}
timer=setTimeout(check,ms);}
function back(){say(S.back);setTimeout(function(){location.reload();},700);}
function check(){if(busy)return;if(document.hidden){waiting=true;return;}
if(C.preview){say(S.still);schedule();return;}
if(navigator.onLine===false){say(S.offline);schedule();return;}
busy=true;say(S.checking);
fetch(location.href,{method:"HEAD",cache:"no-store",credentials:"same-origin",redirect:"manual"}).then(function(r){busy=false;
if(r.type==="opaqueredirect"||!r.headers.get(C.header)){back();}else{say(S.still);schedule();}
},function(){busy=false;say(S.still);schedule();});}
document.addEventListener("visibilitychange",function(){if(!document.hidden&&waiting){waiting=false;check();}});
if(button)button.addEventListener("click",function(e){e.preventDefault();clearTimeout(timer);check();});
schedule();
})();`;

export interface RenderContext {
  /** A planned maintenance is on. Null when the page only covers for an app that does not answer. */
  planned: PlannedMaintenance | null;
  /**
   * The panel's preview: nothing is fetched or reloaded, and one palette is
   * shown whatever the device prefers, so both can be looked at.
   */
  preview?: { scheme: "light" | "dark" } | null;
  /**
   * The app sleeps and is waking up: the waking words in place of the
   * owner's, a check every three seconds even with the check switched off,
   * and the template even when the owner wrote a page of their own — that
   * page may never reload itself. Absent: the page as it always was.
   */
  wake?: boolean;
}

function etaFallback(until: string): string {
  // Without the script nobody turns it into the visitor's time: say which time it is.
  return `${until.slice(0, 10)} ${until.slice(11, 16)} UTC`;
}

/**
 * The page, whole: one file with its style, its illustration and its script
 * inside, so it needs nothing from a server that is, by definition, not
 * answering. No font, image or script is fetched from anywhere.
 */
export function renderMaintenancePage(design: MaintenanceDesign, context: RenderContext): string {
  const wake = context.wake === true;
  if (servesCustomHtml(design) && !wake) return design.customHtml;

  const planned = wake ? null : context.planned;
  const preview = context.preview ?? null;
  const light = tokensOf(design.palette);
  const dark = design.darkPalette ? tokensOf(design.darkPalette) : null;
  const shown = preview?.scheme === "dark" && dark ? dark : light;
  const lang = staticLanguage(design.language);
  const strings: Record<"it" | "en", PageStrings> = wake ? WAKE_PAGE_STRINGS : STRINGS;
  const words = strings[lang];
  const font = FONTS.find((f) => f.id === design.font) ?? FONTS[0];
  const icon = ICONS.find((entry) => entry.id === design.icon) ?? null;

  const roots = preview
    ? `:root{${cssVars(shown)};--font:${font.stack}}`
    : `:root{${cssVars(light)};--font:${font.stack}}` + (dark ? `@media (prefers-color-scheme:dark){:root{${cssVars(dark)}}}` : "");
  const schemes = preview ? (shown.dark ? "dark" : "light") : dark ? `${light.dark ? "dark" : "light"} ${dark.dark ? "dark" : "light"}` : light.dark ? "dark" : "light";

  // Waking up, the owner's words for an outage would say the wrong thing.
  const customTitle = wake ? "" : design.title.trim();
  const customMessage = wake ? "" : design.message.trim();
  const autoRetry = wake || design.autoRetry;
  const retrySeconds = wake ? WAKE_RETRY_SECONDS : design.retrySeconds;
  const defaultMessage = planned ? "forcedMessage" : "downMessage";
  const title = customTitle
    ? `<h1>${esc(customTitle)}</h1>`
    : `<h1 data-t="title">${esc(words.title)}</h1>`;
  const message = customMessage
    ? `<div class="msg">${paragraphs(customMessage)}</div>`
    : `<div class="msg"><p data-t="${defaultMessage}">${esc(words[defaultMessage])}</p></div>`;

  const note = planned?.note.trim()
    ? `<div class="note"><strong data-t="note">${esc(words.note)}</strong>${paragraphs(planned.note.trim())}</div>`
    : "";
  const until = planned?.until ? normalizeUntil(planned.until) : null;
  const eta = until
    ? `<div class="eta" id="rp-eta"><span class="dot" aria-hidden="true"></span><span><span data-t="eta">${esc(words.eta)}</span> <b id="rp-when"><time datetime="${esc(until)}">${esc(etaFallback(until))}</time></b><span id="rp-left"></span></span></div>`
    : "";

  const buttons = design.links.length
    ? `<nav class="links" aria-label="Link">${design.links
        .map((link, index) => {
          const external = /^https?:/i.test(link.url);
          return `<a class="btn${index === 0 ? " primary" : ""}" href="${esc(link.url)}"${external ? ' target="_blank" rel="noopener noreferrer"' : ""}>${esc(link.label)}</a>`;
        })
        .join("")}</nav>`
    : "";

  const retry = autoRetry
    ? `<div class="retry"><p data-t="auto">${esc(words.auto)}</p><div class="meter" aria-hidden="true"><i id="rp-bar"></i></div><p aria-hidden="true" id="rp-next"></p><p class="status" id="rp-status" role="status" aria-live="polite"></p><a class="btn" id="rp-retry" href="" data-t="retry">${esc(words.retry)}</a></div>`
    : "";

  const config = {
    lang: design.language,
    strings: design.language === "auto" ? strings : { [lang]: strings[lang] },
    retry: autoRetry ? retrySeconds : 0,
    until,
    preview: Boolean(preview),
    header: MAINTENANCE_HEADER.toLowerCase(),
    defaultTitle: !customTitle,
  };

  const logo = design.logo ? `<img class="logo" src="${esc(design.logo)}" alt="">` : "";
  const art = icon ? `<div class="art m-${icon.motion}">${iconSvg(icon.id)}</div>` : "";
  const footer = design.footer.trim() ? `<footer>${esc(design.footer.trim())}</footer>` : "";
  const custom = design.customCss.trim() ? `\n<style>${styleSafe(design.customCss)}</style>` : "";

  return `<!doctype html>
<html lang="${lang}"${design.card ? ' class="card"' : ""}>
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1, viewport-fit=cover">
<meta name="robots" content="noindex, nofollow">
<meta name="color-scheme" content="${schemes}">
<meta name="theme-color" content="${shown.bg}">
<title>${esc(customTitle || words.title)}</title>
<style>${roots}
${BASE_CSS}</style>${custom}
</head>
<body>
${BACKGROUND_LAYER[design.background]}
<main>
<div class="box">
${logo}${art}${title}
${message}
${note}${eta}${buttons}${retry}
</div>
</main>
${footer}
<script type="application/json" id="rp-config">${scriptJson(config)}</script>
<script>${SCRIPT}</script>
</body>
</html>
`;
}
