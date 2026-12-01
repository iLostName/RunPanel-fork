"use client";

import { useEffect, useState } from "react";
import { Button, Input, TextArea, TextField } from "@heroui/react";
import { Icon } from "@iconify/react";
import { Badge } from "@/components/ui/Badge";
import { ConfirmDialog } from "@/components/ui/ConfirmDialog";
import { CopyField } from "@/components/ui/CopyField";
import { Field } from "@/components/ui/Field";
import { FieldHint, Hint } from "@/components/ui/Hint";
import { Panel, PanelHeader } from "@/components/ui/Panel";
import { formatRelative } from "@/lib/format";
import { NOTE_MAX } from "@/lib/maintenance-page";
import { toast } from "@/lib/toast";
import { useNodeApi } from "@/lib/hooks/useNode";
import type { MaintenanceView } from "./types";

/** `2026-11-22T18:00` in the browser's own time, as a `datetime-local` field holds it. */
export function toLocalInput(iso: string | null): string {
  if (!iso) return "";
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) return "";
  const pad = (n: number) => String(n).padStart(2, "0");
  return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}T${pad(date.getHours())}:${pad(date.getMinutes())}`;
}

/** The field's local time back to an instant; empty is "not said". */
export function fromLocalInput(local: string): string | null {
  if (!local) return null;
  const time = new Date(local).getTime();
  return Number.isNaN(time) ? null : new Date(time).toISOString();
}

function inMinutes(minutes: number): string {
  // Rounded to the next five minutes: "18:05", not "18:03".
  const step = 5 * 60_000;
  return toLocalInput(new Date(Math.ceil((Date.now() + minutes * 60_000) / step) * step).toISOString());
}

function tomorrowAt(hour: number): string {
  const date = new Date();
  date.setDate(date.getDate() + 1);
  date.setHours(hour, 0, 0, 0);
  return toLocalInput(date.toISOString());
}

const QUICK_ENDS = [
  { label: "Tra 30 min", value: () => inMinutes(30) },
  { label: "Tra 1 ora", value: () => inMinutes(60) },
  { label: "Tra 3 ore", value: () => inMinutes(180) },
  { label: "Domani alle 9", value: () => tomorrowAt(9) },
];

/** What a toast says about nginx after a change it had to take. */
export function reportApplied(applied: MaintenanceView["applied"], done: string) {
  if (applied && !applied.ok) {
    toast.error(`Salvato, ma nginx non l'ha applicato: ${applied.message}`);
    return;
  }
  toast.success(done);
}

/**
 * The planned maintenance: the site closed to its visitors on purpose, with
 * the page in its place, while the owner works on it. An action like stopping
 * the app — its own buttons, never the save bar — and it reaches nginx
 * before the answer comes back.
 *
 * The note and the expected end live in the section above this one, because
 * the preview shows them as they are typed.
 */
