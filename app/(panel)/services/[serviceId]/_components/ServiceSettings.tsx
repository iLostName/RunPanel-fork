"use client";

import { useState } from "react";
import { Button } from "@heroui/react";
import { toast } from "@/lib/toast";
import { CheckboxField } from "@/components/ui/CheckboxField";
import { ConfirmDialog } from "@/components/ui/ConfirmDialog";
import { Panel } from "@/components/ui/Panel";
import type { LogLine } from "@/components/ui/LogViewer";
import { ScheduledRestart } from "@/components/ScheduledRestart";
import { AccessPanel } from "@/components/users/AccessPanel";
import { announceTrashed } from "@/components/trash/trash-client";
import type { MountApply } from "@/lib/hooks/useServiceStream";
import { serviceDisplayName } from "@/lib/service-name";
import { purgeAfterFromNow, serviceTrashPromise } from "@/lib/trash";
import { useNodeApi } from "@/lib/hooks/useNode";
import { MountsPanel } from "./MountsPanel";
import type { Service } from "./types";

/**
 * The database's settings: when it restarts, what is mounted in it, who may
 * use it, and deleting it last. Deleting puts it in the trash for seven days
 * (lib/trash.ts); «Elimina subito per sempre» skips it, with its name to type.
 */
export function ServiceSettings({
  service,
  apply,
  applyLines,
  applyProgress,
  onChanged,
  onDeleted,
  onRestored,
}: {
  service: Service;
  apply: MountApply | null;
  applyLines: LogLine[];
  applyProgress: { copiedKb: number; totalKb: number | null } | null;
  onChanged: () => void;
  onDeleted: () => void;
  /** «Annulla» on the toast brought it back. */
  onRestored?: () => void;
}) {
  const api = useNodeApi();
  const [deleteData, setDeleteData] = useState(false);
  const [asking, setAsking] = useState<"trash" | "purge" | null>(null);
  const canManage = (service.permission?.level ?? "manage") === "manage";
  const name = serviceDisplayName(service);
  const dataQuery = deleteData ? "deleteData=true" : "";

  return (
    <div className="space-y-4">
      <ScheduledRestart
        kind="service"
        id={service.id}
        cron={service.restart_cron ?? ""}
        nextAt={service.restart_next_at}
        lastAt={service.restart_last_at}
        lastResult={service.restart_last_result}
        onSaved={onChanged}
      />

      <MountsPanel service={service} apply={apply} lines={applyLines} progress={applyProgress} onApplied={onChanged} />

      <AccessPanel kind="service" id={service.id} />

      {canManage && (
        // Deleting the data is opt-in: the volume survives the container
        // unless the box is ticked, and a service recreated with the same name
        // finds it again.
        <Panel className="border-danger/30 space-y-3">
          <div className="min-w-0">
            <h2 className="text-foreground text-sm font-medium">Elimina il database</h2>
            <p className="text-muted mt-0.5 text-xs">Va nel cestino: si ferma, e per 7 giorni lo rimetti com&apos;era con un clic.</p>
          </div>
          <CheckboxField
            isSelected={deleteData}
            onChange={setDeleteData}
            label={
              <span className="text-muted text-xs leading-relaxed">
                Quando si elimina per sempre, elimina anche il volume con i dati.{" "}
                <strong className="text-foreground">Dopo non è recuperabile.</strong> Senza la spunta il volume resta, e un database
                ricreato con lo stesso nome lo ritrova.
              </span>
            }
          />
          <div className="flex flex-wrap items-center gap-2">
            <Button variant="danger" size="sm" onPress={() => setAsking("trash")}>
              Sposta nel cestino
            </Button>
            <Button variant="ghost" size="sm" className="text-danger" onPress={() => setAsking("purge")}>
              Elimina subito per sempre
            </Button>
          </div>

          <ConfirmDialog
            isOpen={asking === "trash"}
            onOpenChange={(open) => setAsking(open ? "trash" : null)}
            title={`Spostare «${name}» nel cestino?`}
            description={`${serviceTrashPromise(purgeAfterFromNow(), deleteData)}${service.project_id ? " Intanto il progetto non riceve più la sua variabile dal prossimo avvio." : ""}`}
            confirmLabel="Sposta nel cestino"
            destructive
            onConfirm={async () => {
              const res = await fetch(api(`/api/services/${service.id}${dataQuery ? `?${dataQuery}` : ""}`), { method: "DELETE" });
              const data = (await res.json().catch(() => ({}))) as { error?: string; trashId?: string };
              if (!res.ok || !data.trashId) {
                toast.error(data.error ?? "Eliminazione non riuscita");
                return false;
              }
              announceTrashed(name, data.trashId, api, onRestored);
              onDeleted();
            }}
          />

          <ConfirmDialog
            isOpen={asking === "purge"}
            onOpenChange={(open) => setAsking(open ? "purge" : null)}
            title={`Eliminare per sempre «${name}»?`}
            description={
              deleteData
                ? "Senza passare dal cestino: il container e il volume con i dati si eliminano adesso. I dati non sono recuperabili."
                : "Senza passare dal cestino: il container si elimina adesso. Il volume con i dati resta, e un database ricreato con lo stesso nome lo ritrova."
            }
            confirmLabel="Elimina per sempre"
            confirmText={name}
            destructive
            onConfirm={async () => {
              const params = new URLSearchParams({ permanent: "1", confirm: name });
              if (deleteData) params.set("deleteData", "true");
              const res = await fetch(api(`/api/services/${service.id}?${params}`), { method: "DELETE" });
              if (res.ok) {
                toast.success("Database eliminato per sempre");
                onDeleted();
              } else {
                const data = (await res.json().catch(() => ({}))) as { error?: string };
                toast.error(data.error ?? "Eliminazione non riuscita");
                return false;
              }
            }}
          />
        </Panel>
      )}
    </div>
  );
}
