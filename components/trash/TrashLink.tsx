"use client";

import Link from "next/link";
import { Icon } from "@iconify/react";
import { useResource } from "@/lib/hooks/useResource";
import { useNode, useServerHref } from "@/lib/hooks/useNode";
import { formatBytes } from "@/lib/format";
import { trashLinkLabel } from "@/lib/trash";
import type { PerServer } from "@/lib/cluster-merge";
import type { TrashListResponse } from "./trash-client";

/** How many entries, and how much room, over the servers that answered. */
function useTrashTotals(kind?: "project" | "service"): { count: number; bytes: number } | null {
  const { isSolo } = useNode();
  const solo = useResource<TrashListResponse>(isSolo ? "/api/trash" : null);
  const cluster = useResource<{ servers: PerServer<TrashListResponse>[] }>(isSolo ? null : "/api/cluster/trash");
  const lists = isSolo ? (solo.data ? [solo.data] : []) : (cluster.data?.servers ?? []).flatMap((s) => (s.data ? [s.data] : []));
  if (lists.length === 0) return null;
  const items = lists.flatMap((list) => list.items).filter((item) => !kind || item.kind === kind);
  return { count: items.length, bytes: items.reduce((sum, item) => sum + (item.bytes ?? 0), 0) };
}

/**
 * «Cestino · 2» at the bottom of Progetti and Database: only when it holds
 * something of that kind, so an empty trash costs the page nothing to read.
 */
export function TrashLink({ kind }: { kind: "project" | "service" }) {
  const href = useServerHref();
  const totals = useTrashTotals(kind);
  if (!totals || totals.count === 0) return null;
  return (
    <div className="flex justify-center pt-2">
      <Link href={href("/trash")} className="text-muted hover:text-foreground inline-flex items-center gap-1.5 text-xs transition-colors">
        <Icon icon="solar:trash-bin-trash-linear" width={14} aria-hidden />
        {trashLinkLabel(totals.count)}
      </Link>
    </div>
  );
}

/** Spazio disco: «Nel cestino: 3.2 GB», when it holds something. */
export function TrashSpace() {
  const href = useServerHref();
  const totals = useTrashTotals();
  if (!totals || totals.count === 0) return null;
  return (
    <p className="text-muted flex flex-wrap items-center gap-x-2 text-xs">
      <Icon icon="solar:trash-bin-trash-linear" width={14} aria-hidden />
      <span>
        Nel cestino: {totals.bytes > 0 ? formatBytes(totals.bytes) : totals.count === 1 ? "1 elemento" : `${totals.count} elementi`}. Si libera
        quando si svuota, o da solo dopo 7 giorni.
      </span>
      <Link href={href("/trash")} className="text-accent hover:underline">
        Apri il cestino
      </Link>
    </p>
  );
}