export function PlannedPanel({
  projectId,
  view,
  note,
  onNoteChange,
  until,
  onUntilChange,
  onChanged,
}: {
  projectId: string;
  view: MaintenanceView;
  note: string;
  onNoteChange: (note: string) => void;
  /** The `datetime-local` value. */
  until: string;
  onUntilChange: (until: string) => void;
  onChanged: (view: MaintenanceView) => void;
}) {
  const api = useNodeApi();
  const [busy, setBusy] = useState<"start" | "update" | "end" | "rotate" | null>(null);
  const [confirmStart, setConfirmStart] = useState(false);
  const [confirmEnd, setConfirmEnd] = useState(false);
  const planned = view.planned;
  // Read once and then every half minute: "already past" and "in progress since" need a now that stays put between renders.
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    const timer = setInterval(() => setNow(Date.now()), 30_000);
    return () => clearInterval(timer);
  }, []);
  const served = view.hosts.filter((host) => host.served);
  const untilIso = fromLocalInput(until);
  const untilPast = untilIso !== null && Date.parse(untilIso) < now;
  const changed = planned.on && (note.trim() !== planned.note.trim() || untilIso !== planned.until);

  async function send(kind: "start" | "update" | "end"): Promise<boolean> {
    setBusy(kind);
    try {
      const res = await fetch(api(`/api/projects/${projectId}/maintenance/planned`), {
        method: "PUT",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(kind === "end" ? { on: false } : { on: true, note, until: untilIso }),
      });
      const body = await res.json().catch(() => ({}));
      if (!res.ok) throw new Error(body.error ?? "Operazione non riuscita");
      const next = body as MaintenanceView;
      onChanged(next);
      // What visitors see now, which is not the same as what was saved: without names or nginx, nothing yet.
      const live = next.proxy.ready && next.hosts.some((host) => host.served);
      reportApplied(
        next.applied,
        kind === "start"
          ? live
            ? "Manutenzione avviata: i visitatori vedono la pagina."
            : next.hosts.length === 0
              ? "Manutenzione avviata: varrà appena il progetto avrà un indirizzo."
              : "Manutenzione avviata: arriverà ai visitatori appena nginx è configurato."
          : kind === "end"
            ? live
              ? "Manutenzione terminata: il sito è di nuovo aperto a tutti."
              : "Manutenzione terminata."
            : "Manutenzione aggiornata."
      );
      return true;
    } catch (err) {
      toast.error(err instanceof Error ? err.message : "Operazione non riuscita");
      return false;
    } finally {
      setBusy(null);
    }
  }

  async function rotate() {
    setBusy("rotate");
    try {
      const res = await fetch(api(`/api/projects/${projectId}/maintenance/bypass`), { method: "POST" });
      const body = await res.json().catch(() => ({}));
      if (!res.ok) throw new Error(body.error ?? "Link non rigenerato");
      onChanged(body as MaintenanceView);
      reportApplied((body as MaintenanceView).applied, "Nuovo link creato: quello vecchio non fa più entrare.");
    } catch (err) {
      toast.error(err instanceof Error ? err.message : "Link non rigenerato");
    } finally {
      setBusy(null);
    }
  }

  const fields = (
    <div className="space-y-4">
      <Field label="Nota per i visitatori" hint="Facoltativa: compare sotto il messaggio, in evidenza.">
        <TextField value={note} onChange={onNoteChange} aria-label="Nota per i visitatori" isDisabled={!view.canOperate}>
          <TextArea rows={2} maxLength={NOTE_MAX} placeholder="Stiamo aggiornando il catalogo: torniamo entro sera." />
        </TextField>
      </Field>
      <Field
        label="Rientro previsto"
        hint={
          untilPast
            ? "È già passato: la pagina dirà «a momenti»."
            : "Facoltativo: la pagina mostra l'ora nel fuso di chi la visita e quanto manca."
        }
      >
        <div className="flex flex-wrap items-center gap-2">
          <TextField value={until} onChange={onUntilChange} aria-label="Rientro previsto" isDisabled={!view.canOperate} className="w-56">
            <Input type="datetime-local" />
          </TextField>
          {view.canOperate &&
            QUICK_ENDS.map((choice) => (
              <Button key={choice.label} size="sm" variant="ghost" onPress={() => onUntilChange(choice.value())}>
                {choice.label}
              </Button>
            ))}
          {until && view.canOperate && (
            <Button size="sm" variant="ghost" onPress={() => onUntilChange("")}>
              Nessuna
            </Button>
          )}
        </div>
      </Field>
    </div>
  );

  return (
    <Panel className={planned.on ? "border-warning/40 space-y-4" : "space-y-4"}>
      <PanelHeader
        title={
          <span className="inline-flex flex-wrap items-center gap-2">
            Modalità manutenzione
            {planned.on && (
              <Badge tone="warning" icon="solar:sledgehammer-linear">
                In corso{planned.since ? ` da ${formatRelative(planned.since).replace(/ fa$/, "")}` : ""}
              </Badge>
            )}
          </span>
        }
        description={
          planned.on
            ? "Il sito è chiuso ai visitatori: vedono la pagina di manutenzione anche se l'app risponde."
            : "Chiudi il sito mentre ci lavori: tutti vedranno la pagina di manutenzione, anche con l'app accesa. Tu entri con un link segreto."
        }
      />

      {fields}

      {planned.on && (
        <div className="space-y-2">
          <div className="flex items-baseline justify-between gap-2">
            <span className="text-foreground text-sm font-medium">Link per vedere il sito</span>
            {view.canEdit && (
              <Button size="sm" variant="ghost" isPending={busy === "rotate"} onPress={() => void rotate()}>
                <Icon icon="solar:restart-linear" width={14} aria-hidden />
                Nuovo link
              </Button>
            )}
          </div>
          {view.hosts.some((host) => host.bypassUrl) ? (
            <>
              {view.hosts
                .filter((host) => host.bypassUrl)
                .map((host) => (
                  <CopyField key={host.hostname} value={host.bypassUrl as string} label={host.hostname} wrap />
                ))}
              <FieldHint>
                Chi lo apre vede il sito vero, su quel dominio, per una settimana o finché crei un link nuovo. Dallo solo a
                chi ci lavora: chiunque lo riceva entra.
              </FieldHint>
            </>
          ) : (
            <FieldHint>
              {view.canOperate
                ? "Il link compare qui quando il progetto ha un indirizzo servito da nginx."
                : "Il link lo vede chi può avviare e fermare il progetto."}
            </FieldHint>
          )}
        </div>
      )}

      {!planned.on && view.hosts.length === 0 && (
        <Hint tone="warn">Il progetto non ha ancora un indirizzo: la manutenzione si può avviare, ma vale da quando ne avrà uno.</Hint>
      )}

      {view.canOperate ? (
        <div className="flex flex-wrap gap-2">
          {planned.on ? (
            <>
              <Button variant="primary" isPending={busy === "end"} isDisabled={busy !== null && busy !== "end"} onPress={() => setConfirmEnd(true)}>
                <Icon icon="solar:play-circle-linear" width={16} aria-hidden />
                Termina la manutenzione
              </Button>
              {changed && (
                <Button variant="secondary" isPending={busy === "update"} isDisabled={busy !== null && busy !== "update"} onPress={() => void send("update")}>
                  Aggiorna nota e rientro
                </Button>
              )}
            </>
          ) : (
            <Button variant="primary" isPending={busy === "start"} onPress={() => setConfirmStart(true)}>
              <Icon icon="solar:sledgehammer-linear" width={16} aria-hidden />
              Metti in manutenzione
            </Button>
          )}
        </div>
      ) : (
        <FieldHint>La manutenzione la avvia e la termina chi può avviare e fermare il progetto.</FieldHint>
      )}

      <ConfirmDialog
        isOpen={confirmStart}
        onOpenChange={setConfirmStart}
        title="Mettere il sito in manutenzione?"
        description={
          <>
            {served.length === 0
              ? "Appena il progetto avrà un indirizzo, chi lo apre vedrà la pagina di manutenzione. "
              : view.proxy.ready
                ? `Da subito chi apre ${served.map((host) => host.hostname).join(", ")} vede la pagina di manutenzione, anche se l'app è accesa. `
                : `Appena nginx sarà configurato, chi apre ${served.map((host) => host.hostname).join(", ")} vedrà la pagina di manutenzione. `}
            L&apos;app non viene fermata. Tu entri con il link segreto che compare qui dopo.
          </>
        }
        confirmLabel="Metti in manutenzione"
        onConfirm={() => send("start")}
      />
      <ConfirmDialog
        isOpen={confirmEnd}
        onOpenChange={setConfirmEnd}
        title="Riaprire il sito?"
        description="I visitatori tornano a vedere il sito. Se l'app non risponde, vedranno di nuovo la pagina di manutenzione finché non riparte."
        confirmLabel="Termina la manutenzione"
        onConfirm={() => send("end")}
      />
    </Panel>
  );
}
