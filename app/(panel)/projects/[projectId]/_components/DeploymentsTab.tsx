"use client";

import { memo, useEffect, useRef, useState } from "react";
import { useSearchParams } from "next/navigation";
import { Button, Spinner } from "@heroui/react";
import { Icon } from "@iconify/react";
import { StatusBadge } from "@/components/StatusBadge";
import { Panel, PanelHeader } from "@/components/ui/Panel";
import { EmptyState } from "@/components/ui/EmptyState";
import { SkeletonBlock } from "@/components/ui/Skeletons";
import { ConfirmDialog } from "@/components/ui/ConfirmDialog";
import { Badge } from "@/components/ui/Badge";
import { Advanced, Technical } from "@/components/ui/Technical";
import { LiveDeploy } from "@/components/deploy/LiveDeploy";
import { formatDurationBetween, formatRelative } from "@/lib/format";
import { deploymentActive, deploymentSucceeded, explainDeployError } from "@/lib/deploy-explain";
import { ciProgressText } from "@/lib/ci-gate";
import { cn } from "@/lib/utils";
import { type Deployment, type Project } from "./types";
import { useNodeApi } from "@/lib/hooks/useNode";
import { useResource } from "@/lib/hooks/useResource";

/**
 * What started this deploy, when the commit message cannot say.
 *
 * A deploy of an uploaded project has no commit, and the fallback used to
 * render the column value raw — "Deploy manual", an English word in an Italian
 * panel, and "Deploy poll" once polling existed.
 */
const TRIGGER_LABEL: Record<string, string> = {
  manual: "Deploy manuale",
  webhook: "Deploy da un push",
  poll: "Deploy da un push (controllo periodico)",
};

/** "14:32": when a wait for the CI runs out, in the browser's own time. */
function clock(iso: string | null | undefined): string | null {
  if (!iso) return null;
  const at = new Date(iso);
  return Number.isNaN(at.getTime()) ? null : at.toLocaleTimeString("it-IT", { hour: "2-digit", minute: "2-digit" });
}

const CHECK_TONE: Record<string, string> = { success: "text-success", failure: "text-danger", pending: "text-muted" };
const CHECK_LABEL: Record<string, string> = { success: "verde", failure: "rosso", pending: "in corso" };

/**
 * A push waiting for its CI, or one that was not deployed (lib/ci-gate.ts,
 * lib/watch-paths.ts): what the CI said, and what can be done about it.
 */
function CiLine({
  deployment,
  canOperate,
  isNewest,
  onCiAction,
}: {
  deployment: Deployment;
  canOperate: boolean;
  /** The newest row of the history: a skipped push can be deployed anyway only then. */
  isNewest: boolean;
  onCiAction: (deploymentId: string, action: "deploy-now" | "cancel") => Promise<void>;
}) {
  const [busy, setBusy] = useState<string | null>(null);
  const ci = deployment.ci_state ?? null;
  const waiting = deployment.status === "waiting";
  const link = ci?.failed.find((check) => check.url)?.url ?? null;
  const act = async (action: "deploy-now" | "cancel") => {
    setBusy(action);
    try {
      await onCiAction(deployment.id, action);
    } finally {
      setBusy(null);
    }
  };

  return (
    <div className={cn("mt-3 space-y-2 rounded-[var(--radius)] px-3 py-2", waiting ? "bg-warning/10" : "bg-default")}>
      <p className="text-foreground/90 text-sm">
        {waiting
          ? [ci ? ciProgressText(ci) : "In attesa della CI", ci?.deadline ? `scade alle ${clock(ci.deadline)}` : null].filter(Boolean).join(" · ")
          : `Saltato: ${deployment.error_message ?? "il push non è stato distribuito"}`}
      </p>
      <div className="flex flex-wrap items-center gap-2">
        {link && (
          <a href={link} target="_blank" rel="noreferrer" className="text-accent text-sm hover:underline">
            Vedi su GitHub
          </a>
        )}
        {canOperate && waiting && (
          <>
            <Button size="sm" variant="secondary" isPending={busy === "deploy-now"} onPress={() => void act("deploy-now")}>
              Deploy adesso
            </Button>
            <Button size="sm" variant="ghost" isPending={busy === "cancel"} onPress={() => void act("cancel")}>
              Annulla
            </Button>
          </>
        )}
        {canOperate && !waiting && isNewest && deployment.commit_sha && (
          <Button size="sm" variant="secondary" isPending={busy === "deploy-now"} onPress={() => void act("deploy-now")}>
            Deploy comunque
          </Button>
        )}
      </div>
      {ci && ci.checks.length > 0 && (
        <Technical>
          <ul className="divide-border divide-y text-xs">
            {ci.checks.map((check, index) => (
              <li key={`${check.name}-${index}`} className="flex items-center justify-between gap-3 py-1">
                {check.url ? (
                  <a href={check.url} target="_blank" rel="noreferrer" className="text-accent min-w-0 truncate hover:underline">
                    {check.name}
                  </a>
                ) : (
                  <span className="min-w-0 truncate">{check.name}</span>
                )}
                <span className={CHECK_TONE[check.state] ?? "text-muted"}>{CHECK_LABEL[check.state] ?? check.state}</span>
              </li>
            ))}
          </ul>
        </Technical>
      )}
    </div>
  );
}

