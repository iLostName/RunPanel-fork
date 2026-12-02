"use client";

import { useEffect, useState } from "react";
import Link from "next/link";
import { Button } from "@heroui/react";
import { Icon } from "@iconify/react";
import { Panel } from "@/components/ui/Panel";
import { EmptyState } from "@/components/ui/EmptyState";
import { trashedNotice, type TrashKind } from "@/lib/trash";
import { restoreFromTrash } from "./trash-client";

interface Notice {
  id: string;
  name: string;
  trashedAt: string;
  purgeAfter: string;
  state: string;
  canRestore: boolean;
}

/**
 * What an old link to a project or a database in the trash opens on:
 * «Negozio è nel cestino dal 2 dicembre. Si elimina per sempre il 9 dicembre»,
 * with «Ripristina» for whoever may. The page's own read answers 410 with the
 * entry; this reads it again for the body, which the page's loader drops.
 */
export function TrashedNotice({
  kind,
  id,
  apiFor,
  trashHref,
  onRestored,
}: {
  kind: TrashKind;
  id: string;
  apiFor: (path: string) => string;
  trashHref: string;
  onRestored: () => void;
}) {
  const [notice, setNotice] = useState<Notice | null>(null);
  const [restoring, setRestoring] = useState(false);

  useEffect(() => {
    const controller = new AbortController();
    void fetch(apiFor(`/api/${kind === "project" ? "projects" : "services"}/${id}`), { signal: controller.signal, cache: "no-store" })
      .then(async (res) => (res.status === 410 ? ((await res.json()) as { trash?: Notice | null }) : null))
      .then((body) => {
        if (body?.trash) setNotice(body.trash);
      })
      .catch(() => undefined);
    return () => controller.abort();
  }, [apiFor, kind, id]);

  const what = kind === "project" ? "Il progetto" : "Il database";
  return (
    <Panel>
      <EmptyState
        icon="solar:trash-bin-trash-linear"
        title={notice ? `«${notice.name}» è nel cestino` : `${what} è nel cestino`}
        description={
          notice
            ? `${trashedNotice(notice.name, notice.trashedAt, notice.purgeAfter)} Fino ad allora lo rimetti com'era con un clic.`
            : "Si può ancora ripristinare dal Cestino."
        }
        action={
          <div className="flex flex-wrap items-center justify-center gap-3">
            {notice?.canRestore && (notice.state === "trashed" || notice.state === "failed") && (
              <Button
                variant="primary"
                size="sm"
                isPending={restoring}
                onPress={async () => {
                  setRestoring(true);
                  const ok = await restoreFromTrash(notice.id, notice.name, apiFor);
                  setRestoring(false);
                  if (ok) onRestored();
                }}
              >
                <Icon icon="solar:restart-linear" width={16} aria-hidden />
                Ripristina
              </Button>
            )}
            <Link href={trashHref} className="text-accent text-sm hover:underline">
              Apri il cestino
            </Link>
          </div>
        }
      />
    </Panel>
  );
}
