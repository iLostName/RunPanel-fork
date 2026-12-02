"use client";

import { useState } from "react";
import { Button } from "@heroui/react";
import { Icon } from "@iconify/react";
import { useExpertMode } from "@/components/Providers";
import { Panel, PanelHeader } from "@/components/ui/Panel";
import { EmptyState } from "@/components/ui/EmptyState";
import { ConfirmDialog } from "@/components/ui/ConfirmDialog";
import { DeleteButton } from "@/components/ui/DangerAction";
import { toast } from "@/lib/toast";
import { formatBytes } from "@/lib/format";
import { dayLabel, EMPTY_TRASH_CONFIRM, TRASH_DAYS } from "@/lib/trash";
import { movedNotice, restoreTwiceWarning } from "@/lib/project-move";
import { purgeFromTrash, restoreFromTrash, type TrashEntryView, type TrashListResponse } from "./trash-client";

/**
 * One server's trash: what was deleted in the last seven days, «Ripristina»
 * and «Elimina per sempre» on each, «Svuota il cestino» for the owner. In
 * expert mode, what is kept part by part; outside it, one number.
 */
export function TrashPanel({
  data,
  apiFor,
  canPurge,
  canEmpty,
  onChanged,
}: {
  data: TrashListResponse;
  apiFor: (path: string) => string;
  /** Deleting for good is a browser's; this page always is one. */
  canPurge: boolean;
  canEmpty: boolean;
  onChanged: () => void;
}) {
  const [emptying, setEmptying] = useState(false);

  if (data.items.length === 0) {
    return (
      <Panel>
        <EmptyState icon="solar:trash-bin-trash-linear" title="Il cestino è vuoto" description={`Quello che elimini resta qui ${TRASH_DAYS} giorni.`} />
      </Panel>
    );
  }

  const size = data.totalBytes > 0 ? `${data.allMeasured ? "" : "almeno "}${formatBytes(data.totalBytes)}` : null;
  return (
    <Panel className="space-y-1">
      <PanelHeader
        title={data.items.length === 1 ? "1 elemento" : `${data.items.length} elementi`}
        description={`Ognuno resta ${TRASH_DAYS} giorni, poi si elimina per sempre da solo.${size ? ` Occupano ${size}.` : ""}`}
        actions={
          canEmpty && canPurge ? (
            <Button variant="ghost" size="sm" className="text-danger" onPress={() => setEmptying(true)}>
              <Icon icon="solar:trash-bin-trash-linear" width={16} aria-hidden />
              Svuota il cestino
            </Button>
          ) : undefined
        }
      />
      <ul className="divide-border divide-y">
        {data.items.map((item) => (
          <TrashRow key={item.id} item={item} apiFor={apiFor} canPurge={canPurge} onChanged={onChanged} />
        ))}
      </ul>
      <ConfirmDialog
        isOpen={emptying}
        onOpenChange={setEmptying}
        title="Svuotare il cestino?"
        description={`Tutto quello che c'è dentro si elimina per sempre: progetti, database e i loro dati, come se fossero passati i ${TRASH_DAYS} giorni. Non si può annullare.`}
        confirmLabel="Svuota il cestino"
        confirmText={EMPTY_TRASH_CONFIRM}
        destructive
        onConfirm={async () => {
          const res = await fetch(apiFor(`/api/trash?confirm=${EMPTY_TRASH_CONFIRM}`), { method: "DELETE" });
          if (!res.ok) {
            const body = (await res.json().catch(() => null)) as { error?: string } | null;
            toast.error(body?.error ?? "Non sono riuscito a svuotare il cestino");
            return false;
          }
          toast.success("Il cestino si sta svuotando");
          onChanged();
        }}
      />
    </Panel>
  );
}

function memberLine(item: TrashEntryView): string | null {
  const parts: string[] = [];
  const environments = item.members.projects.filter((p) => p.id !== item.refId);
  if (environments.length > 0) parts.push(environments.length === 1 ? "con lo staging" : `con ${environments.length} ambienti`);
  if (item.kind === "project" && item.members.services.length > 0) {
    parts.push(item.members.services.length === 1 ? "con 1 database" : `con ${item.members.services.length} database`);
  }
  return parts.length > 0 ? parts.join(", ") : null;
}