const DeploymentCard = memo(function DeploymentCard({
  deployment,
  canRestore,
  onRestore,
  canOperate,
  isNewest,
  onCiAction,
  focused = false,
}: {
  deployment: Deployment;
  /** A GitHub project, an operator, and a commit to go back to. */
  canRestore: boolean;
  onRestore: (commitSha: string) => void;
  canOperate: boolean;
  isNewest: boolean;
  onCiAction: (deploymentId: string, action: "deploy-now" | "cancel") => Promise<void>;
  /** The one a chart's mark opened (`?deployment=`): outlined and scrolled to. */
  focused?: boolean;
}) {
  const api = useNodeApi();
  const [buildLog, setBuildLog] = useState<string | null>(null);
  const [loading, setLoading] = useState(false);
  const [expanded, setExpanded] = useState(false);
  const [restoreOpen, setRestoreOpen] = useState(false);
  const failed = deployment.status === "failed";
  const explanation = failed ? explainDeployError(deployment.error_message) : null;
  const live = deployment.status === "running";
  const restorable = canRestore && deployment.status === "superseded" && Boolean(deployment.commit_sha);
  const gated = deployment.status === "waiting" || deployment.status === "skipped";

  async function toggleLog() {
    if (buildLog !== null) {
      setExpanded((e) => !e);
      return;
    }
    setLoading(true);
    try {
      // Only the tail: a Docker build can produce thousands of lines and
      // nobody reads the middle of one in a panel.
      const res = await fetch(api(`/api/deployments/${deployment.id}?tail=500`));
      if (res.ok) {
        const data = await res.json();
        setBuildLog(data.build_log?.trim() || "(nessun log)");
        setExpanded(true);
      }
    } catch {
      setBuildLog("(impossibile leggere il log)");
      setExpanded(true);
    } finally {
      setLoading(false);
    }
  }

  return (
    <Panel
      padding="compact"
      id={`deployment-${deployment.id}`}
      tabIndex={focused ? -1 : undefined}
      aria-current={focused ? "true" : undefined}
      className={cn("scroll-mt-24 outline-none", focused && "ring-accent ring-2")}
    >
      <div className="flex items-start justify-between gap-3">
        {/* On a phone the state goes above the message instead of beside it,
            where it took a third of the width and cut the message to a few
            words; the message gets two lines. */}
        <div className="flex min-w-0 items-start gap-3 max-md:flex-col max-md:gap-1.5">
          <StatusBadge status={deployment.status} className="mt-0.5 shrink-0" />
          <div className="min-w-0">
            <p className="text-foreground flex flex-wrap items-center gap-2 text-sm">
              <span className="truncate max-md:line-clamp-2 max-md:whitespace-normal">
                {deployment.commit_message || TRIGGER_LABEL[deployment.trigger_type] || "Deploy"}
              </span>
              {live && <Badge tone="success">versione attuale</Badge>}
            </p>
            <p className="text-muted mt-0.5 text-xs">
              {deployment.commit_sha && <span className="font-mono">{deployment.commit_sha.slice(0, 7)} · </span>}
              {formatRelative(deployment.started_at)}
              {deployment.finished_at && ` · ${formatDurationBetween(deployment.started_at, deployment.finished_at)}`}
            </p>
          </div>
        </div>

        <div className="flex shrink-0 items-center gap-1">
          {restorable && (
            <Button variant="ghost" size="sm" onPress={() => setRestoreOpen(true)}>
              <Icon icon="solar:history-linear" width={16} aria-hidden />
              <span className="hidden sm:inline">Ripristina</span>
            </Button>
          )}
          <Button
            variant="ghost"
            size="sm"
            isIconOnly
            onPress={toggleLog}
            aria-expanded={expanded}
            aria-label={expanded ? "Nascondi il log" : "Mostra il log"}
          >
            {loading ? <Spinner /> : <Icon icon={expanded ? "solar:alt-arrow-up-linear" : "solar:document-text-linear"} width={16} />}
          </Button>
        </div>
      </div>

      {gated && <CiLine deployment={deployment} canOperate={canOperate} isNewest={isNewest} onCiAction={onCiAction} />}

      {explanation && (
        <div className="bg-danger/10 mt-3 space-y-1 rounded-[var(--radius)] px-3 py-2">
          <p className="text-danger text-sm font-medium">{explanation.title}</p>
          <p className="text-foreground/80 text-sm">{explanation.hint}</p>
          {/* The raw text can be a whole `docker build` stderr dump: under
              "Dettagli", in mono, it reads as the output of the thing that failed. */}
          {deployment.error_message && (
            <Advanced summary="messaggio originale" title="Dettagli">
              <pre className="text-danger overflow-auto font-mono text-xs break-words whitespace-pre-wrap">{deployment.error_message}</pre>
            </Advanced>
          )}
        </div>
      )}

      {expanded && buildLog && (
        <pre className="border-border bg-background text-muted mt-3 max-h-96 overflow-auto rounded-[var(--radius)] border p-3 font-mono text-xs break-words whitespace-pre-wrap">
          {buildLog}
        </pre>
      )}

      {restorable && deployment.commit_sha && (
        <ConfirmDialog
          isOpen={restoreOpen}
          onOpenChange={setRestoreOpen}
          title={`Tornare a ${deployment.commit_sha.slice(0, 7)}?`}
          description="Ricostruisce e mette online questa versione. Il progetto resta fermo su questo commit, e gli aggiornamenti automatici sono sospesi, finché non torni all'ultimo commit."
          confirmLabel="Ripristina"
          onConfirm={() => onRestore(deployment.commit_sha!)}
        />
      )}
    </Panel>
  );
});

