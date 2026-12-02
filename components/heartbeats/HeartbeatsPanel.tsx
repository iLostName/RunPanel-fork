"use client";

import { useState } from "react";
import { Button } from "@heroui/react";
import { Icon } from "@iconify/react";
import { toast } from "@/lib/toast";
import { MSG } from "@/lib/copy";
import { formatRelative } from "@/lib/format";
import { CAUSE_TEXT, STATE_LABEL, STATE_TONE, graceWords, type HeartbeatState } from "@/lib/heartbeat-rules";
import { capitalize } from "@/lib/schedule";
import { Badge } from "@/components/ui/Badge";
import { ConfirmDialog } from "@/components/ui/ConfirmDialog";
import { EmptyState } from "@/components/ui/EmptyState";
import { Hint } from "@/components/ui/Hint";
import { ListRow, RowMenu, type RowAction } from "@/components/ui/ListRow";
import { Panel, PanelHeader } from "@/components/ui/Panel";
import { Technical } from "@/components/ui/Technical";
import type { TaskWatchView } from "@/services/heartbeats/access";
import type { HeartbeatView } from "@/services/heartbeats/store";
import type { HeartbeatsResponse } from "@/services/heartbeats/views";
import { HeartbeatDetail } from "./HeartbeatDetail";
import { HeartbeatEditor } from "./HeartbeatEditor";

function StateBadge({ state }: { state: HeartbeatState }) {
  return <Badge tone={STATE_TONE[state]}>{STATE_LABEL[state]}</Badge>;
}

/** One line about a check: how often, and when it was last heard from. */
function describe(check: HeartbeatView): string {
  const when = capitalize(check.schedule);
  if (check.state === "down" && check.downCause) return `${when} · ${CAUSE_TEXT[check.downCause]} ${formatRelative(check.statusSince)}`;
  if (!check.lastPingAt) return `${when} · mai chiamato`;
  return `${when} · ultima chiamata ${formatRelative(check.lastPingAt)}`;
}

function meta(check: HeartbeatView, withProject: boolean): string {
  const parts: string[] = [];
  if (withProject && check.projectName) parts.push(check.projectName);
  if (withProject && check.projectId && !check.projectName) parts.push("progetto non più visibile");
  if (withProject && !check.projectId) parts.push("senza progetto");
  if (check.state === "paused") parts.push("in pausa: nessun avviso");
  else if (check.dueAt && check.state !== "down") parts.push(`prossima chiamata ${formatRelative(check.dueAt)}`);
  parts.push(`tolleranza ${graceWords(check.graceSec)}`);
  return parts.join(" · ");
}

function taskDescription(task: TaskWatchView, withProject: boolean): string {
  const last = task.lastRunAt ? `ultima esecuzione ${formatRelative(task.lastRunAt)}` : "mai eseguita";
  return `${withProject ? `${task.projectName} · ` : ""}${task.schedule} · ${last}`;
}

/**
 * The checks of one server, and its projects' scheduled tasks beside them:
 * the Cron page draws one per server, a project's settings one with that
 * project's alone (`projectId`). Every call goes through `apiFor`, so a check
 * of another server of the cluster is changed there.
 */
