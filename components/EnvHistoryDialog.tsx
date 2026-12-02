"use client";

import { useState } from "react";
import { Button, Modal } from "@heroui/react";
import { Icon } from "@iconify/react";
import { Badge, type BadgeTone } from "@/components/ui/Badge";
import { EmptyState } from "@/components/ui/EmptyState";
import { Hint } from "@/components/ui/Hint";
import { SheetGrip } from "@/components/ui/SheetGrip";
import { SkeletonBlock } from "@/components/ui/Skeletons";
import { Technical } from "@/components/ui/Technical";
import {
  KEEP_VERSIONS,
  REASON_LABEL,
  changeSummary,
  versionsCount,
  type ChangeKind,
  type ChangeView,
  type VersionDetail,
  type VersionSummary,
} from "@/lib/env-history";
import { MSG } from "@/lib/copy";
import { formatRelative, formatWhen } from "@/lib/format";
import { useResource } from "@/lib/hooks/useResource";
import { useNodeApi } from "@/lib/hooks/useNode";
import { outsideToasts, toast } from "@/lib/toast";
import { cn } from "@/lib/utils";

/** What a restore answered: a group's says how many projects it reaches. */
export interface RestoreResult {
  changed: boolean;
  affected?: number;
}

const CHANGE: Record<ChangeKind, { label: string; tone: BadgeTone }> = {
  added: { label: "Aggiunta", tone: "success" },
  changed: { label: "Cambiata", tone: "warning" },
  removed: { label: "Tolta", tone: "danger" },
};

type Step = { kind: "browse" } | { kind: "restore"; version: VersionSummary } | { kind: "clear" };

/**
 * The history of one list of variables — a project's, its previews', a
 * group's: who changed what and when, a version opened, and putting one back.
 *
 * Values arrive masked; "Mostra i valori" asks again with `reveal`, and only
 * for whoever may already see them. Restoring and emptying ask first, inside
 * this same dialog: one window, the confirmation where the choice was made.
 */