/**
 * Why this project is not on its branch, and the two ways out.
 *
 * A banner rather than a toast: being held at a commit is a state, not an
 * event, and it has to still be there when someone opens the tab tomorrow
 * wondering why a push changed nothing.
 */
const PinnedBanner = memo(function PinnedBanner({
  project,
  onOpenVersions,
  onReleasePin,
}: {
  project: Project;
  onOpenVersions: () => void;
  onReleasePin: () => void;
}) {
  if (!project.pinned_sha) return null;

  return (
    <Panel padding="compact">
      <div className="flex flex-col gap-3 sm:flex-row sm:items-center sm:justify-between">
        <div className="flex min-w-0 items-start gap-2.5">
          <Icon icon="solar:pin-linear" width={16} className="text-warning mt-0.5 shrink-0" aria-hidden />
          <div className="min-w-0">
            <p className="text-foreground text-sm">
              Fermo su <span className="font-mono">{project.pinned_sha.slice(0, 7)}</span>
              {project.pinned_at && ` · ${formatRelative(project.pinned_at)}`}
            </p>
            <p className="text-muted mt-0.5 text-xs">
              Ogni deploy ricostruisce questo commit di {project.source_branch}, e gli aggiornamenti automatici sono sospesi
              finché resta fermo.
            </p>
          </div>
        </div>

        <div className="flex shrink-0 flex-wrap gap-2">
          <Button variant="ghost" size="sm" onPress={onOpenVersions}>
            Cambia versione
          </Button>
          <Button variant="outline" size="sm" onPress={onReleasePin}>
            <Icon icon="solar:rewind-back-linear" width={16} aria-hidden />
            Torna all&apos;ultimo commit
          </Button>
        </div>
      </div>
    </Panel>
  );
});

