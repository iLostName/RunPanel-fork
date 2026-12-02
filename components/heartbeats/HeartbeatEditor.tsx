"use client";

import { useState } from "react";
import { Input, Label, TextField } from "@heroui/react";
import { toast } from "@/lib/toast";
import { MSG } from "@/lib/copy";
import {
  GRACE_CHOICES,
  GRACE_DEFAULT_SEC,
  PERIOD_CHOICES,
  PERIOD_DEFAULT_SEC,
  graceWords,
  periodWords,
  type HeartbeatScheduleKind,
} from "@/lib/heartbeat-rules";
import { capitalize } from "@/lib/schedule";
import { FormDialog } from "@/components/ui/FormDialog";
import { FieldHint } from "@/components/ui/Hint";
import { SchedulePicker } from "@/components/ui/SchedulePicker";
import { Segmented } from "@/components/ui/Segmented";
import { SelectField } from "@/components/ui/SelectField";
import type { HeartbeatView } from "@/services/heartbeats/store";
import type { HeartbeatsResponse } from "@/services/heartbeats/views";

const NO_PROJECT = "__none__";

const KINDS = [
  { value: "period" as HeartbeatScheduleKind, label: "A intervalli" },
  { value: "cron" as HeartbeatScheduleKind, label: "A orari fissi" },
];

/**
 * Creating or editing a check of the cron jobs: a name, the project it
 * belongs to, how often the job runs and how late it may be. «A intervalli»
 * for a job that runs every so often, «A orari fissi» for a crontab line —
 * the backups' own `SchedulePicker`, its expression under Avanzate.
 */
export function HeartbeatEditor({
  check,
  info,
  apiFor,
  fixedProjectId,
  onClose,
  onSaved,
}: {
  /** Null when creating. */
  check: HeartbeatView | null;
  info: Pick<HeartbeatsResponse, "projects" | "canCreateUnlinked" | "panelTimeZone">;
  apiFor: (path: string) => string;
  /** On a project's page: the check is that project's, and the choice is not offered. */
  fixedProjectId?: string;
  onClose: () => void;
  onSaved: (saved: HeartbeatView, created: boolean) => void;
}) {
  const [name, setName] = useState(check?.name ?? "");
  const [projectId, setProjectId] = useState<string>(check ? (check.projectId ?? NO_PROJECT) : (fixedProjectId ?? info.projects[0]?.id ?? NO_PROJECT));
  const [kind, setKind] = useState<HeartbeatScheduleKind>(check?.scheduleKind ?? "period");
  const [periodSec, setPeriodSec] = useState(check?.periodSec ?? PERIOD_DEFAULT_SEC);
  const [cron, setCron] = useState(check?.cron ?? "0 3 * * *");
  const [timezone, setTimezone] = useState<string | null>(check?.timezone ?? null);
  const [graceSec, setGraceSec] = useState(check?.graceSec ?? GRACE_DEFAULT_SEC);
  const [cronError, setCronError] = useState<string | null>(null);

  // A check already attached to a project this account no longer manages keeps it, shown.
  const projectOptions = [
    ...(info.canCreateUnlinked || check?.projectId === null ? [{ value: NO_PROJECT, label: "Nessun progetto" }] : []),
    ...info.projects.map((project) => ({ value: project.id, label: project.name })),
    ...(check?.projectId && !info.projects.some((project) => project.id === check.projectId)
      ? [{ value: check.projectId, label: check.projectName ?? "Progetto" }]
      : []),
  ];
  const periods = [...new Set<number>([...PERIOD_CHOICES, periodSec])].sort((a, b) => a - b);
  const graces = [...new Set<number>([...GRACE_CHOICES, graceSec])].sort((a, b) => a - b);

  const problem = !name.trim()
    ? "Dai un nome al controllo"
    : projectId === NO_PROJECT && !info.canCreateUnlinked && check?.projectId !== null
      ? "Scegli il progetto"
      : kind === "cron" && (!cron || cronError)
        ? (cronError ?? "Scegli quando gira")
        : null;

  async function submit(): Promise<boolean> {
    if (problem) {
      toast.error(problem);
      return false;
    }
    const payload = {
      name: name.trim(),
      ...(fixedProjectId ? {} : { projectId: projectId === NO_PROJECT ? null : projectId }),
      ...(fixedProjectId && !check ? { projectId: fixedProjectId } : {}),
      scheduleKind: kind,
      periodSec: kind === "period" ? periodSec : null,
      cron: kind === "cron" ? cron : null,
      timezone: kind === "cron" ? timezone : null,
      graceSec,
    };
    try {
      const res = await fetch(apiFor(check ? `/api/heartbeats/${check.id}` : "/api/heartbeats"), {
        method: check ? "PATCH" : "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(payload),
      });
      const body = await res.json().catch(() => ({}));
      if (!res.ok || !body.check) {
        toast.error(body.error ?? (check ? MSG.saveFailed : MSG.createFailed));
        return false;
      }
      toast.success(check ? "Controllo salvato" : "Controllo creato: copia l'indirizzo nel tuo cron");
      onSaved(body.check as HeartbeatView, !check);
      return true;
    } catch {
      toast.error(MSG.unreachable);
      return false;
    }
  }

  return (
    <FormDialog
      isOpen
      onOpenChange={(open) => !open && onClose()}
      title={check ? `Modifica «${check.name}»` : "Nuovo controllo"}
      description="Il lavoro chiama un indirizzo ogni volta che gira. Se la chiamata non arriva in tempo, ti avviso."
      submitLabel={check ? "Salva" : "Crea il controllo"}
      isSubmitDisabled={Boolean(problem)}
      wide
      onSubmit={submit}
    >
      <TextField value={name} onChange={setName}>
        <Label>Nome</Label>
        <Input placeholder="Backup della notte" maxLength={80} />
      </TextField>

      {!fixedProjectId && projectOptions.length > 0 && (
        <div>
          <SelectField label="Progetto" value={projectId} onChange={setProjectId} options={projectOptions} />
          <FieldHint>
            Chi può vedere il progetto vede anche il controllo. Se il progetto viene eliminato, il controllo resta e il suo
            indirizzo continua a rispondere.
          </FieldHint>
        </div>
      )}

      <div className="border-separator space-y-4 border-t pt-4">
        <p className="text-foreground text-sm font-medium">Quando gira</p>
        <Segmented label="Come gira" value={kind} onChange={setKind} options={KINDS} />
        {kind === "period" ? (
          <SelectField
            label="Ogni quanto"
            value={String(periodSec)}
            onChange={(value) => setPeriodSec(Number(value))}
            options={periods.map((seconds) => ({ value: String(seconds), label: capitalize(periodWords(seconds)) }))}
          />
        ) : (
          <SchedulePicker
            value={cron}
            onChange={setCron}
            timeZone={timezone}
            onTimeZoneChange={setTimezone}
            panelTimeZone={info.panelTimeZone}
            allowManual={false}
            onValidityChange={setCronError}
            previewPath="/api/backups/cron-preview"
          />
        )}
      </div>

      <div>
        <SelectField
          label="Tolleranza"
          value={String(graceSec)}
          onChange={(value) => setGraceSec(Number(value))}
          options={graces.map((seconds) => ({ value: String(seconds), label: graceWords(seconds) }))}
        />
        <FieldHint>
          Quanto può tardare la chiamata prima che ti avvisi. Vale anche per un lavoro che segnala l&apos;inizio: se la fine non
          arriva entro la tolleranza, è fermo.
        </FieldHint>
      </div>
    </FormDialog>
  );
}
