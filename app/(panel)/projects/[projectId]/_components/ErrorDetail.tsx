"use client";

import { useState } from "react";
import Link from "next/link";
import { Button } from "@heroui/react";
import { Icon } from "@iconify/react";
import { toast } from "@/lib/toast";
import { MSG } from "@/lib/copy";
import { formatBytes, formatRelative, formatWhen } from "@/lib/format";
import { cn } from "@/lib/utils";
import { useResource } from "@/lib/hooks/useResource";
import { useNodeApi, useServerHref } from "@/lib/hooks/useNode";
import { isAppFrame, normalizeFile } from "@/lib/error-grouping";
import type { TriageAction } from "@/lib/error-rules";
import type { IssueDetail } from "@/services/errors/view";
import { Panel, PanelHeader } from "@/components/ui/Panel";
import { Badge } from "@/components/ui/Badge";
import { KeyValue } from "@/components/ui/KeyValue";
import { Code } from "@/components/ui/Hint";
import { Advanced } from "@/components/ui/Technical";
import { SettingToggle } from "@/components/ui/SettingToggle";
import { ConfirmDialog } from "@/components/ui/ConfirmDialog";
import { LoadError } from "@/components/ui/LoadError";
import { SkeletonBlock } from "@/components/ui/Skeletons";
import { HourBars, IssueStatusBadge, eventsWord } from "./ErrorBits";

/**
 * One error of the app: what it says, where, the app's frames with their
 * code, what happened just before, the request, and the events kept of it
 * one by one. Everything shown was cleaned before it was stored. The
 * technical rest — every frame, the contexts, the SDK, the fingerprint, the
 * event as JSON — is in «Avanzate».
 */

type Detail = IssueDetail & { canTriage: boolean; canManage: boolean };
type Obj = Record<string, unknown>;

const isObj = (v: unknown): v is Obj => typeof v === "object" && v !== null && !Array.isArray(v);
const list = (v: unknown): unknown[] => (Array.isArray(v) ? v : isObj(v) && Array.isArray(v.values) ? v.values : []);
const str = (v: unknown): string | null => (typeof v === "string" ? v : typeof v === "number" ? String(v) : null);

interface Frame {
  filename?: string;
  abs_path?: string;
  module?: string;
  function?: string;
  lineno?: number;
  colno?: number;
  in_app?: boolean;
  context_line?: string;
  pre_context?: string[];
  post_context?: string[];
}

function FrameRow({ frame }: { frame: Frame }) {
  const app = isAppFrame(frame);
  const file = frame.filename ? normalizeFile(frame.filename) : (frame.module ?? "?");
  const where = frame.lineno ? `${file}:${frame.lineno}${frame.colno ? `:${frame.colno}` : ""}` : file;
  const start = (frame.lineno ?? 0) - (frame.pre_context?.length ?? 0);
  return (
    <li className={cn("rounded-[var(--radius)] border px-3 py-2", app ? "border-border bg-surface" : "border-border/60 bg-surface-secondary/50 opacity-80")}>
      <p className="text-sm break-all">
        <span className={cn("font-mono", app ? "text-foreground font-medium" : "text-muted")}>{frame.function || "<anonima>"}</span>
        <span className="text-muted"> · {where}</span>
        {!app && <span className="text-muted text-meta"> · libreria</span>}
      </p>
      {app && frame.context_line !== undefined && (
        <pre className="bg-surface-secondary text-meta mt-2 overflow-x-auto rounded-[var(--radius)] px-2 py-1.5 font-mono leading-relaxed">
          {[...(frame.pre_context ?? []), frame.context_line, ...(frame.post_context ?? [])].map((line, i) => {
            const current = i === (frame.pre_context?.length ?? 0);
            return (
              <div key={i} className={cn("whitespace-pre", current ? "bg-danger/10 text-foreground" : "text-muted")}>
                <span className="text-muted/70 mr-3 inline-block w-8 text-right select-none">{frame.lineno ? start + i : ""}</span>
                {line}
              </div>
            );
          })}
        </pre>
      )}
    </li>
  );
}