type HistoryRow = { kind: "one"; deployment: Deployment } | { kind: "skipped"; items: Deployment[] };

/**
 * Pushes skipped in a row because they touched no watched folder
 * (lib/watch-paths.ts) read as one entry, «5 push saltati»: a monorepo with
 * busy neighbours would otherwise bury its own deploys. Skips of the CI keep
 * a row each — each of those is news.
 */
function groupSkipped(list: Deployment[]): HistoryRow[] {
  const rows: HistoryRow[] = [];
  for (const deployment of list) {
    const quiet = deployment.status === "skipped" && !deployment.ci_state;
    const last = rows[rows.length - 1];
    if (quiet && last?.kind === "skipped") last.items.push(deployment);
    else if (quiet) rows.push({ kind: "skipped", items: [deployment] });
    else rows.push({ kind: "one", deployment });
  }
  return rows.flatMap((row) => (row.kind === "skipped" && row.items.length === 1 ? [{ kind: "one" as const, deployment: row.items[0] }] : [row]));
}

function SkippedGroup({ items, children }: { items: Deployment[]; children: React.ReactNode }) {
  const [open, setOpen] = useState(false);
  return (
    <Panel padding="compact">
      <button type="button" onClick={() => setOpen((v) => !v)} aria-expanded={open} className="flex w-full items-center justify-between gap-3 text-left">
        <span className="flex min-w-0 items-center gap-3">
          <StatusBadge status="skipped" className="shrink-0" />
          <span className="text-foreground text-sm">{items.length} push saltati</span>
          <span className="text-muted truncate text-xs">non toccano le cartelle osservate · {formatRelative(items[0].started_at)}</span>
        </span>
        <Icon icon={open ? "solar:alt-arrow-up-linear" : "solar:alt-arrow-down-linear"} width={16} className="text-muted shrink-0" aria-hidden />
      </button>
      {open && <div className="mt-3 space-y-2">{children}</div>}
    </Panel>
  );
}

/**
 * Every deploy, newest first, with the one in progress followed live.
 *
 * A deploy that worked and was replaced can be brought back ("Ripristina"):
 * it pins the project to that commit and rebuilds it, which is what the
 * version picker already did, offered where the history is read.
 */
