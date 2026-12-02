"use client";

import { useEffect, useState } from "react";
import Link from "next/link";
import { Button } from "@heroui/react";
import { Icon } from "@iconify/react";
import { useExpertMode } from "@/components/Providers";
import { Panel, PanelHeader } from "@/components/ui/Panel";
import { ConfirmDialog } from "@/components/ui/ConfirmDialog";
import { Hint } from "@/components/ui/Hint";
import { useResource } from "@/lib/hooks/useResource";
import { useNodeApi, useServerHref } from "@/lib/hooks/useNode";
import { formatBytes } from "@/lib/format";
import { incomingLabel, minutesLabel } from "@/lib/project-move";
import { toast } from "@/lib/toast";
import type { Project } from "./types";

/**
 * A move to another server, as it goes (lib/project-move.ts): its phases,
 * the copy's progress, the minutes in maintenance, the records to change by
 * hand, and what a person may do — «Annulla e riaccendi» until the DNS has
 * changed, «Riprendi» after a pause, «Ho cambiato il DNS». Arriving, the
 * same phases and nothing to press: the server it leaves drives it.
 * In expert mode, the journal, the archive's size and sha256, the records
 * before and after.
 */

interface MoveView {
  id: string;
  direction: "out" | "in";
  step: string;
  state: string;
  error: string | null;
  memberId: string;
  memberName: string;
  startedAt: string;
  finishedAt: string | null;
  downtime: { startedAt: string | null; endedAt: string | null; estimateSeconds: number | null };
  bytes: { total: number | null; sent: number | null };
  phases: { id: string; label: string; status: "done" | "current" | "todo" }[];
  canAbort: boolean;
  canResume: boolean;
  waitingForDns: boolean;
  dns: { hostname: string; lines: string[]; ready: boolean | null }[];
  cloudflare: string[];
  heartbeats: string[];
  expert: {
    lines: { at: string; step: string; text: string }[];
    archive: { bytes: number; sha256: string; runId: string } | null;
    records: { hostname: string; before: string[]; after: string[] }[];
  } | null;
}

const ACTIVE = new Set(["running", "waiting", "paused"]);
const DAY = 86_400_000;

function useNow(active: boolean): number {
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    if (!active) return;
    const timer = setInterval(() => setNow(Date.now()), 1_000);
    return () => clearInterval(timer);
  }, [active]);
  return now;
}

function clock(ms: number): string {
  const seconds = Math.max(0, Math.floor(ms / 1000));
  const minutes = Math.floor(seconds / 60);
  return `${minutes}:${String(seconds % 60).padStart(2, "0")}`;
}