function Exceptions({ payload, allFrames }: { payload: Obj; allFrames: boolean }) {
  // The most recent last in the protocol: shown first, its causes after.
  const exceptions = list(payload.exception).filter(isObj).reverse();
  const message = isObj(payload.logentry) ? (str(payload.logentry.formatted) ?? str(payload.logentry.message)) : null;
  if (exceptions.length === 0) {
    const frames = list(isObj(payload.stacktrace) ? payload.stacktrace.frames : list(payload.threads).filter(isObj).map((t) => (isObj(t.stacktrace) ? t.stacktrace.frames : []))[0]) as Frame[];
    return (
      <div className="space-y-3">
        {message && <p className="text-foreground text-sm break-words whitespace-pre-wrap">{message}</p>}
        <FrameList frames={frames} allFrames={allFrames} />
      </div>
    );
  }
  return (
    <div className="space-y-4">
      {message && <p className="text-foreground text-sm break-words whitespace-pre-wrap">{message}</p>}
      {exceptions.map((e, i) => {
        const frames = (isObj(e.stacktrace) ? list(e.stacktrace.frames) : []) as Frame[];
        const mechanism = isObj(e.mechanism) ? e.mechanism : null;
        return (
          <div key={i} className="space-y-2">
            {i > 0 && <p className="text-muted text-meta">Causato da</p>}
            <p className="text-sm break-words">
              <span className="text-foreground font-mono font-medium">{str(e.type) ?? "Errore"}</span>
              {str(e.value) && <span className="text-foreground">: {str(e.value)}</span>}
            </p>
            {mechanism?.handled === false && <Badge tone="danger">Non gestito</Badge>}
            <FrameList frames={frames} allFrames={allFrames} />
          </div>
        );
      })}
    </div>
  );
}

function FrameList({ frames, allFrames }: { frames: Frame[]; allFrames: boolean }) {
  // Nearest the error first.
  const ordered = [...frames].reverse();
  const app = ordered.filter(isAppFrame);
  const shown = allFrames || app.length === 0 ? ordered : app;
  if (shown.length === 0) return <p className="text-muted text-meta">L&apos;SDK non ha mandato lo stack.</p>;
  return (
    <ol className="space-y-1.5">
      {shown.map((frame, i) => (
        <FrameRow key={i} frame={frame} />
      ))}
    </ol>
  );
}

function crumbTime(value: unknown): string {
  const n = typeof value === "number" ? value * 1000 : typeof value === "string" ? Date.parse(value) : NaN;
  return Number.isFinite(n) ? new Date(n).toLocaleTimeString("it-IT") : "";
}