export const DeploymentsTab = memo(function DeploymentsTab({
  project,
  deployments,
  loading,
  onOpenVersions,
  onReleasePin,
  onRestore,
  onCancel,
  onCiAction,
}: {
  project: Project;
  deployments: Deployment[];
  loading: boolean;
  onOpenVersions: () => void;
  onReleasePin: () => void;
  onRestore: (commitSha: string) => void;
  onCancel: () => void;
  /** «Deploy adesso», «Deploy comunque» and «Annulla» on a push gated by its CI. */
  onCiAction: (deploymentId: string, action: "deploy-now" | "cancel") => Promise<void>;
}) {
  const [cancelOpen, setCancelOpen] = useState(false);
  const canOperate = project.permission?.level !== "read";
  const canRestore = canOperate && project.source_type === "github" && Boolean(project.source_url);
  const current = project.last_deployment && deploymentActive(project.last_deployment.status) ? project.last_deployment : null;
  const listed = current ? deployments.filter((d) => d.id !== current.id) : deployments;
  const anySucceeded = deployments.some((d) => deploymentSucceeded(d.status));
  const newestId = deployments[0]?.id ?? null;
  const card = (d: Deployment) => (
    <DeploymentCard
      key={d.id}
      deployment={d}
      canRestore={canRestore && anySucceeded}
      onRestore={onRestore}
      canOperate={canOperate}
      isNewest={d.id === newestId}
      onCiAction={onCiAction}
      focused={d.id === focusId}
    />
  );

  // `?deployment=<id>`, from a mark on a chart: that row, outlined and
  // scrolled to. One older than the fifty the list holds is read on its own
  // and shown first, so the link never lands on nothing.
  const api = useNodeApi();
  const focusId = useSearchParams().get("deployment");
  const inList = focusId !== null && (current?.id === focusId || listed.some((d) => d.id === focusId));
  const older = useResource<Deployment & { project_id: string }>(
    focusId && !loading && !inList ? api(`/api/deployments/${encodeURIComponent(focusId)}?tail=1`) : null
  );
  const extra = older.data && older.data.project_id === project.id && !inList ? older.data : null;
  const history = extra ? [extra, ...listed] : listed;
  const scrolledTo = useRef<string | null>(null);
  useEffect(() => {
    if (!focusId || loading || scrolledTo.current === focusId) return;
    const row = document.getElementById(`deployment-${focusId}`);
    if (!row) return;
    scrolledTo.current = focusId;
    row.scrollIntoView({ block: "center" });
    row.focus({ preventScroll: true });
  }, [focusId, loading, history.length]);

  return (
    <div className="space-y-3">
      {current && (
        <Panel
          className={cn("scroll-mt-24 space-y-3 outline-none", current.id === focusId && "ring-accent ring-2")}
          id={`deployment-${current.id}`}
          tabIndex={current.id === focusId ? -1 : undefined}
        >
          <PanelHeader
            title="Deploy in corso"
            actions={
              canOperate ? (
                <Button variant="outline" size="sm" onPress={() => setCancelOpen(true)}>
                  <Icon icon="solar:stop-linear" width={16} aria-hidden />
                  Annulla
                </Button>
              ) : undefined
            }
          />
          <LiveDeploy key={current.id} deploymentId={current.id} />
        </Panel>
      )}

      <PinnedBanner project={project} onOpenVersions={onOpenVersions} onReleasePin={onReleasePin} />

      {/* Both the skeleton and the empty state belong to the list alone: as the
          whole tab's body they hid the banner above. */}
      {loading ? (
        Array.from({ length: 3 }, (_, i) => <SkeletonBlock key={i} className="h-20" />)
      ) : history.length === 0 && !current ? (
        <Panel>
          <EmptyState icon="solar:history-linear" title="Nessun deploy" description="La cronologia comparirà qui dopo il primo deploy del progetto." />
        </Panel>
      ) : (
        groupSkipped(history).map((row) =>
          row.kind === "one" ? (
            card(row.deployment)
          ) : (
            <SkippedGroup key={row.items[0].id} items={row.items}>
              {row.items.map(card)}
            </SkippedGroup>
          )
        )
      )}

      <ConfirmDialog
        isOpen={cancelOpen}
        onOpenChange={setCancelOpen}
        title="Annullare il deploy?"
        description="Il deploy viene interrotto e l'app si ferma: riavviala dopo, o fai un nuovo deploy."
        confirmLabel="Annulla il deploy"
        cancelLabel="Lascialo finire"
        destructive
        onConfirm={onCancel}
      />
    </div>
  );
});
