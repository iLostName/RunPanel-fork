"use client";

import { useMemo, useState } from "react";
import { useRouter } from "next/navigation";
import { Button } from "@heroui/react";
import { toast } from "@/lib/toast";
import { MSG } from "@/lib/copy";
import { useResource } from "@/lib/hooks/useResource";
import { useNodeApi, useServerHref } from "@/lib/hooks/useNode";
import { ConfirmDialog } from "@/components/ui/ConfirmDialog";
import { DangerZone } from "@/components/ui/DangerAction";
import { CheckboxField } from "@/components/ui/CheckboxField";
import { Panel } from "@/components/ui/Panel";
import { announceTrashed } from "@/components/trash/trash-client";
import { LinkedServiceDelete, type LinkedServiceRow } from "../LinkedServiceDelete";
import { ENVIRONMENT_LABEL } from "@/lib/environments";
import { purgeAfterFromNow, trashPromise } from "@/lib/trash";
import type { EnvironmentsResponse, Project } from "../types";

/**
 * The actions that take the project away, together and last.
 *
 * Deleting puts it in the trash (lib/trash.ts): it stops and leaves the lists,
 * and for seven days «Ripristina» puts it back as it was. «Elimina subito per
 * sempre» skips the trash, with the project's name to type, as deleting
 * always asked.
 *
 * Deleting the project used to take its databases with it, volumes included.
 * The linked services are listed here, each to be put in the trash on its own,
 * and going with the project is an opt-in box: "I no longer need this app"
 * and "I no longer need this data" are different sentences.
 *
 * Production with environments goes only with them: they are listed, and the
 * buttons wait for a box saying so to be ticked. Deleting an environment says
 * that production stays as it is.
 */