export function EnvHistoryDialog({
  title,
  base,
  canReveal,
  canWrite,
  unsaved = false,
  onRestored,
  onClose,
}: {
  title: string;
  /** The history's endpoint: `/api/projects/<id>/env/history` and its siblings. */
  base: string;
  /** May see the values today: managing the project, or the permission for a group. */
  canReveal: boolean;
  /** May restore a version and empty the history. */
  canWrite: boolean;
  /** The editor behind the dialog has changes not saved: a restore replaces them. */
  unsaved?: boolean;
  /** After a restore, for the page to read the variables again. The dialog closes after it. */
  onRestored: (result: RestoreResult) => void | Promise<void>;
  onClose: () => void;
}) {
  const api = useNodeApi();
  const list = useResource<{ versions: VersionSummary[] }>(api(base));
  const versions = list.data?.versions ?? [];
  const [picked, setPicked] = useState<string | null>(null);
  const [reveal, setReveal] = useState(false);
  const [step, setStep] = useState<Step>({ kind: "browse" });
  const [pending, setPending] = useState(false);

  const selected = versions.find((v) => v.id === picked) ?? versions[0] ?? null;
  const query = reveal && canReveal ? "?reveal=true" : "";
  const detail = useResource<VersionDetail>(selected && step.kind === "browse" ? api(`${base}/${selected.id}${query}`) : null);
  const shown = detail.data && detail.data.version.id === selected?.id ? detail.data : null;
  const restoring = step.kind === "restore" ? step.version : null;
  const preview = useResource<VersionDetail>(
    restoring ? api(`${base}/${restoring.id}?against=current${reveal && canReveal ? "&reveal=true" : ""}`) : null
  );
  const previewShown = preview.data && preview.data.version.id === restoring?.id ? preview.data : null;
  const seqTime = new Map(versions.map((v) => [v.seq, v.at]));

  async function restore(version: VersionSummary) {
    setPending(true);
    try {
      const res = await fetch(api(`${base}/${version.id}/restore`), { method: "POST" });
      const body = await res.json().catch(() => ({}));
      if (!res.ok) {
        toast.error(body.error ?? MSG.saveFailed);
        return;
      }
      if (body.changed === false) toast.success("Le variabili erano già così: niente da ripristinare");
      else toast.success("Versione ripristinata", { description: "Vale dal prossimo deploy o riavvio." });
      // Done: the page reads the variables again and the editor starts over from them.
      await onRestored({ changed: body.changed !== false, affected: typeof body.affected === "number" ? body.affected : undefined });
      onClose();
    } catch {
      toast.error(MSG.unreachable);
    } finally {
      setPending(false);
    }
  }

  async function clear() {
    setPending(true);
    try {
      const res = await fetch(api(base), { method: "DELETE" });
      const body = await res.json().catch(() => ({}));
      if (!res.ok) {
        toast.error(body.error ?? MSG.deleteFailed);
        return;
      }
      toast.success("Cronologia svuotata");
      setPicked(null);
      setStep({ kind: "browse" });
      await list.refresh();
    } catch {
      toast.error(MSG.unreachable);
    } finally {
      setPending(false);
    }
  }

  return (
    <Modal.Backdrop isOpen onOpenChange={(open) => !open && !pending && onClose()} shouldCloseOnInteractOutside={outsideToasts}>
      <Modal.Container>
        <Modal.Dialog className="max-w-3xl">
          <SheetGrip disabled={pending} />
          <Modal.Header>
            <Modal.Heading>
              {step.kind === "restore" ? "Ripristinare questa versione?" : step.kind === "clear" ? "Svuotare la cronologia?" : title}
            </Modal.Heading>
          </Modal.Header>
          <Modal.Body className="space-y-4">
            {step.kind === "clear" && (
              <div className="text-muted space-y-2 text-sm">
                <p>Un valore tolto resta nella cronologia. Svuotala se hai cancellato un segreto che non deve restare da nessuna parte.</p>
                <p>Le variabili restano come sono.</p>
              </div>
            )}

            {restoring && (
              <div className="space-y-3">
                <p className="text-muted text-sm">
                  Le variabili tornano come dopo questa modifica. Vale dal prossimo deploy o riavvio.
                  {unsaved && " Le modifiche non salvate nella scheda vanno perse."}
                </p>
                {!previewShown ? (
                  preview.error ? (
                    <p className="text-danger text-sm">Non riesco a leggere cosa cambierebbe: {preview.error}</p>
                  ) : (
                    <SkeletonBlock className="h-16" />
                  )
                ) : previewShown.changes.length === 0 ? (
                  <p className="text-sm">Le variabili sono già così: non cambia niente.</p>
                ) : (
                  <div className="space-y-2">
                    <p className="text-foreground text-sm font-medium">
                      Rispetto ad adesso: {changeSummary(namesOf(previewShown.changes))}
                    </p>
                    <ChangeList changes={previewShown.changes} beforeLabel="Adesso" afterLabel="Dopo il ripristino" />
                  </div>
                )}
              </div>
            )}

            {step.kind === "browse" && (
              <>
                {!list.data ? (
                  list.error ? (
                    <p className="text-danger text-sm">Non riesco a leggere la cronologia: {list.error}</p>
                  ) : (
                    <SkeletonBlock className="h-40" />
                  )
                ) : versions.length === 0 ? (
                  <EmptyState
                    icon="solar:history-linear"
                    title="Ancora nessuna versione"
                    description="Ogni salvataggio che cambia qualcosa lascia qui una versione: chi, quando e cosa."
                  />
                ) : (
                  <>
                    <p className="text-muted text-meta">
                      {versionsCount(versions.length)}. Restano le ultime {KEEP_VERSIONS}: ogni salvataggio che cambia qualcosa ne aggiunge una.
                    </p>
                    <ul className="border-border divide-separator max-h-60 divide-y overflow-auto rounded-[var(--radius)] border" aria-label="Versioni">
                      {versions.map((version) => (
                        <li key={version.id}>
                          <button
                            type="button"
                            onClick={() => setPicked(version.id)}
                            aria-current={version.id === selected?.id ? "true" : undefined}
                            className={cn(
                              "hover:bg-surface-hover flex w-full flex-col items-start gap-0.5 px-3 py-2 text-left text-xs transition-colors",
                              version.id === selected?.id && "bg-surface-secondary"
                            )}
                          >
                            <span className="flex w-full flex-wrap items-center gap-x-2">
                              <span className="text-foreground font-medium">
                                {version.reason === "initial" ? "Stato iniziale" : (version.author ?? "Autore sconosciuto")}
                              </span>
                              <span className="text-muted" title={formatWhen(version.at)}>
                                {formatRelative(version.at)}
                              </span>
                              <Technical>
                                <span className="text-muted font-mono">
                                  v{version.seq} · {REASON_LABEL[version.reason]}
                                  {version.restoredFrom !== null && ` · da v${version.restoredFrom}`}
                                </span>
                              </Technical>
                            </span>
                            <span className="text-muted">{versionLine(version, seqTime)}</span>
                          </button>
                        </li>
                      ))}
                    </ul>
                  </>
                )}

                {selected && (
                  <div className="space-y-3">
                    <div className="flex flex-wrap items-center gap-2">
                      <span className="text-foreground min-w-0 flex-1 text-sm font-medium">
                        {selected.reason === "initial" ? "Le variabili com'erano" : "Cosa è cambiato"}
                      </span>
                      {canReveal && shown?.readable !== false && (
                        <Button variant="ghost" size="sm" onPress={() => setReveal((on) => !on)}>
                          <Icon icon={reveal ? "solar:eye-closed-linear" : "solar:eye-linear"} width={16} aria-hidden />
                          {reveal ? "Nascondi i valori" : "Mostra i valori"}
                        </Button>
                      )}
                      {canWrite && shown?.readable !== false && (
                        <Button variant="outline" size="sm" onPress={() => setStep({ kind: "restore", version: selected })}>
                          <Icon icon="solar:undo-left-linear" width={16} aria-hidden />
                          Ripristina questa versione
                        </Button>
                      )}
                    </div>
                    {!shown ? (
                      detail.error ? (
                        <p className="text-danger text-sm">Non riesco a leggere questa versione: {detail.error}</p>
                      ) : (
                        <SkeletonBlock className="h-20" />
                      )
                    ) : (
                      <VersionBody detail={shown} />
                    )}
                  </div>
                )}
              </>
            )}
          </Modal.Body>
          <Modal.Footer className="flex-wrap justify-end gap-2">
            {step.kind === "browse" ? (
              <>
                {canWrite && versions.length > 0 && (
                  <Button variant="ghost" className="text-danger mr-auto" onPress={() => setStep({ kind: "clear" })}>
                    <Icon icon="solar:trash-bin-minimalistic-linear" width={16} aria-hidden />
                    Svuota la cronologia
                  </Button>
                )}
                <Button onPress={onClose}>Chiudi</Button>
              </>
            ) : (
              <>
                <Button variant="ghost" isDisabled={pending} onPress={() => setStep({ kind: "browse" })}>
                  Annulla
                </Button>
                {restoring ? (
                  <Button isPending={pending} isDisabled={!previewShown || previewShown.changes.length === 0} onPress={() => void restore(restoring)}>
                    Ripristina
                  </Button>
                ) : (
                  <Button variant="danger" isPending={pending} onPress={() => void clear()}>
                    Svuota la cronologia
                  </Button>
                )}
              </>
            )}
          </Modal.Footer>
        </Modal.Dialog>
      </Modal.Container>
    </Modal.Backdrop>
  );
}

