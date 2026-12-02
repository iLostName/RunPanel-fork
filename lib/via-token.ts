/**
 * A call one panel forwards to another server of the cluster for an API token
 * — the token forward of the command line, an MCP tool with `server` — says so
 * in this header, with the token's name and account as the activity log reads
 * them ("Portatile (anna@esempio.it)").
 *
 * The server that answers sees a signed call for a user, the same as a
 * browser's, and could not tell otherwise that values it hands out in clear go
 * to a token (`project.env.reveal`, services/env-reveal.ts). Outside the
 * signature like a backup upload's token: it can only add a line to a log, and
 * it is read only on a call whose signature checked out.
 *
 * Zero imports: the unit suite loads this file directly.
 */

export const HDR_VIA_TOKEN = "x-runpanel-via-token";

const MAX_LABEL = 200;

/** The header to send, encoded so any name survives as ASCII. */
export function viaTokenHeaders(label: string | null | undefined): Record<string, string> {
  const text = (label ?? "").trim().slice(0, MAX_LABEL);
  return text ? { [HDR_VIA_TOKEN]: encodeURIComponent(text) } : {};
}

/** The label a forwarded call carries, or null. */
export function readViaToken(value: string | null): string | null {
  if (!value) return null;
  try {
    const text = decodeURIComponent(value).trim().slice(0, MAX_LABEL);
    return text || null;
  } catch {
    return null;
  }
}
