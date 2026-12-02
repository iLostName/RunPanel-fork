"use client";

import { Button, Modal } from "@heroui/react";
import { useExpertMode } from "@/components/Providers";
import { Badge } from "@/components/ui/Badge";
import { CommandBlock } from "@/components/ui/CommandBlock";
import { CopyField } from "@/components/ui/CopyField";
import { EmptyState } from "@/components/ui/EmptyState";
import { Hint } from "@/components/ui/Hint";
import { SheetGrip } from "@/components/ui/SheetGrip";
import { Technical } from "@/components/ui/Technical";
import { formatDuration, formatWhen } from "@/lib/format";
import { useResource } from "@/lib/hooks/useResource";
import { crontabExamples, type HeartbeatPingKind } from "@/lib/heartbeat-rules";
import { outsideToasts } from "@/lib/toast";
import type { HeartbeatView, PingView } from "@/services/heartbeats/store";
import type { HeartbeatsResponse } from "@/services/heartbeats/views";

/** A one-line command with a 22-character secret in it reads better wrapped than scrolled under the copy button. */
const WRAP = "[&_pre]:whitespace-pre-wrap [&_pre]:[overflow-wrap:anywhere]";

const KIND: Record<HeartbeatPingKind, { label: string; tone: "success" | "accent" | "danger" | "neutral" }> = {
  success: { label: "Riuscito", tone: "success" },
  start: { label: "Partito", tone: "accent" },
  fail: { label: "Fallito", tone: "danger" },
  log: { label: "Testo", tone: "neutral" },
};

/**
 * A check's address, ready to paste, and its last hundred calls.
 *
 * The address only for whoever manages the check — it is its credential —
 * with three commands for a crontab. The calls say when, what and how long;
 * the sender's address and program only in expert mode; what a POST carried
 * only for whoever may read the project's logs (the server leaves it out
 * for the others).
 */
export function HeartbeatDetail({
  check,
  address,
  apiFor,
  onClose,
}: {
  check: HeartbeatView;
  address: HeartbeatsResponse["address"];
  apiFor: (path: string) => string;
  onClose: () => void;
}) {
  const { expert } = useExpertMode();
  const pings = useResource<{ pings: PingView[]; bodies: boolean }>(apiFor(`/api/heartbeats/${check.id}/pings`), { intervalMs: 15_000 });
  const url = check.path && address.origin ? `${address.origin}${check.path}` : null;
  const local = check.path ? `${address.local}${check.path}` : null;
  const examples = url ? crontabExamples(url) : null;

  return (
    <Modal.Backdrop isOpen onOpenChange={(open) => !open && onClose()} shouldCloseOnInteractOutside={outsideToasts}>
      <Modal.Container>
        <Modal.Dialog className="max-w-3xl">
          <SheetGrip />
          <Modal.Header>
            <Modal.Heading>«{check.name}»</Modal.Heading>
          </Modal.Header>
          <Modal.Body className="space-y-5">
            {check.path ? (
              <section className="space-y-3" aria-label="Indirizzo da chiamare">
                {url ? (
                  <CopyField label="Indirizzo da chiamare a ogni esecuzione" value={url} wrap />
                ) : (
                  <Hint tone="warn">
                    Il pannello non conosce il proprio indirizzo pubblico: impostalo in Impostazioni › Generale per vedere
                    l&apos;indirizzo completo da usare.
                  </Hint>
                )}
                {url && !address.reachable && (
                  <Hint tone="warn">Un cron su un altro server non arriva fin qui: l&apos;indirizzo del pannello non è raggiungibile da fuori.</Hint>
                )}
                {examples && (
                  <div className="space-y-2">
                    <p className="text-muted text-xs">Alla fine del lavoro, nel crontab o nello script:</p>
                    <CommandBlock commands={[examples.plain]} label="Comando copiato" className={WRAP} />
                    <p className="text-muted text-xs">Per segnalare anche l&apos;inizio e un errore:</p>
                    <CommandBlock commands={[examples.startEnd]} label="Comando copiato" className={WRAP} />
                    <p className="text-muted text-xs">Oppure con il codice di uscita del comando:</p>
                    <CommandBlock commands={[examples.exitCode]} label="Comando copiato" className={WRAP} />
                  </div>
                )}
                <Technical>
                  {local && (
                    <div className="space-y-1.5">
                      <CopyField label="Da un cron su questo stesso server" value={local} wrap />
                      <p className="text-muted text-meta">
                        Accetta GET, POST e HEAD; dopo l&apos;indirizzo <code className="font-mono">/start</code>,{" "}
                        <code className="font-mono">/fail</code>, <code className="font-mono">/&lt;0-255&gt;</code> o{" "}
                        <code className="font-mono">/log</code>. Con POST il corpo (al massimo 10 KB) finisce nello storico.
                        L&apos;indirizzo compare nei log di accesso di nginx davanti al pannello.
                      </p>
                    </div>
                  )}
                </Technical>
              </section>
            ) : (
              <p className="text-muted text-sm">L&apos;indirizzo lo vede solo chi può gestire il controllo.</p>
            )}

            <section className="space-y-2" aria-label="Ultime chiamate">
              <h3 className="text-foreground text-sm font-medium">Ultime chiamate</h3>
              {pings.data && pings.data.pings.length === 0 ? (
                <EmptyState
                  icon="solar:heart-pulse-linear"
                  title="Ancora nessuna chiamata"
                  description="Qui compare ogni chiamata del lavoro: quando, com'è andata e quanto è durato."
                />
              ) : (
                <ul className="border-border divide-separator max-h-80 divide-y overflow-auto rounded-[var(--radius)] border" aria-label="Chiamate">
                  {(pings.data?.pings ?? []).map((ping) => (
                    <li key={ping.id} className="space-y-1 px-3 py-2 text-xs">
                      <div className="flex flex-wrap items-center gap-x-2 gap-y-0.5">
                        <Badge tone={KIND[ping.kind].tone}>{KIND[ping.kind].label}</Badge>
                        <span className="text-foreground">{formatWhen(ping.at)}</span>
                        {ping.durationMs !== null && <span className="text-muted">durata {formatDuration(ping.durationMs)}</span>}
                        {ping.exitCode !== null && <span className="text-muted font-mono">codice {ping.exitCode}</span>}
                        {expert && ping.ip && <span className="text-muted font-mono">{ping.ip}</span>}
                        {expert && ping.userAgent && <span className="text-muted max-w-full truncate font-mono">{ping.userAgent}</span>}
                      </div>
                      {ping.body ? (
                        <pre className="bg-surface-secondary text-muted max-h-40 overflow-auto rounded p-2 font-mono text-meta break-words whitespace-pre-wrap">
                          {ping.body}
                        </pre>
                      ) : (
                        ping.hasBody && <p className="text-muted">Con un testo, che vede solo chi può leggere i log del progetto.</p>
                      )}
                    </li>
                  ))}
                </ul>
              )}
            </section>
          </Modal.Body>
          <Modal.Footer className="justify-end">
            <Button onPress={onClose}>Chiudi</Button>
          </Modal.Footer>
        </Modal.Dialog>
      </Modal.Container>
    </Modal.Backdrop>
  );
}
