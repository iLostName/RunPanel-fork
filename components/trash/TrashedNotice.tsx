"use client";

import { useEffect, useState } from "react";
import Link from "next/link";
import { Button } from "@heroui/react";
import { Icon } from "@iconify/react";
import { Panel } from "@/components/ui/Panel";
import { EmptyState } from "@/components/ui/EmptyState";
import { ConfirmDialog } from "@/components/ui/ConfirmDialog";
import { useServerHref } from "@/lib/hooks/useNode";
import { movedNotice, restoreTwiceWarning } from "@/lib/project-move";
import { dayLabel, trashedNotice, type TrashKind } from "@/lib/trash";
import { restoreFromTrash } from "./trash-client";

interface Notice {
  id: string;
  name: string;
  trashedAt: string;
  purgeAfter: string;
  state: string;
  canRestore: boolean;
  /** `moved`: it moved to another server of the cluster (lib/project-move.ts). */
  reason?: string;
  movedTo?: { id: string; name: string } | null;
}

/**
 * What an old link to a project or a database in the trash opens on:
 * «Negozio è nel cestino dal 2 dicembre. Si elimina per sempre il 9 dicembre»,
 * with «Ripristina» for whoever may. The page's own read answers 410 with the
 * entry; this reads it again for the body, which the page's loader drops.
 *
 * A project that moved to another server says where it is now, with a link
 * there; bringing the copy left here back asks once more, since it would run
 * in two places.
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
  const [twice, setTwice] = useState(false);
  const href = useServerHref();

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
  const moved = notice?.reason === "moved" ? (notice.movedTo ?? { id: "", name: "un altro server" }) : null;
  const restore = async (confirmed: boolean) => {
    if (!notice) return;
    setRestoring(true);
    const ok = await restoreFromTrash(notice.id, notice.name, apiFor, confirmed);
    setRestoring(false);
    if (ok) onRestored();
  };

  return (
    <Panel>
      <EmptyState
        icon={moved ? "solar:server-2-linear" : "solar:trash-bin-trash-linear"}
        title={moved && notice ? `«${notice.name}» è su «${moved.name}»` : notice ? `«${notice.name}» è nel cestino` : `${what} è nel cestino`}
        description={
          moved && notice
            ? `${movedNotice(moved.name, dayLabel(notice.trashedAt))}. La copia rimasta qui è nel cestino fino al ${dayLabel(notice.purgeAfter)}.`
            : notice
              ? `${trashedNotice(notice.name, notice.trashedAt, notice.purgeAfter)} Fino ad allora lo rimetti com'era con un clic.`
              : "Si può ancora ripristinare dal Cestino."
        }
        action={
          <div className="flex flex-wrap items-center justify-center gap-3">
            {moved?.id && (
              <Link href={href(`/projects/${id}`, moved.id)} className="text-accent text-sm hover:underline">
                Apri su «{moved.name}»
              </Link>
            )}
            {notice?.canRestore && (notice.state === "trashed" || notice.state === "failed") && (
              <Button variant={moved ? "secondary" : "primary"} size="sm" isPending={restoring} onPress={() => (moved ? setTwice(true) : void restore(false))}>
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
      {moved && notice && (
        <ConfirmDialog
          isOpen={twice}
          onOpenChange={setTwice}
          title={`Ripristinare «${notice.name}» anche qui?`}
          description={restoreTwiceWarning(notice.name, moved.name)}
          confirmLabel="Ripristina anche qui"
          destructive
          onConfirm={() => restore(true)}
        />
      )}
    </Panel>
  );
}