export function ErrorDetail({
  projectId,
  issueId,
  onBack,
  onChanged,
}: {
  projectId: string;
  issueId: string;
  onBack: () => void;
  /** After a change: the list and the tab's count follow. */
  onChanged: () => void;
}) {
  const api = useNodeApi();
  const href = useServerHref();
  const [eventId, setEventId] = useState<string | null>(null);
  const [allFrames, setAllFrames] = useState(false);
  const [deleting, setDeleting] = useState(false);
  const [busy, setBusy] = useState(false);
  const base = `/api/projects/${projectId}/errors/${encodeURIComponent(issueId)}`;
  const { data, error, loading, refresh } = useResource<Detail>(api(`${base}${eventId ? `?event=${encodeURIComponent(eventId)}` : ""}`));

  async function send(path: string, method: "POST" | "PATCH" | "DELETE", body?: unknown): Promise<Record<string, unknown> | null> {
    setBusy(true);
    try {
      const res = await fetch(api(path), {
        method,
        headers: body === undefined ? undefined : { "Content-Type": "application/json" },
        body: body === undefined ? undefined : JSON.stringify(body),
      });
      const answer = (await res.json().catch(() => ({}))) as Record<string, unknown>;
      if (!res.ok) {
        toast.error(typeof answer.error === "string" ? answer.error : MSG.updateFailed);
        return null;
      }
      return answer;
    } catch {
      toast.error(MSG.unreachable);
      return null;
    } finally {
      setBusy(false);
    }
  }

  async function triage(action: TriageAction, done: string) {
    if (await send(base, "PATCH", { action })) {
      toast.success(done);
      await refresh();
      onChanged();
    }
  }

  async function makeNote() {
    const answer = await send(`${base}/note`, "POST");
    if (answer) toast.success(answer.existing ? "C'è già un appunto aperto per questo errore" : "Appunto creato: lo trovi nella scheda Appunti");
  }

  async function download() {
    if (!data?.event) return;
    try {
      const res = await fetch(api(`${base}/events/${encodeURIComponent(data.event.id)}`));
      if (!res.ok) throw new Error();
      const blob = new Blob([await res.text()], { type: "application/json" });
      const url = URL.createObjectURL(blob);
      const a = document.createElement("a");
      a.href = url;
      a.download = `errore-${data.event.eventId}.json`;
      a.click();
      URL.revokeObjectURL(url);
    } catch {
      toast.error("Download non riuscito");
    }
  }

  const back = (
    <Button size="sm" variant="ghost" onPress={onBack}>
      <Icon icon="solar:arrow-left-linear" width={16} aria-hidden />
      Tutti gli errori
    </Button>
  );

  if (error && !data) return <div className="space-y-3">{back}<LoadError what="l'errore" error={error} onRetry={() => void refresh()} /></div>;
  if (loading && !data) return <SkeletonBlock className="h-64" />;
  if (!data) return null;

  const { issue, event, events, firstDeploy } = data;
  const payload = (event?.payload ?? {}) as Obj;
  const index = event ? events.findIndex((e) => e.id === event.id) : -1;
  const crumbs = list(payload.breadcrumbs).filter(isObj);
  const request = isObj(payload.request) ? payload.request : null;
  const user = isObj(payload.user) ? payload.user : null;
  const tags = isObj(payload.tags) ? Object.entries(payload.tags) : [];
  const sdk = isObj(payload.sdk) ? payload.sdk : null;
  const deployLink = (ref: { deploymentId: string | null; projectId: string | null; short: string }) =>
    ref.deploymentId && ref.projectId ? (
      <Link href={href(`/projects/${ref.projectId}?tab=deployments&deployment=${ref.deploymentId}`)} className="text-accent hover:underline">
        {ref.short}
      </Link>
    ) : (
      <Code>{ref.short}</Code>
    );

  return (
    <div className="space-y-4">
      {back}
      <Panel className="space-y-3">
        <div className="flex flex-wrap items-start justify-between gap-3">
          <div className="min-w-0 flex-1 space-y-1">
            <div className="flex flex-wrap items-center gap-1.5">
              <IssueStatusBadge status={issue.status} resolveOnDeploy={issue.resolveOnDeploy} />
              {issue.level !== "error" && <Badge tone={issue.level === "fatal" ? "danger" : "neutral"}>{issue.level}</Badge>}
              {issue.environment !== "production" && <Badge tone="accent">{issue.environment}</Badge>}
            </div>
            <h2 className="text-foreground text-base font-medium break-words">{issue.title}</h2>
            {issue.culprit && <p className="text-muted font-mono text-sm break-all">{issue.culprit}</p>}
          </div>
          <HourBars bars={issue.bars} />
        </div>
        <p className="text-muted text-meta">
          {eventsWord(issue.eventCount)} in tutto, {issue.last24h.toLocaleString("it-IT")} nelle ultime 24 ore · ultimo {formatRelative(issue.lastSeen)} · primo{" "}
          {formatRelative(issue.firstSeen)}
          {issue.release && <> · versione {deployLink(issue.release)}</>}
        </p>
        {firstDeploy && (
          <p className="text-foreground text-sm">
            Comparso con il deploy {deployLink(firstDeploy)}.
          </p>
        )}
        {issue.status === "resolved" && issue.resolvedBy && (
          <p className="text-muted text-meta">
            Segnato risolto da {issue.resolvedBy}
            {issue.resolvedAt ? ` ${formatRelative(issue.resolvedAt)}` : ""}
            {issue.resolveOnDeploy ? ": torna una regressione solo dopo il prossimo deploy riuscito." : "."}
          </p>
        )}
        {(data.canTriage || data.canManage) && (
          <div className="flex flex-wrap gap-2">
            {data.canTriage && (issue.status === "open" || issue.status === "regressed") && (
              <>
                <Button size="sm" variant="primary" isDisabled={busy} onPress={() => void triage("resolve", "Segnato risolto")}>
                  <Icon icon="solar:check-circle-linear" width={16} aria-hidden />
                  Risolvi
                </Button>
                <Button size="sm" variant="secondary" isDisabled={busy} onPress={() => void triage("resolve-next-deploy", "Risolto al prossimo deploy")}>
                  Risolvi al prossimo deploy
                </Button>
                <Button size="sm" variant="ghost" isDisabled={busy} onPress={() => void triage("ignore", "Ignorato: conta ma non avvisa")}>
                  <Icon icon="solar:eye-closed-linear" width={16} aria-hidden />
                  Ignora
                </Button>
              </>
            )}
            {data.canTriage && (issue.status === "resolved" || issue.status === "ignored") && (
              <Button size="sm" variant="secondary" isDisabled={busy} onPress={() => void triage("reopen", "Riaperto")}>
                <Icon icon="solar:restart-linear" width={16} aria-hidden />
                Riapri
              </Button>
            )}
            {data.canManage && (
              <>
                <Button size="sm" variant="secondary" isDisabled={busy} onPress={() => void makeNote()}>
                  <Icon icon="solar:notes-linear" width={16} aria-hidden />
                  Crea un appunto
                </Button>
                <Button size="sm" variant="ghost" isDisabled={busy} onPress={() => setDeleting(true)}>
                  <Icon icon="solar:trash-bin-trash-linear" width={16} aria-hidden />
                  Elimina
                </Button>
              </>
            )}
          </div>
        )}
      </Panel>

      {event ? (
        <Panel className="space-y-4">
          <PanelHeader
            title={`Evento ${index + 1} di ${events.length}`}
            description={`${formatWhen(event.receivedAt)}${event.release ? ` · ${/^[0-9a-f]{40}$/i.test(event.release) ? event.release.slice(0, 7) : event.release}` : ""}${event.environment !== "production" ? ` · ${event.environment}` : ""}`}
            actions={
              events.length > 1 ? (
                <div className="flex gap-1">
                  <Button size="sm" variant="ghost" isIconOnly aria-label="Evento più recente" isDisabled={index <= 0} onPress={() => setEventId(events[index - 1]?.id ?? null)}>
                    <Icon icon="solar:alt-arrow-left-linear" width={16} aria-hidden />
                  </Button>
                  <Button size="sm" variant="ghost" isIconOnly aria-label="Evento precedente" isDisabled={index < 0 || index >= events.length - 1} onPress={() => setEventId(events[index + 1]?.id ?? null)}>
                    <Icon icon="solar:alt-arrow-right-linear" width={16} aria-hidden />
                  </Button>
                </div>
              ) : undefined
            }
          />
          <Exceptions payload={payload} allFrames={allFrames} />

          {crumbs.length > 0 && (
            <div className="space-y-1.5">
              <p className="text-foreground text-sm font-medium">Prima dell&apos;errore</p>
              <ol className="border-border divide-border divide-y rounded-[var(--radius)] border">
                {crumbs.slice(-50).reverse().map((crumb, i) => (
                  <li key={i} className="flex gap-3 px-3 py-1.5 text-sm">
                    <span className="text-muted text-meta w-16 shrink-0 font-mono">{crumbTime(crumb.timestamp)}</span>
                    <span className="text-muted text-meta w-20 shrink-0 truncate">{str(crumb.category) ?? str(crumb.type) ?? ""}</span>
                    <span className={cn("min-w-0 flex-1 break-words", crumb.level === "error" ? "text-danger" : "text-foreground")}>
                      {str(crumb.message) ?? (isObj(crumb.data) ? [str(crumb.data.method), str(crumb.data.url), str(crumb.data.status_code)].filter(Boolean).join(" ") : "")}
                    </span>
                  </li>
                ))}
              </ol>
            </div>
          )}

          {(request || user || tags.length > 0) && (
            <KeyValue
              items={[
                ...(request ? [{ label: "Richiesta", value: <span className="font-mono break-all">{[str(request.method), str(request.url)].filter(Boolean).join(" ")}</span> }] : []),
                ...(user ? [{ label: "Utente", value: [str(user.id), str(user.username) ?? str(user.name)].filter(Boolean).join(" · ") || "—" }] : []),
                ...tags.slice(0, 20).map(([key, value]) => ({ label: key, value: <Code>{String(value)}</Code> })),
              ]}
            />
          )}

          <Advanced summary="tutti i frame, intestazioni, contesti, SDK, JSON">
            <SettingToggle label="Mostra tutti i frame" description="Anche quelli delle librerie e di Node." isSelected={allFrames} onChange={setAllFrames} />
            {request && isObj(request.headers) && (
              <KeyValue items={Object.entries(request.headers).map(([key, value]) => ({ label: key, value: <span className="font-mono break-all">{String(value)}</span> }))} />
            )}
            <KeyValue
              items={[
                { label: "Impronta", value: <Code>{issue.fingerprint}</Code> },
                { label: "Id dell'evento", value: <Code>{event.eventId}</Code> },
                ...(sdk ? [{ label: "SDK", value: <Code>{[str(sdk.name), str(sdk.version)].filter(Boolean).join(" ")}</Code> }] : []),
                ...(str(payload.platform) ? [{ label: "Piattaforma", value: str(payload.platform) }] : []),
                { label: "Dimensione", value: formatBytes(event.bytes) },
              ]}
            />
            {isObj(payload.contexts) && (
              <pre className="bg-surface-secondary text-meta max-h-72 overflow-auto rounded-[var(--radius)] px-2 py-1.5 font-mono">{JSON.stringify(payload.contexts, null, 2)}</pre>
            )}
            <Button size="sm" variant="secondary" onPress={() => void download()}>
              <Icon icon="solar:download-linear" width={16} aria-hidden />
              Scarica JSON
            </Button>
          </Advanced>
        </Panel>
      ) : (
        <Panel>
          <p className="text-muted text-sm">Gli eventi di questo errore non sono più conservati: restano i conteggi.</p>
        </Panel>
      )}

      <ConfirmDialog
        isOpen={deleting}
        onOpenChange={setDeleting}
        title="Eliminare questo errore?"
        description="Sparisce con i suoi eventi. Se l'app lo manda di nuovo, ricompare come nuovo."
        confirmLabel="Elimina"
        destructive
        onConfirm={async () => {
          if (!(await send(base, "DELETE"))) return false;
          setDeleting(false);
          onChanged();
          onBack();
        }}
      />
    </div>
  );
}