const namesOf = (changes: readonly ChangeView[]) => ({
  added: changes.filter((c) => c.change === "added").map((c) => c.key),
  removed: changes.filter((c) => c.change === "removed").map((c) => c.key),
  changed: changes.filter((c) => c.change === "changed").map((c) => c.key),
});

/** The second line of a version in the list: what it changed, and for a restore, what it put back. */
function versionLine(version: VersionSummary, seqTime: ReadonlyMap<number, string>): string {
  if (version.reason === "initial") return "Le variabili prima della prima modifica registrata";
  const summary = changeSummary(version);
  if (version.reason !== "restore") return summary;
  const when = version.restoredFrom !== null ? seqTime.get(version.restoredFrom) : undefined;
  return `${when ? `Ripristino della versione del ${formatWhen(when)}` : "Ripristino di una versione precedente"} · ${summary}`;
}

function VersionBody({ detail }: { detail: VersionDetail }) {
  if (!detail.readable) {
    return (
      <Hint tone="warn" title="Versione non leggibile">
        È cifrata con un&apos;altra chiave del pannello: si vedono solo i nomi, e non si può ripristinare.
        {detail.changes.length > 0 && ` ${changeSummary(namesOf(detail.changes))}: ${detail.changes.map((c) => c.key).join(", ")}.`}
      </Hint>
    );
  }
  if (detail.version.reason === "initial") {
    const keys = detail.keys ?? [];
    return keys.length === 0 ? (
      <p className="text-muted text-sm">Nessuna variabile.</p>
    ) : (
      <p className="text-muted text-sm leading-relaxed">
        Prima della prima modifica registrata c&apos;erano {keys.length === 1 ? "1 variabile" : `${keys.length} variabili`}:{" "}
        <span className="text-foreground font-mono">{keys.join(", ")}</span>.
      </p>
    );
  }
  return (
    <div className="space-y-2">
      {!detail.beforeKnown && (
        <p className="text-muted text-meta">La versione prima di questa non è più in cronologia: i valori di prima non si conoscono.</p>
      )}
      {detail.changes.length === 0 ? <p className="text-muted text-sm">Nessuna modifica.</p> : <ChangeList changes={detail.changes} />}
    </div>
  );
}