export function MovePanel({ project, onChanged }: { project: Project; onChanged: () => void }) {
  const api = useNodeApi();
  const href = useServerHref();
  const { expert } = useExpertMode();
  const moving = Boolean(project.move);
  const { data, refresh } = useResource<{ move: MoveView | null }>(api(`/api/projects/${project.id}/move`), { intervalMs: moving ? 3_000 : 0 });
  const move = data?.move ?? null;
  const active = move ? ACTIVE.has(move.state) : false;
  const now = useNow(active && Boolean(move?.downtime.startedAt) && !move?.downtime.endedAt);
  const [aborting, setAborting] = useState(false);
  const [closing, setClosing] = useState(false);
  const [busy, setBusy] = useState(false);

  // A project moving: the page follows it; once it is over, the row says so and the page reloads it.
  useEffect(() => {
    if (moving !== active && data) onChanged();
  }, [moving, active, data, onChanged]);

  if (!move) return null;
  // An old move is history: the activity log keeps it.
  if (!active && move.finishedAt && now - Date.parse(move.finishedAt) > DAY) return null;

  const act = async (path: string, done: string) => {
    setBusy(true);
    const res = await fetch(api(`/api/projects/${project.id}/move/${move.id}/${path}`), { method: "POST" });
    setBusy(false);
    const body = (await res.json().catch(() => ({}))) as { error?: string };
    if (!res.ok) {
      toast.error(body.error ?? "Non riuscito");
      return false;
    }
    toast.success(done);
    void refresh();
  };

  const incoming = move.direction === "in";
  const title = incoming ? incomingLabel(move.memberName) : `Trasloco verso «${move.memberName}»`;
  const downtimeMs = move.downtime.startedAt ? (move.downtime.endedAt ? Date.parse(move.downtime.endedAt) : now) - Date.parse(move.downtime.startedAt) : null;
  const percent = move.bytes.total && move.bytes.sent !== null ? Math.min(100, Math.round((move.bytes.sent / move.bytes.total) * 100)) : null;
  const description = incoming
    ? `Il trasloco lo guida «${move.memberName}». Finché non finisce, qui il progetto non si comanda.`
    : move.state === "done"
      ? `Il progetto è su «${move.memberName}».`
      : move.state === "aborted"
        ? "Trasloco annullato: il progetto è tornato com'era."
        : move.state === "paused"
          ? "Trasloco in pausa: riprendilo o annullalo. Se il sito è in manutenzione e nessuno decide, torna indietro da solo dopo 10 minuti."
          : "Mentre si sposta, il progetto non si comanda.";

  return (
    <Panel className="mb-4 space-y-3">
      <PanelHeader
        title={title}
        description={description}
        actions={
          incoming && active && move.canAbort ? (
            <Button size="sm" variant="ghost" className="text-danger" isDisabled={busy} onPress={() => setAborting(true)}>
              Annulla l&apos;arrivo
            </Button>
          ) : !incoming && active ? (
            <div className="flex flex-wrap items-center gap-2">
              {move.canResume && (
                <Button size="sm" variant="primary" isPending={busy} onPress={() => void act("resume", "Trasloco ripreso")}>
                  <Icon icon="solar:play-linear" width={16} aria-hidden />
                  Riprendi
                </Button>
              )}
              {move.canAbort && (
                <Button size="sm" variant="outline" isDisabled={busy} onPress={() => setAborting(true)}>
                  <Icon icon="solar:restart-linear" width={16} aria-hidden />
                  Annulla e riaccendi qui
                </Button>
              )}
            </div>
          ) : undefined
        }
      />

      <ol className="flex flex-wrap gap-x-4 gap-y-1.5" aria-label="Passi del trasloco">
        {move.phases.map((phase) => (
          <li key={phase.id} className="flex items-center gap-1.5 text-sm">
            {phase.status === "done" ? (
              <Icon icon="solar:check-circle-linear" width={16} className="text-success" aria-label="fatto" />
            ) : phase.status === "current" && active ? (
              <Icon
                icon={move.state === "paused" ? "solar:pause-circle-linear" : "solar:refresh-linear"}
                width={16}
                className={move.state === "paused" ? "text-warning" : "text-accent motion-safe:animate-spin"}
                aria-label={move.state === "paused" ? "in pausa" : "in corso"}
              />
            ) : (
              <Icon icon="solar:record-linear" width={16} className="text-muted" aria-hidden />
            )}
            <span className={phase.status === "todo" ? "text-muted" : "text-foreground"}>{phase.label}</span>
          </li>
        ))}
      </ol>

      {move.step === "transfer" && percent !== null && active && (
        <p className="text-muted text-xs">
          {formatBytes(move.bytes.sent)} di {formatBytes(move.bytes.total)} inviati
        </p>
      )}
      {downtimeMs !== null && !incoming && (
        <p className="text-muted text-xs">
          Manutenzione: {clock(downtimeMs)}
          {move.downtime.estimateSeconds ? ` · stimati circa ${minutesLabel(move.downtime.estimateSeconds)}` : ""}
          {move.downtime.endedAt ? " · finita" : ""}
        </p>
      )}
      {move.error && (move.state === "paused" || move.state === "aborted" || move.state === "failed") && (
        <p className="text-danger text-xs">{move.error}</p>
      )}

      {move.dns.length > 0 && (
        <Hint tone={move.waitingForDns ? "warn" : "info"} title="Il DNS da cambiare">
          <ul className="space-y-1">
            {move.dns.map((entry) => (
              <li key={entry.hostname}>
                {entry.lines.map((line) => (
                  <span key={line} className="block">
                    {line}
                  </span>
                ))}
                {entry.ready !== null && (
                  <span className={entry.ready ? "text-success" : "text-muted"}>{entry.ready ? "Il nome porta già al server nuovo." : "Il nome porta ancora qui."}</span>
                )}
              </li>
            ))}
          </ul>
          {move.waitingForDns && (
            <div className="mt-2 flex flex-wrap gap-2">
              <Button size="sm" variant="primary" isPending={busy} onPress={() => void act("dns-done", "Fatto: il trasloco si chiude")}>
                Ho cambiato il DNS
              </Button>
              <Button size="sm" variant="ghost" isDisabled={busy} onPress={() => setClosing(true)}>
                Chiudi senza aspettare
              </Button>
            </div>
          )}
        </Hint>
      )}
      {move.cloudflare.length > 0 && <p className="text-muted text-xs">Su Cloudflare il record l&apos;ha cambiato il pannello: {move.cloudflare.join(", ")}.</p>}

      {incoming && move.state === "done" && <p className="text-muted text-xs">Arrivato da «{move.memberName}».</p>}
      {incoming && move.heartbeats.length > 0 && (
        <Hint tone="info" title="Controlli dei cron rimasti indietro">
          {`${
            move.heartbeats.length === 1
              ? `Il controllo «${move.heartbeats[0]}» è rimasto`
              : `I controlli ${move.heartbeats.map((name) => `«${name}»`).join(", ")} sono rimasti`
          } su «${move.memberName}», senza progetto, e ${move.heartbeats.length === 1 ? "continua" : "continuano"} ad avvisare. `}
          <Link href={href("/heartbeats", move.memberId)} className="text-accent hover:underline">
            Aprili su «{move.memberName}»
          </Link>{" "}
          per ricollegarli, o creane di nuovi qui.
        </Hint>
      )}
      {!incoming && move.state === "done" && (
        <Link href={href(`/projects/${project.id}`, move.memberId)} className="text-accent text-sm hover:underline">
          Apri il progetto su «{move.memberName}»
        </Link>
      )}

      {expert && move.expert && (
        <div className="text-muted space-y-1 font-mono text-[11px] leading-relaxed">
          {move.expert.archive && (
            <p>
              Archivio: {move.expert.archive.bytes} byte · sha256 {move.expert.archive.sha256}
            </p>
          )}
          {move.expert.records.map((record) => (
            <p key={record.hostname}>
              {record.hostname}: {record.before.join(", ") || "nessun record"} → {record.after.join(", ") || "nessun record"}
            </p>
          ))}
          <details>
            <summary className="cursor-pointer">Registro dei passi</summary>
            <ul>
              {move.expert.lines.map((entry, index) => (
                <li key={`${entry.at}-${index}`}>
                  {new Date(entry.at).toLocaleTimeString()} {entry.step}: {entry.text}
                </li>
              ))}
            </ul>
          </details>
        </div>
      )}

      <ConfirmDialog
        isOpen={aborting}
        onOpenChange={setAborting}
        title={incoming ? "Annullare l'arrivo?" : "Annullare il trasloco?"}
        description={
          incoming
            ? `Serve solo se «${move.memberName}» non risponde più: il trasloco lo guida lui, e lì si annulla con «Annulla e riaccendi». Qui si toglie quello che è arrivato; se questo server serviva già i nomi, la copia si ferma e va nel cestino con i dati scritti qui nel frattempo.`
            : `«${move.memberName}» toglie quello che ha preparato e il sito torna su questo server com'era. Se «${move.memberName}» serviva già i nomi, la sua copia si ferma e va nel suo cestino con i dati scritti lì nel frattempo.`
        }
        confirmLabel={incoming ? "Annulla l'arrivo" : "Annulla il trasloco"}
        destructive
        onConfirm={async () => {
          await act("abort", incoming ? "Arrivo annullato" : "Il trasloco si sta annullando");
        }}
      />
      <ConfirmDialog
        isOpen={closing}
        onOpenChange={setClosing}
        title="Chiudere senza aspettare il DNS?"
        description="Chi ha ancora il vecchio indirizzo non vede più niente da questo server: la copia di qui va nel cestino."
        confirmLabel="Chiudi il trasloco"
        onConfirm={async () => {
          await act("finish", "Il trasloco si chiude");
        }}
      />
    </Panel>
  );
}
