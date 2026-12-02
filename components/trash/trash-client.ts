"use client";

import { toast } from "@/lib/toast";
import { TRASH_DAYS } from "@/lib/trash";

/**
 * What the pages do with the trash (lib/trash.ts), in one place: the toast
 * after something went in, with «Annulla», and a restore followed until it
 * is done — the API answers 202 at once, then the entry says `restored`.
 *
 * `apiFor` turns `/api/...` into the path for the server the entry is on.
 */

export interface TrashEntryView {
  id: string;
  kind: "project" | "service";
  name: string;
  refId: string;
  state: string;
  trashedAt: string;
  purgeAfter: string;
  trashedBy: string | null;
  deleteData: boolean;
  /** `moved`: it moved to another server of the cluster, and runs there (lib/project-move.ts). */
  reason?: string;
  movedTo?: { id: string; name: string } | null;
  bytes: number | null;
  kept: {
    containers: string[];
    volumes: { name: string; bytes: number | null }[];
    images: { ref: string; bytes: number | null }[];
    checkoutBytes: number | null;
    ports: number[];
    slugs: string[];
  } | null;
  outcome: string[];
  error: string | null;
  members: {
    projects: { id: string; name: string; environment: string | null }[];
    services: { id: string; name: string; type: string }[];
  };
}

export interface TrashListResponse {
  items: TrashEntryView[];
  totalBytes: number;
  allMeasured: boolean;
  canEmpty: boolean;
  canPurge: boolean;
}

const wait = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

async function errorOf(res: Response, fallback: string): Promise<string> {
  const body = (await res.json().catch(() => null)) as { error?: string } | null;
  return body?.error ?? fallback;
}

/**
 * «Ripristina»: asks, then follows the entry until it is back. Says what did
 * not come back, if anything. True when it is restored.
 */
export async function restoreFromTrash(trashId: string, name: string, apiFor: (path: string) => string, twice = false): Promise<boolean> {
  // `twice`: one that moved to another server runs there; the page asked before bringing it back here too.
  const res = await fetch(apiFor(`/api/trash/${trashId}/restore${twice ? "?twice=1" : ""}`), { method: "POST" });
  if (!res.ok) {
    toast.error(await errorOf(res, "Ripristino non riuscito"));
    return false;
  }
  const pending = toast.loading(`Ripristino di «${name}»…`);
  // A restore starts the databases and then the app: a minute is plenty, two are generous.
  for (let i = 0; i < 120; i++) {
    await wait(1000);
    const got = await fetch(apiFor(`/api/trash/${trashId}`)).catch(() => null);
    if (!got || !got.ok) continue;
    const body = (await got.json().catch(() => null)) as { item?: TrashEntryView } | null;
    const item = body?.item;
    if (!item || item.state === "restoring") continue;
    toast.dismiss(pending);
    if (item.state === "restored") {
      if (item.outcome.length > 0) {
        toast.warning(`«${name}» è tornato, con qualcosa in meno`, { description: item.outcome.join("\n"), duration: 15_000 });
      } else {
        toast.success(`«${name}» è tornato com'era`);
      }
      return true;
    }
    toast.error(item.error ? `Ripristino non riuscito: ${item.error}` : "Ripristino non riuscito");
    return false;
  }
  toast.dismiss(pending);
  toast(`Il ripristino di «${name}» è ancora in corso: lo vedi nel Cestino.`);
  return false;
}

/** The toast after a DELETE that put something in the trash: where it is, and «Annulla». */
export function announceTrashed(name: string, trashId: string, apiFor: (path: string) => string, onRestored?: () => void): void {
  toast.success(`«${name}» è nel cestino`, {
    description: `Resta ${TRASH_DAYS} giorni: lo ritrovi nel Cestino.`,
    duration: 12_000,
    action: {
      label: "Annulla",
      onClick: () => {
        void restoreFromTrash(trashId, name, apiFor).then((ok) => {
          if (ok) onRestored?.();
        });
      },
    },
  });
}

/** «Elimina per sempre» of one entry: 202, then the entry is gone. */
export async function purgeFromTrash(trashId: string, name: string, apiFor: (path: string) => string): Promise<boolean> {
  const res = await fetch(apiFor(`/api/trash/${trashId}?confirm=${encodeURIComponent(name)}`), { method: "DELETE" });
  if (!res.ok) {
    toast.error(await errorOf(res, "Eliminazione non riuscita"));
    return false;
  }
  toast.success(`«${name}» si sta eliminando per sempre`);
  return true;
}