function ChangeList({ changes, beforeLabel = "Prima", afterLabel = "Dopo" }: { changes: readonly ChangeView[]; beforeLabel?: string; afterLabel?: string }) {
  return (
    <ul className="border-border divide-separator max-h-72 divide-y overflow-auto rounded-[var(--radius)] border" aria-label="Variabili cambiate">
      {changes.map((change) => (
        <li key={change.key} className="space-y-1 px-3 py-2">
          <div className="flex min-w-0 items-center gap-2">
            <Badge tone={CHANGE[change.change].tone}>{CHANGE[change.change].label}</Badge>
            <span className="text-foreground min-w-0 truncate font-mono text-xs">{change.key}</span>
          </div>
          {change.change === "changed" ? (
            <div className="grid gap-1 sm:grid-cols-2">
              <Value label={beforeLabel} value={change.before} unreadable={change.unreadable?.includes("before")} />
              <Value label={afterLabel} value={change.after} unreadable={change.unreadable?.includes("after")} />
            </div>
          ) : change.change === "added" ? (
            <Value label="Valore" value={change.after} unreadable={change.unreadable?.includes("after")} />
          ) : (
            <Value label="Valore" value={change.before} unreadable={change.unreadable?.includes("before")} />
          )}
        </li>
      ))}
    </ul>
  );
}

function Value({ label, value, unreadable }: { label: string; value: string | null; unreadable?: boolean }) {
  return (
    <div className="min-w-0 text-xs">
      <span className="text-muted block">{label}</span>
      {unreadable ? (
        <span className="text-muted italic">non leggibile con la chiave del pannello</span>
      ) : value === null ? (
        <span className="text-muted">—</span>
      ) : (
        <code className="text-foreground block max-h-24 overflow-auto font-mono break-all whitespace-pre-wrap">{value === "" ? '""' : value}</code>
      )}
    </div>
  );
}