function TrashRow({
  item,
  apiFor,
  canPurge,
  onChanged,
}: {
  item: TrashEntryView;
  apiFor: (path: string) => string;
  canPurge: boolean;
  onChanged: () => void;
}) {
  const { expert } = useExpertMode();
  const [restoring, setRestoring] = useState(false);
  const [twice, setTwice] = useState(false);
  const busy = item.state === "restoring" || item.state === "purging";
  const members = memberLine(item);
  // Moved to another server of the cluster: it runs there, and bringing it back here asks once more.
  const movedTo = item.reason === "moved" ? (item.movedTo?.name ?? "un altro server") : null;
  const restore = async (confirmed: boolean) => {
    setRestoring(true);
    await restoreFromTrash(item.id, item.name, apiFor, confirmed);
    setRestoring(false);
    onChanged();
  };

  return (
    <li className="flex flex-wrap items-start gap-3 py-3">
      <Icon
        icon={item.kind === "project" ? "solar:folder-linear" : "solar:database-linear"}
        width={18}
        className="text-muted mt-0.5 shrink-0"
        aria-hidden
      />
      <div className="min-w-0 flex-1 space-y-0.5">
        <p className="text-foreground truncate text-sm font-medium">
          {item.name}
          <span className="text-muted ml-2 text-xs font-normal">
            {item.kind === "project" ? "Progetto" : item.deleteData ? "Database, con i dati" : "Database"}
            {members ? ` · ${members}` : ""}
          </span>
        </p>
        {movedTo && <p className="text-foreground text-xs">{movedNotice(movedTo, dayLabel(item.trashedAt))}</p>}
        <p className="text-muted text-xs">
          Messo nel cestino il {dayLabel(item.trashedAt)}
          {item.trashedBy ? ` da ${item.trashedBy}` : ""} · si elimina per sempre il {dayLabel(item.purgeAfter)}
          {item.bytes !== null ? ` · ${formatBytes(item.bytes)}` : ""}
        </p>
        {item.state === "restoring" && <p className="text-muted text-xs">Ripristino in corso…</p>}
        {item.state === "purging" && <p className="text-muted text-xs">Si sta eliminando per sempre…</p>}
        {item.state === "failed" && item.error && <p className="text-danger text-xs">Non riuscito: {item.error}</p>}
        {expert && item.kept && (
          <div className="text-muted space-y-0.5 pt-1 font-mono text-[11px] leading-relaxed">
            {item.kept.containers.length > 0 && <p>Container: {item.kept.containers.join(", ")}</p>}
            {item.kept.volumes.length > 0 && (
              <p>Volumi: {item.kept.volumes.map((v) => `${v.name}${v.bytes !== null ? ` (${formatBytes(v.bytes)})` : ""}`).join(", ")}</p>
            )}
            {item.kept.images.length > 0 && (
              <p>Immagini: {item.kept.images.map((i) => `${i.ref}${i.bytes !== null ? ` (${formatBytes(i.bytes)})` : ""}`).join(", ")}</p>
            )}
            {item.kept.checkoutBytes !== null && <p>Codice e versioni: {formatBytes(item.kept.checkoutBytes)}</p>}
            {(item.kept.ports.length > 0 || item.kept.slugs.length > 0) && (
              <p>
                Riservati: {[...item.kept.slugs.map((s) => `slug ${s}`), ...item.kept.ports.map((p) => `porta ${p}`)].join(", ")}
              </p>
            )}
          </div>
        )}
      </div>
      <div className="flex shrink-0 items-center gap-1">
        <Button
          variant="secondary"
          size="sm"
          isDisabled={busy}
          isPending={restoring}
          onPress={() => (movedTo ? setTwice(true) : void restore(false))}
        >
          <Icon icon="solar:restart-linear" width={16} aria-hidden />
          Ripristina
        </Button>
        {canPurge && (
          <DeleteButton
            label={`Elimina per sempre ${item.name}`}
            isDisabled={busy}
            confirm={{
              title: `Eliminare per sempre «${item.name}»?`,
              confirmLabel: "Elimina per sempre",
              confirmText: item.name,
              description:
                item.kind === "project"
                  ? "Codice, immagini, container, cronologia e i database che sono andati nel cestino con lui si eliminano adesso, senza aspettare. Non si può annullare."
                  : item.deleteData
                    ? "Il container e il volume con i dati si eliminano adesso. Non si può annullare."
                    : "Il container si elimina adesso; il volume con i dati resta sul server.",
            }}
            onConfirm={async () => {
              if (await purgeFromTrash(item.id, item.name, apiFor)) onChanged();
            }}
          />
        )}
      </div>
      {movedTo && (
        <ConfirmDialog
          isOpen={twice}
          onOpenChange={setTwice}
          title={`Ripristinare «${item.name}» anche qui?`}
          description={restoreTwiceWarning(item.name, movedTo)}
          confirmLabel="Ripristina anche qui"
          destructive
          onConfirm={() => restore(true)}
        />
      )}
    </li>
  );
}
