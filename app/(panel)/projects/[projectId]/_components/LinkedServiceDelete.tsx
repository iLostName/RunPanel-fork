"use client";

import { useState } from "react";
import Link from "next/link";
import { Icon } from "@iconify/react";
import { toast } from "@/lib/toast";
import { DeleteButton } from "@/components/ui/DangerAction";
import { CheckboxField } from "@/components/ui/CheckboxField";
import { announceTrashed } from "@/components/trash/trash-client";
import { serviceLabel } from "@/lib/service-env";
import { engineIcon } from "@/lib/service-versions";
import { serviceDisplayName } from "@/lib/service-name";
import { purgeAfterFromNow, serviceTrashPromise } from "@/lib/trash";
import { useNodeApi, useServerHref } from "@/lib/hooks/useNode";

export interface LinkedServiceRow {
  id: string;
  name: string;
  type: string;
  project_id: string | null;
}

/**
 * One linked service, to put in the trash from the project's own settings.
 *
 * The same choice the service's page offers — when the trash is emptied, the
 * container only, or the container and its data — but reachable from where the
 * project is being taken apart, so "remove this one database and keep the
 * rest" does not require leaving the page. The checkbox lives in the dialog
 * rather than beside the row: a row of pre-armed "also delete the data"
 * switches is a row of accidents.
 */
export function LinkedServiceDelete({
  service,
  onDeleted,
}: {
  service: LinkedServiceRow;
  onDeleted: () => void;
}) {
  const api = useNodeApi();
  const href = useServerHref();
  const [deleteData, setDeleteData] = useState(false);
  const name = serviceDisplayName(service);

  return (
    <li className="flex items-center gap-2">
      <Icon
        icon={engineIcon(service.type)}
        width={16}
        className="text-muted shrink-0"
        aria-hidden
      />
      <Link
        href={href(`/services/${service.id}`)}
        className="text-foreground hover:text-accent min-w-0 truncate text-sm transition-colors"
      >
        {name}
      </Link>
      <span className="text-muted text-meta">{serviceLabel(service.type)}</span>
      <span className="ml-auto shrink-0">
        <DeleteButton
          label={`Sposta ${name} nel cestino`}
          // Cancel must disarm it: reopening should never find "delete the
          // volume" already ticked.
          onClose={() => setDeleteData(false)}
          confirm={{
            title: `Spostare «${name}» nel cestino?`,
            confirmLabel: "Sposta nel cestino",
            description: (
              <>
                {serviceTrashPromise(purgeAfterFromNow(), deleteData)} Intanto il progetto non riceve più la sua variabile dal
                prossimo avvio.
                <CheckboxField
                  className="mt-3"
                  isSelected={deleteData}
                  onChange={setDeleteData}
                  label={
                    <span className="text-xs leading-relaxed">
                      Quando si elimina per sempre, elimina anche il volume con i dati.{" "}
                      <strong className="text-foreground">Dopo non è recuperabile.</strong>
                    </span>
                  }
                />
              </>
            ),
          }}
          onConfirm={async () => {
            const res = await fetch(
              api(`/api/services/${service.id}${deleteData ? "?deleteData=true" : ""}`),
              { method: "DELETE" }
            );
            const data = (await res.json().catch(() => ({}))) as { error?: string; trashId?: string };
            if (res.ok && data.trashId) {
              announceTrashed(name, data.trashId, api, onDeleted);
              setDeleteData(false);
              onDeleted();
            } else {
              toast.error(data.error ?? "Eliminazione non riuscita");
            }
          }}
        />
      </span>
    </li>
  );
}