export function DangerSection({ project }: { project: Project }) {
  const api = useNodeApi();
  const href = useServerHref();
  const router = useRouter();
  const [deleteServices, setDeleteServices] = useState(false);
  const [deleteEnvironments, setDeleteEnvironments] = useState(false);
  const [asking, setAsking] = useState<"trash" | "purge" | null>(null);

  const { data: environments } = useResource<EnvironmentsResponse>(api(`/api/projects/${project.id}/environments`));
  const family = environments?.family ?? null;
  const isEnvironment = Boolean(project.environment_of);
  const members = !isEnvironment && family ? [...(family.staging ? [family.staging] : []), ...family.previews] : [];
  const productionName = isEnvironment ? family?.production.name : null;

  const { data: servicesData, refresh: refreshServices } = useResource<LinkedServiceRow[]>(api("/api/services"));
  const linkedServices = useMemo(
    () => (Array.isArray(servicesData) ? servicesData : []).filter((s) => s.project_id === project.id),
    [servicesData, project.id]
  );

  const query = (permanent: boolean) => {
    const params = new URLSearchParams();
    if (deleteServices) params.set("services", "delete");
    if (members.length > 0 && deleteEnvironments) params.set("environments", "delete");
    if (permanent) {
      params.set("permanent", "1");
      params.set("confirm", project.name);
    }
    return params.size > 0 ? `?${params}` : "";
  };

  const environmentsLine =
    members.length > 0 && deleteEnvironments
      ? `Con il progetto se ne vanno ${members.length === 1 ? "il suo ambiente" : `i suoi ${members.length} ambienti`}: ${members.map((m) => m.name).join(", ")}.`
      : null;
  const productionLine = productionName ? `«${productionName}» resta com'è.` : null;

  return (
    <div className="space-y-4">
      <DangerZone
        title="Rimuovi l'app"
        description="Il progetto e i suoi database restano"
        actionLabel="Rimuovi app"
        confirm={{
          title: "Rimuovere l'app?",
          confirmLabel: "Rimuovi",
          description:
            "Processo, file, immagini Docker e cronologia dei deploy verranno eliminati. Il progetto e i suoi database restano.",
        }}
        onConfirm={async () => {
          const res = await fetch(api(`/api/projects/${project.id}/app`), { method: "DELETE" });
          if (res.ok) {
            toast.success("App rimossa");
            router.push(href("/home"));
          } else {
            toast.error(MSG.removeFailed);
          }
        }}
      />

      <Panel className="border-danger/30 space-y-3">
        <div className="min-w-0">
          <h2 className="text-foreground text-sm font-medium">Elimina il progetto</h2>
          <p className="text-muted mt-0.5 text-xs">
            Va nel cestino: si ferma e sparisce dalle liste, e per 7 giorni lo rimetti com&apos;era con un clic.
          </p>
        </div>

        {members.length > 0 && (
          <div className="space-y-2">
            <p className="text-muted text-xs leading-relaxed">
              Il progetto ha {members.length === 1 ? "un ambiente" : `${members.length} ambienti`}, che eseguono il suo codice con le
              sue variabili: {members.map((m) => `${m.name} (${ENVIRONMENT_LABEL[m.environment ?? "staging"].toLowerCase()})`).join(", ")}.
            </p>
            <CheckboxField
              isSelected={deleteEnvironments}
              onChange={setDeleteEnvironments}
              label={
                <span className="text-muted text-xs leading-relaxed">
                  Elimina anche {members.length === 1 ? "l'ambiente" : "gli ambienti"}: lo staging va nel cestino con il progetto, le
                  anteprime si eliminano e tornano al prossimo push.{" "}
                  <strong className="text-foreground">Senza la spunta il progetto non si può eliminare.</strong>
                </span>
              }
            />
          </div>
        )}
        {linkedServices.length > 0 && (
          <div className="space-y-3">
            <ul className="space-y-1.5">
              {linkedServices.map((service) => (
                <LinkedServiceDelete key={service.id} service={service} onDeleted={refreshServices} />
              ))}
            </ul>
            <CheckboxField
              isSelected={deleteServices}
              onChange={setDeleteServices}
              label={
                <span className="text-muted text-xs leading-relaxed">
                  Elimina anche {linkedServices.length === 1 ? "il database collegato" : `i ${linkedServices.length} database collegati`}:
                  vanno nel cestino con il progetto, con i loro dati. Senza la spunta restano come database autonomi, con i loro volumi.
                </span>
              }
            />
          </div>
        )}

        <div className="flex flex-wrap items-center gap-2">
          <Button variant="danger" size="sm" isDisabled={members.length > 0 && !deleteEnvironments} onPress={() => setAsking("trash")}>
            Sposta nel cestino
          </Button>
          <Button
            variant="ghost"
            size="sm"
            className="text-danger"
            isDisabled={members.length > 0 && !deleteEnvironments}
            onPress={() => setAsking("purge")}
          >
            Elimina subito per sempre
          </Button>
        </div>

        <ConfirmDialog
          isOpen={asking === "trash"}
          onOpenChange={(open) => setAsking(open ? "trash" : null)}
          title={`Spostare «${project.name}» nel cestino?`}
          description={[
            trashPromise(purgeAfterFromNow()),
            deleteServices
              ? "I database collegati vanno nel cestino con lui."
              : linkedServices.length > 0
                ? "I database collegati restano, come database autonomi."
                : null,
            environmentsLine,
            productionLine,
          ]
            .filter(Boolean)
            .join(" ")}
          confirmLabel="Sposta nel cestino"
          destructive
          onConfirm={async () => {
            const res = await fetch(api(`/api/projects/${project.id}${query(false)}`), { method: "DELETE" });
            const data = (await res.json().catch(() => ({}))) as { error?: string; trashId?: string };
            if (!res.ok || !data.trashId) {
              toast.error(data.error ?? MSG.deleteFailed);
              return false;
            }
            announceTrashed(project.name, data.trashId, api, () => router.push(href(`/projects/${project.id}`)));
            router.push(href("/home"));
          }}
        />

        <ConfirmDialog
          isOpen={asking === "purge"}
          onOpenChange={(open) => setAsking(open ? "purge" : null)}
          title={`Eliminare per sempre «${project.name}»?`}
          description={[
            deleteServices
              ? "Senza passare dal cestino: processi, container, immagini e cronologia si eliminano adesso, insieme ai database collegati e ai loro dati. Non si può annullare."
              : linkedServices.length > 0
                ? "Senza passare dal cestino: processi, file, immagini e cronologia si eliminano adesso. I database collegati restano, con i loro dati. Non si può annullare."
                : "Senza passare dal cestino: processi, file, immagini e cronologia dei deploy si eliminano adesso. Non si può annullare.",
            environmentsLine,
            productionLine,
          ]
            .filter(Boolean)
            .join(" ")}
          confirmLabel="Elimina per sempre"
          confirmText={project.name}
          destructive
          onConfirm={async () => {
            const res = await fetch(api(`/api/projects/${project.id}${query(true)}`), { method: "DELETE" });
            if (res.ok) {
              toast.success("Progetto eliminato per sempre");
              router.push(href("/home"));
            } else {
              const data = (await res.json().catch(() => ({}))) as { error?: string };
              toast.error(data.error ?? MSG.deleteFailed);
              return false;
            }
          }}
        />
      </Panel>
    </div>
  );
}
