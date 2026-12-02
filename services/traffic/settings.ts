import { isValidTimeZone } from "@/lib/cron";
import { getSetting, setSetting } from "@/lib/settings";
import { zoneOffsetMinutes } from "@/lib/status-page";
import { TRAFFIC_SETTING, parseTrafficSettings, testTrafficDir, type TrafficSettings } from "@/lib/traffic";
import type { ProxyProbe } from "@/services/proxy/host";
import { LOGS_DIR, jsonLogSupported } from "@/services/proxy/render";

/**
 * The traffic statistics' switch and what this server can do with it.
 *
 * Apart from the rest of `services/traffic` because the proxy reads it on
 * every apply, and the rest of the traffic code reads the proxy: here there is
 * nothing of either to import.
 */

export async function loadTrafficSettings(): Promise<TrafficSettings> {
  return parseTrafficSettings(await getSetting(TRAFFIC_SETTING));
}

export async function saveTrafficSettings(next: TrafficSettings): Promise<void> {
  await setSetting(TRAFFIC_SETTING, JSON.stringify(next));
}

/** The traffic suite's stand-in for nginx, when it is in effect. */
export function trafficTestDir(): string | null {
  return testTrafficDir(process.env);
}

/** Where the logs are read from: nginx's, or the suite's stand-in. */
export function trafficLogsDir(): string {
  return trafficTestDir() ?? LOGS_DIR;
}

export interface TrafficAvailability {
  supported: boolean;
  /** Why not, in the probe's words: the page shows it as is. */
  reason: string | null;
  /** The suite's stand-in, with no nginx behind it. */
  test: boolean;
}

/** Whether this server's nginx can write the names' logs. */
export function trafficAvailability(found: ProxyProbe): TrafficAvailability {
  if (trafficTestDir()) return { supported: true, reason: null, test: true };
  if (found.state !== "ready" && found.state !== "no-certbot") return { supported: false, reason: found.detail, test: false };
  if (!jsonLogSupported(found.nginx.version)) {
    return {
      supported: false,
      reason: "Questo nginx è troppo vecchio per scrivere i log in JSON: serve la versione 1.11.8 o una più recente.",
      test: false,
    };
  }
  return { supported: true, reason: null, test: false };
}

/**
 * Minutes east of UTC in the panel's zone at an instant: where the traffic's
 * days start, as the status page cuts its own. Remembered per quarter of an
 * hour, so a reader asking for every row does not build a formatter each time.
 */
export async function panelOffset(): Promise<(instant: number) => number> {
  const stored = await getSetting("timezone");
  const zone = stored && isValidTimeZone(stored) ? stored : "UTC";
  const known = new Map<number, number>();
  return (instant: number) => {
    const key = Math.floor(instant / 900_000);
    let minutes = known.get(key);
    if (minutes === undefined) {
      minutes = zoneOffsetMinutes(zone, instant);
      if (known.size > 5000) known.clear();
      known.set(key, minutes);
    }
    return minutes;
  };
}
