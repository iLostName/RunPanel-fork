"use client";

import { useEffect, useState } from "react";
import { Button } from "@heroui/react";
import { Icon } from "@iconify/react";
import { toast } from "@/lib/toast";
import { MSG } from "@/lib/copy";
import { formatBytes, formatRelative } from "@/lib/format";
import { useResource } from "@/lib/hooks/useResource";
import { useNodeApi } from "@/lib/hooks/useNode";
import { Panel, PanelHeader } from "@/components/ui/Panel";
import { ConfirmDialog } from "@/components/ui/ConfirmDialog";
import { Advanced, Technical } from "@/components/ui/Technical";
import { cn } from "@/lib/utils";
import { phaseIndex, phaseSteps } from "@/lib/data-copy/text";
import { DATA_COPY_STARTED, DataCopyDialog } from "./DataCopyDialog";
import type { DataCopyOverview, DataCopyRun, Project } from "./types";

/**
 * «Dati di produzione» on a staging's or a preview's overview: the copy under
 * way, step by step, with «Annulla»; otherwise how the last one went; and the
 * button that opens the dialog. It follows a copy by asking the server every
 * two seconds while one runs, and not at all otherwise.
 */
export function DataCopyPanel({
  project,
  open,
  onOpenChange,
}: {
  project: Project;
  open: boolean;
  onOpenChange: (open: boolean) => void;
}) {
  const api = useNodeApi();
  const [polling, setPolling] = useState(false);
  const [started, setStarted] = useState<string | null>(null);
  const [cancelOpen, setCancelOpen] = useState(false);
  const { data, refresh } = useResource<DataCopyOverview>(api(`/api/projects/${project.id}/data-copy`), {
    intervalMs: polling || started ? 2_000 : 0,
  });

  // A copy started from the header's «Altro»: followed here as one started from this panel.
  useEffect(() => {
    const onStarted = (event: Event) => {
      const copyId = (event as CustomEvent<string>).detail;
      if (typeof copyId === "string") setStarted(copyId);
      void refresh();
    };
    window.addEventListener(DATA_COPY_STARTED, onStarted);
    return () => window.removeEventListener(DATA_COPY_STARTED, onStarted);
  }, [refresh]);

  const latest = data?.copies[0] ?? null;
  const running = latest?.status === "running";
  // Adjusted while rendering, as React suggests for state that follows data:
  // the poll runs exactly while a copy does.
  if (running !== polling) setPolling(running);
  if (started && data?.copies.some((copy) => copy.id === started && copy.status !== "running")) setStarted(null);

  if (!data || data.blocker) return null;

  async function cancel() {
    if (!latest) return false;
    const res = await fetch(api(`/api/projects/${project.id}/data-copy/${latest.id}`), { method: "DELETE" });
    const body = await res.json().catch(() => ({}));
    if (!res.ok) {
      toast.error(body.error ?? MSG.updateFailed);
      return false;
    }
    toast.success("Copia in annullamento");
    void refresh();
  }

  return (
    <Panel className="space-y-3">
      <PanelHeader
        title="Dati di produzione"
        description="Copia in questo ambiente i dati della produzione, anonimizzati con le regole."
        actions={
          running ? (
            <Button variant="ghost" size="sm" onPress={() => setCancelOpen(true)}>
              Annulla la copia
            </Button>
          ) : (
            <Button variant="secondary" size="sm" isDisabled={data.sources.length === 0} onPress={() => onOpenChange(true)}>
              <Icon icon="solar:database-linear" width={16} aria-hidden />
              Copia i dati da produzione
            </Button>
          )
        }
      />

      {latest && running && <Progress copy={latest} kind={data.environment.kind} />}
      {latest && !running && <LastCopy copy={latest} />}
      {!latest && <p className="text-muted text-sm">Nessuna copia ancora.</p>}

      {latest && (
        <Technical>
          <Advanced title="Log dell'ultima copia" defaultExpanded={false}>
            <CopyLog projectId={project.id} copyId={latest.id} running={running} />
          </Advanced>
        </Technical>
      )}

      {open && (
        <DataCopyDialog
          projectId={project.id}
          isOpen={open}
          onOpenChange={onOpenChange}
          onStarted={(copyId) => {
            setStarted(copyId);
            onOpenChange(false);
            void refresh();
          }}
        />
      )}

      <ConfirmDialog
        isOpen={cancelOpen}
        onOpenChange={setCancelOpen}
        title="Annullare la copia?"
        description="Quello che non è ancora stato scritto resta com'era. Se la copia ha già cominciato a scrivere, il database dell'ambiente viene svuotato: mai mezza copia."
        confirmLabel="Annulla la copia"
        cancelLabel="Continua"
        destructive
        onConfirm={cancel}
      />
    </Panel>
  );
}

function Progress({ copy, kind }: { copy: DataCopyRun; kind: string | null }) {
  const steps = phaseSteps(kind, copy.plain);
  const at = phaseIndex(copy.phase);
  return (
    <ol className="space-y-1.5">
      {steps.map((step, index) => {
        const done = index < at;
        const current = index === at;
        return (
          <li key={step.phase} className="flex items-center gap-2 text-sm">
            <Icon
              icon={done ? "solar:check-circle-bold" : current ? "solar:refresh-linear" : "solar:record-circle-linear"}
              width={16}
              className={cn("shrink-0", done ? "text-success" : current ? "text-accent motion-safe:animate-spin" : "text-muted")}
              aria-hidden
            />
            <span className={current || done ? "text-foreground" : "text-muted"}>{step.label}</span>
            {current && (copy.phase === "dump" || copy.phase === "transform") && copy.bytesDone ? (
              <span className="text-muted text-xs">
                {formatBytes(copy.bytesDone)}
                {copy.bytesTotal ? ` di circa ${formatBytes(copy.bytesTotal)}` : ""}
              </span>
            ) : null}
          </li>
        );
      })}
    </ol>
  );
}

function LastCopy({ copy }: { copy: DataCopyRun }) {
  const when = formatRelative(copy.finishedAt ?? copy.startedAt);
  if (copy.status === "success") {
    return (
      <div className="space-y-1 text-sm">
        <p>
          <span className="text-foreground">Ultima copia {when}:</span> <span className="text-muted">{copy.outcome}</span>
        </p>
        {/* The data arrived; the app may not have come back. */}
        {copy.error && <p className="text-warning">{copy.error}</p>}
      </div>
    );
  }
  if (copy.status === "cancelled") return <p className="text-muted text-sm">Ultima copia annullata {when}.</p>;
  return (
    <p className="text-sm">
      <span className="text-danger">Ultima copia non riuscita {when}:</span> <span className="text-muted">{copy.error}</span>
    </p>
  );
}

function CopyLog({ projectId, copyId, running }: { projectId: string; copyId: string; running: boolean }) {
  const api = useNodeApi();
  const { data } = useResource<DataCopyRun>(api(`/api/projects/${projectId}/data-copy/${copyId}?log=1`), { intervalMs: running ? 3_000 : 0 });
  if (!data) return <p className="text-muted text-xs">Carico…</p>;
  return (
    <pre className="text-muted max-h-64 overflow-auto font-mono text-xs leading-relaxed whitespace-pre-wrap">
      {data.log?.trim() || "Il log è vuoto."}
    </pre>
  );
}