export function HeartbeatsPanel({
  data,
  apiFor,
  onChanged,
  projectId,
  hrefFor = (href) => href,
}: {
  data: HeartbeatsResponse;
  apiFor: (path: string) => string;
  onChanged: () => void | Promise<unknown>;
  /** A project's own section: its checks only, created for it, its tasks left to their own list. */
  projectId?: string;
  hrefFor?: (href: string) => string;
}) {
  const [editing, setEditing] = useState<HeartbeatView | "new" | null>(null);
  const [showing, setShowing] = useState<HeartbeatView | null>(null);
  const [deleting, setDeleting] = useState<HeartbeatView | null>(null);
  const [renewing, setRenewing] = useState<HeartbeatView | null>(null);
  const [busy, setBusy] = useState<string | null>(null);

  const inProject = Boolean(projectId);
  const canCreate = inProject ? data.projects.some((project) => project.id === projectId) : data.projects.length > 0 || data.canCreateUnlinked;

  async function call(check: HeartbeatView, path: string, init: RequestInit, done: string): Promise<HeartbeatView | null> {
    setBusy(check.id);
    try {
      const res = await fetch(apiFor(`/api/heartbeats/${check.id}${path}`), init);
      const body = await res.json().catch(() => ({}));
      if (!res.ok) {
        toast.error(body.error ?? MSG.saveFailed);
        return null;
      }
      toast.success(done);
      await onChanged();
      return (body.check as HeartbeatView | undefined) ?? check;
    } catch {
      toast.error(MSG.unreachable);
      return null;
    } finally {
      setBusy(null);
    }
  }

  const togglePause = (check: HeartbeatView) =>
    call(
      check,
      "",
      { method: "PATCH", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ paused: !check.paused }) },
      check.paused ? `«${check.name}» ripreso` : `«${check.name}» in pausa: nessun avviso finché non lo riprendi`
    );

  function menu(check: HeartbeatView): RowAction[] {
    const actions: RowAction[] = [
      { id: "show", label: check.canManage ? "Indirizzo e chiamate" : "Chiamate", icon: "solar:history-linear", onAction: () => setShowing(check) },
    ];
    if (!check.canManage) return actions;
    actions.push(
      { id: "edit", label: "Modifica", icon: "solar:pen-linear", onAction: () => setEditing(check) },
      {
        id: "pause",
        label: check.paused ? "Riprendi" : "Metti in pausa",
        icon: check.paused ? "solar:play-circle-linear" : "solar:pause-circle-linear",
        onAction: () => void togglePause(check),
      },
      { id: "token", label: "Nuovo indirizzo", icon: "solar:refresh-linear", onAction: () => setRenewing(check) },
      { id: "delete", label: "Elimina", icon: "solar:trash-bin-trash-linear", danger: true, onAction: () => setDeleting(check) }
    );
    return actions;
  }

  const tasks = inProject ? [] : data.tasks;

  return (
    <div className="space-y-4">
      <Panel padding="flush">
        <div className="p-4 sm:p-5">
          <PanelHeader
            title={inProject ? "Controllo dei cron" : "Controlli"}
            description={
              inProject
                ? "Un cron fuori dal pannello chiama un indirizzo a ogni giro: se la chiamata non arriva, ti avviso"
                : "Ogni lavoro chiama il suo indirizzo quando gira: se la chiamata non arriva in tempo, ti avviso"
            }
            actions={
              canCreate ? (
                <Button size="sm" variant="secondary" onPress={() => setEditing("new")}>
                  <Icon icon="solar:add-circle-linear" width={16} aria-hidden />
                  {inProject ? "Aggiungi" : "Nuovo controllo"}
                </Button>
              ) : undefined
            }
          />
          {!data.watching && (
            <Hint className="mt-3" tone="warn">
              Su questo server i controlli non vengono sorvegliati: le chiamate arrivano, ma nessuno si accorge di quelle che
              mancano.
              <Technical> I timer di fondo sono spenti (RUNPANEL_DISABLE_SCHEDULERS).</Technical>
            </Hint>
          )}
        </div>

        {data.checks.length === 0 ? (
          <EmptyState
            className="border-separator border-t py-8"
            icon="solar:heart-pulse-linear"
            title="Nessun controllo"
            description={
              inProject
                ? "Per un backup notturno, una pulizia o un invio di email che gira fuori dal pannello: se non parte, lo sai."
                : "Per un backup notturno, una pulizia o un invio di email: se il lavoro non parte, lo sai. Le attività pianificate dei progetti sono qui sotto da sole."
            }
            action={
              canCreate ? (
                <Button size="sm" onPress={() => setEditing("new")}>
                  <Icon icon="solar:add-circle-linear" width={16} aria-hidden />
                  Nuovo controllo
                </Button>
              ) : undefined
            }
          />
        ) : (
          <div className="border-separator divide-separator divide-y border-t">
            {data.checks.map((check) => (
              <ListRow
                key={check.id}
                icon="solar:heart-pulse-linear"
                title={check.name}
                status={<StateBadge state={check.state} />}
                description={describe(check)}
                meta={
                  <>
                    {meta(check, !inProject)}
                    <Technical>
                      <span className="font-mono">{check.cron ? ` · ${check.cron}${check.timezone ? ` ${check.timezone}` : ""}` : ""}</span>
                    </Technical>
                  </>
                }
                action={
                  check.canManage ? (
                    <Button size="sm" variant="secondary" isPending={busy === check.id} onPress={() => setShowing(check)}>
                      <Icon icon="solar:link-circle-linear" width={15} aria-hidden />
                      <span className="max-sm:sr-only">Indirizzo</span>
                    </Button>
                  ) : undefined
                }
                menu={<RowMenu label={`Azioni per ${check.name}`} actions={menu(check)} />}
              />
            ))}
          </div>
        )}
      </Panel>

      {tasks.length > 0 && (
        <Panel padding="flush">
          <div className="p-4 sm:p-5">
            <PanelHeader
              title="Attività dei progetti"
              description="Le attività pianificate del pannello, controllate dalle loro esecuzioni: niente da configurare qui"
            />
          </div>
          <div className="border-separator divide-separator divide-y border-t">
            {tasks.map((task) => (
              <ListRow
                key={task.id}
                href={hrefFor(`/projects/${task.projectId}?tab=settings&section=automations`)}
                icon="solar:alarm-linear"
                title={task.name}
                status={<StateBadge state={task.state} />}
                badges={task.watchMissed ? <Badge tone="accent">Avvisa se non parte</Badge> : undefined}
                description={taskDescription(task, true)}
                meta={task.nextRunAt ? `prossima ${formatRelative(task.nextRunAt)}` : undefined}
              />
            ))}
          </div>
        </Panel>
      )}

      {editing && (
        <HeartbeatEditor
          check={editing === "new" ? null : editing}
          info={data}
          apiFor={apiFor}
          fixedProjectId={projectId}
          onClose={() => setEditing(null)}
          onSaved={(saved, created) => {
            void onChanged();
            // A new check is only half done until its address is in the crontab.
            if (created) setShowing(saved);
          }}
        />
      )}
      {showing && <HeartbeatDetail check={showing} address={data.address} apiFor={apiFor} onClose={() => setShowing(null)} />}
      <ConfirmDialog
        isOpen={renewing !== null}
        onOpenChange={(open) => !open && setRenewing(null)}
        title={`Nuovo indirizzo per «${renewing?.name ?? ""}»?`}
        description="Il vecchio indirizzo smette subito di funzionare: aggiorna il cron con quello nuovo, o le sue chiamate andranno perse."
        confirmLabel="Crea un nuovo indirizzo"
        onConfirm={async () => {
          if (!renewing) return true;
          const fresh = await call(renewing, "/token", { method: "POST" }, "Nuovo indirizzo creato: aggiornalo nel cron");
          if (fresh) setShowing(fresh);
          return Boolean(fresh);
        }}
      />
      <ConfirmDialog
        isOpen={deleting !== null}
        onOpenChange={(open) => !open && setDeleting(null)}
        title={`Eliminare «${deleting?.name ?? ""}»?`}
        description="Sparisce il controllo con il suo storico, e il suo indirizzo smette di rispondere. Il cron che lo chiama continua a girare."
        confirmLabel="Elimina"
        destructive
        onConfirm={async () => (deleting ? Boolean(await call(deleting, "", { method: "DELETE" }, `«${deleting.name}» eliminato`)) : true)}
      />
    </div>
  );
}
