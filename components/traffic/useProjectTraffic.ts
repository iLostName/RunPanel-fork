"use client";

import { useResource } from "@/lib/hooks/useResource";
import { useNodeApi } from "@/lib/hooks/useNode";
import type { TrafficRange } from "@/lib/traffic";

/** What `/api/projects/{id}/traffic` answers. */
export interface ProjectTraffic {
  state: "on" | "off" | "no-hosts" | "unsupported";
  reason: string | null;
  canEnable: boolean;
  range: TrafficRange;
  from: number;
  to: number;
  step: number;
  lastRequestAt: number | null;
  totals: {
    requests: number;
    pageviews: number;
    visitors: number;
    s2xx: number;
    s3xx: number;
    s4xx: number;
    s5xx: number;
    errorRate: number | null;
    bots: number;
    bytes: number;
    pageServed: number;
    p50: number | null;
    p95: number | null;
  };
  series: {
    t: number[];
    requests: (number | null)[];
    pageviews: (number | null)[];
    errors: (number | null)[];
    p50: (number | null)[];
    p95: (number | null)[];
  };
  hosts: { hostname: string; requests: number; pageviews: number; visitors: number; s4xx: number; s5xx: number; bots: number; bytes: number; pageServed: number }[];
  topPaths: { value: string; hits: number }[];
  topReferrers: { value: string; hits: number }[];
  reader: { lastReadAt: number | null; lagBytes: number; errors: { hostname: string; error: string }[] };
  cloudflare: boolean;
}

/**
 * The browser's offset, read once when the module loads rather than during a
 * render: the month's points are the reader's days, and the server is told so.
 */
const TZ = typeof window === "undefined" ? 0 : new Date().getTimezoneOffset();

/** About as often as there is something new: the reader looks every fifteen seconds. */
const REFRESH_MS: Record<TrafficRange, number> = { "24h": 30_000, "7d": 120_000, "30d": 600_000 };

export function useProjectTraffic(projectId: string, range: TrafficRange, opts: { enabled?: boolean } = {}) {
  const api = useNodeApi();
  const url = opts.enabled === false ? null : api(`/api/projects/${projectId}/traffic?range=${range}&tz=${TZ}`);
  const result = useResource<ProjectTraffic>(url, { intervalMs: REFRESH_MS[range] });
  // The previous period stays on screen, dimmed, until the new one lands.
  const stale = result.data !== null && result.data.range !== range;
  return { ...result, stale };
}

const COUNT = new Intl.NumberFormat("it-IT");

/** 1.204, as people write it here. */
export function formatCount(value: number | null | undefined): string {
  return value === null || value === undefined || !Number.isFinite(value) ? "—" : COUNT.format(Math.round(value));
}

/** "nessun errore", "0,4% di errori": a share people read at a glance. */
export function errorWords(rate: number | null): string {
  if (rate === null || rate <= 0) return "nessun errore";
  const percent = rate * 100;
  const shown = percent < 0.1 ? "meno dello 0,1" : percent < 10 ? percent.toFixed(1).replace(".", ",") : String(Math.round(percent));
  return `${shown}% di errori`;
}
