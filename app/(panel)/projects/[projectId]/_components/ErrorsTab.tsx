"use client";

import { useCallback, useState } from "react";
import { useSearchParams } from "next/navigation";
import { Button, Input, Label, SearchField } from "@heroui/react";
import { Icon } from "@iconify/react";
import { toast } from "@/lib/toast";
import { MSG } from "@/lib/copy";
import { formatRelative } from "@/lib/format";
import { cn } from "@/lib/utils";
import { useResource } from "@/lib/hooks/useResource";
import { usePollInterval } from "@/lib/hooks/usePollingInterval";
import { useNodeApi } from "@/lib/hooks/useNode";
import { countWords, snippet, type ErrorSettings as Settings, type SnippetPlatform } from "@/lib/error-rules";
import type { ErrorsView } from "@/services/errors/view";
import { Panel, PanelHeader } from "@/components/ui/Panel";
import { Segmented } from "@/components/ui/Segmented";
import { SelectField } from "@/components/ui/SelectField";
import { Hint } from "@/components/ui/Hint";
import { EmptyState } from "@/components/ui/EmptyState";
import { LoadError } from "@/components/ui/LoadError";
import { SkeletonBlock } from "@/components/ui/Skeletons";
import { CommandBlock } from "@/components/ui/CommandBlock";
import { Technical } from "@/components/ui/Technical";
import { ErrorSettings } from "./ErrorSettings";
import { ErrorDetail } from "./ErrorDetail";
import { HourBars, IssueStatusBadge, eventsWord } from "./ErrorBits";
import type { Project } from "./types";

/**
 * «Errori»: the errors the app sends with the SDK of Sentry it already uses,
 * to this panel and nowhere else (lib/error-rules.ts). Off until someone who
 * manages the project switches it on; then the snippet to paste and a test
 * error, then the list — what is to look at first — and one error in detail.
 *
 * A staging copy or a preview shows its production's errors, filtered on its
 * own environment. Re-read every 15 seconds while open.
 */

type Filter = "watch" | "resolved" | "ignored" | "all";
type Sort = "last" | "frequent" | "new";

const SORT_OPTIONS: { value: Sort; label: string }[] = [
  { value: "last", label: "Visti per ultimi" },
  { value: "frequent", label: "Più frequenti" },
  { value: "new", label: "Più nuovi" },
];

const PLATFORMS: { value: SnippetPlatform; label: string }[] = [
  { value: "node", label: "Node" },
  { value: "python", label: "Python" },
  { value: "browser", label: "Browser" },
];

export function ErrorsTab({ project, onChange }: { project: Project; onChange?: () => void }) {
  const api = useNodeApi();
  const poll = usePollInterval(15_000);
  const [filter, setFilter] = useState<Filter>("watch");
  const [sort, setSort] = useState<Sort>("last");
  const [query, setQuery] = useState("");
  const [environment, setEnvironment] = useState<string>("all");
  const [platform, setPlatform] = useState<SnippetPlatform>("node");
  const [testing, setTesting] = useState(false);

  // `?issue=` opens one error: a notification's link lands there.
  const fromUrl = useSearchParams().get("issue");
  const [issue, setIssue] = useState<string | null>(fromUrl);
  const [seenUrl, setSeenUrl] = useState(fromUrl);
  if (fromUrl !== seenUrl) {
    setSeenUrl(fromUrl);
    setIssue(fromUrl);
  }
  const open = useCallback((id: string | null) => {
    setIssue(id);
    const params = new URLSearchParams(window.location.search);
    if (id) params.set("issue", id);
    else params.delete("issue");
    window.history.replaceState(null, "", `${window.location.pathname}?${params.toString()}`);
  }, []);

  const search = new URLSearchParams({ status: filter, sort });
  if (query.trim()) search.set("q", query.trim());
  if (environment !== "all") search.set("environment", environment);
  const url = api(`/api/projects/${project.id}/errors?${search.toString()}`);
  const { data, error, loading, refresh } = useResource<ErrorsView>(url, { intervalMs: issue ? 0 : poll });

  async function send(path: string, method: "PUT" | "POST" | "DELETE", body?: unknown): Promise<Record<string, unknown> | null> {
    try {
      const res = await fetch(api(path), {
        method,
        headers: body === undefined ? undefined : { "Content-Type": "application/json" },
        body: body === undefined ? undefined : JSON.stringify(body),
      });
      const answer = (await res.json().catch(() => ({}))) as Record<string, unknown>;
      if (!res.ok) {
        toast.error(typeof answer.error === "string" ? answer.error : MSG.saveFailed);
        return null;
      }
      await refresh();
      onChange?.();
      return answer;
    } catch {
      toast.error(MSG.unreachable);
      return null;
    }
  }

  const save = async (change: Partial<Settings>) => (await send(`/api/projects/${project.id}/errors`, "PUT", change)) !== null;

  async function sendTest() {
    setTesting(true);
    const answer = await send(`/api/projects/${project.id}/errors/test`, "POST");
    setTesting(false);
    if (answer) toast.success("Errore di prova ricevuto: è nell'elenco");
  }

  if (issue) {
    return (
      <div className="max-w-4xl">
        <ErrorDetail
          projectId={project.id}
          issueId={issue}
          onBack={() => open(null)}
          onChanged={() => {
            void refresh();
            onChange?.();
          }}
        />
      </div>
    );
  }

  if (error && !data) return <LoadError what="gli errori" error={error} onRetry={() => void refresh()} />;
  if (loading && !data) return <SkeletonBlock className="h-48" />;
  if (!data) return null;

  const { settings, warnings, counts, canManage } = data;

  // --- switched off -------------------------------------------------------------------
  if (!settings.enabled) {
    return (
      <div className="max-w-3xl space-y-4">
        <EmptyState
          icon="solar:bug-linear"
          title="Gli errori della tua app, qui"
          description="Usa l'SDK di Sentry che hai già: gli errori arrivano a questo pannello e restano su questo server."
          action={
            canManage ? (
              <Button variant="primary" size="sm" onPress={() => void save({ enabled: true })}>
                Attiva la raccolta
              </Button>
            ) : undefined
          }
          className="border-border rounded-[var(--radius)] border border-dashed"
        />
        {canManage && data.dsn && (
          <ErrorSettings view={data} onSave={save} onRotate={async () => (await send(`/api/projects/${project.id}/errors/key`, "POST")) !== null} onClear={async () => (await send(`/api/projects/${project.id}/errors`, "DELETE")) !== null} />
        )}
      </div>
    );
  }

  const injected = settings.injectEnv && !warnings.ownDsn;
  const code = snippet(platform, {
    dsn: platform === "browser" ? (data.dsn?.browser ?? data.dsn?.public ?? null) : (data.dsn?.app ?? null),
    injected: platform === "browser" ? Boolean(settings.injectEnv && settings.browserKey) : injected,
    browserKey: settings.browserKey,
    tunnel: settings.tunnel,
  });
  const toWatch = counts.open + counts.regressed;

  return (
    <div className="max-w-4xl space-y-4">
      {/* Warnings, the ones that need someone first. */}
      {warnings.ownDsn && settings.injectEnv && <Hint tone="warn">SENTRY_DSN è già nelle variabili del progetto: l&apos;app continua a usare quella.</Hint>}
      {settings.browserKey && !data.httpsAddress && !settings.tunnel && (
        <Hint tone="warn">Per il browser serve l&apos;indirizzo pubblico del pannello in HTTPS (Impostazioni › Generale), oppure il tunnel.</Hint>
      )}
      {warnings.dropped > 0 && <Hint tone="warn">Scartati per il limite: {countWords(warnings.dropped)} nelle ultime 24 ore.</Hint>}
      {warnings.refusedOrigin > 0 && (
        <Hint tone="warn">
          <span>
            Rifiutati per l&apos;origine: {countWords(warnings.refusedOrigin)}
            {warnings.lastRefusedOrigin ? <>, l&apos;ultimo da <span className="font-mono">{warnings.lastRefusedOrigin}</span></> : null}.
          </span>
          {canManage && warnings.lastRefusedOrigin && (
            <Button
              size="sm"
              variant="secondary"
              className="ml-2"
              onPress={() => void save({ origins: [...settings.origins, warnings.lastRefusedOrigin as string] })}
            >
              Permetti
            </Button>
          )}
        </Hint>
      )}

      {!data.anyEvent ? (
        <Panel className="space-y-3">
          <PanelHeader
            title="In attesa del primo errore"
            description={
              injected
                ? "Dal prossimo deploy o riavvio l'app riceve SENTRY_DSN: installa l'SDK e chiama init()."
                : "Installa l'SDK nell'app e passagli il DSN qui sotto."
            }
            actions={
              canManage ? (
                <Button size="sm" variant="secondary" isPending={testing} onPress={() => void sendTest()}>
                  <Icon icon="solar:test-tube-linear" width={16} aria-hidden />
                  Manda un errore di prova
                </Button>
              ) : undefined
            }
          />
          <Segmented label="Linguaggio dell'app" value={platform} onChange={setPlatform} options={PLATFORMS} />
          <CommandBlock commands={[code]} label="Codice copiato" />
          {warnings.silentSinceDeploy && canManage && (
            <Hint tone="tip">
              <span>Nessun evento dopo il deploy? L&apos;app forse non raggiunge il pannello: prova l&apos;altro indirizzo.</span>
              <Button
                size="sm"
                variant="secondary"
                className="ml-2"
                onPress={() => void save({ dsnAddress: settings.dsnAddress === "internal" ? "public" : "internal" })}
              >
                Usa l&apos;indirizzo {settings.dsnAddress === "internal" ? "pubblico" : "interno"}
              </Button>
            </Hint>
          )}
        </Panel>
      ) : (
        <>
          <div className="flex flex-wrap items-center justify-between gap-3">
            <Segmented
              label="Quali errori"
              value={filter}
              onChange={setFilter}
              options={[
                { value: "watch", label: `Da guardare${toWatch ? ` · ${toWatch}` : ""}` },
                { value: "resolved", label: `Risolti${counts.resolved ? ` · ${counts.resolved}` : ""}` },
                { value: "ignored", label: `Ignorati${counts.ignored ? ` · ${counts.ignored}` : ""}` },
                { value: "all", label: "Tutti" },
              ]}
            />
            <div className="flex flex-wrap items-center gap-2">
              {!data.environment && data.environments.length > 1 && (
                <SelectField
                  ariaLabel="Ambiente"
                  value={environment}
                  onChange={setEnvironment}
                  options={[{ value: "all", label: "Tutti gli ambienti" }, ...data.environments.map((env) => ({ value: env, label: env }))]}
                  className="w-48"
                />
              )}
              <SelectField ariaLabel="Ordine" value={sort} onChange={setSort} options={SORT_OPTIONS} className="w-44" />
            </div>
          </div>
          <SearchField value={query} onChange={setQuery} aria-label="Cerca negli errori">
            <Label className="sr-only">Cerca negli errori</Label>
            <Input placeholder="Cerca nel titolo o nel punto del codice" className="text-sm" />
          </SearchField>

          {data.issues.length === 0 ? (
            <EmptyState
              icon={filter === "watch" ? "solar:check-circle-linear" : "solar:bug-linear"}
              title={query ? "Nessun errore con queste parole" : filter === "watch" ? "Niente da guardare" : "Nessun errore qui"}
              description={filter === "watch" && !query ? "Gli errori aperti e quelli tornati compaiono qui." : undefined}
              className="border-border rounded-[var(--radius)] border border-dashed"
            />
          ) : (
            <ul className="space-y-2">
              {data.issues.map((row) => (
                <li key={row.id}>
                  <button
                    type="button"
                    onClick={() => open(row.id)}
                    className={cn(
                      "border-border bg-surface hover:bg-surface-hover w-full rounded-[var(--radius)] border px-3 py-2.5 text-left transition-colors",
                      row.status === "regressed" && "border-danger/40"
                    )}
                  >
                    {/* Spans all the way down: a button holds phrasing content only. */}
                    <span className="flex items-start gap-3">
                      <span className="block min-w-0 flex-1 space-y-0.5">
                        <span className="flex flex-wrap items-center gap-1.5">
                          <span className="text-foreground text-sm font-medium break-words">{row.title}</span>
                          {row.status !== "open" && <IssueStatusBadge status={row.status} resolveOnDeploy={row.resolveOnDeploy} />}
                          {!data.environment && row.environment !== "production" && <span className="text-muted text-meta">{row.environment}</span>}
                        </span>
                        {row.culprit && <span className="text-muted block truncate font-mono text-xs">{row.culprit}</span>}
                        <span className="text-muted text-meta block">
                          {eventsWord(row.eventCount)} · {row.last24h.toLocaleString("it-IT")} nelle ultime 24 ore · ultimo {formatRelative(row.lastSeen)} · primo{" "}
                          {formatRelative(row.firstSeen)}
                          {row.release && <> · {row.release.short}</>}
                        </span>
                      </span>
                      <HourBars bars={row.bars} className="mt-1 max-sm:hidden" />
                    </span>
                  </button>
                </li>
              ))}
            </ul>
          )}
          {canManage && (
            <div className="flex justify-end">
              <Button size="sm" variant="ghost" isPending={testing} onPress={() => void sendTest()}>
                <Icon icon="solar:test-tube-linear" width={16} aria-hidden />
                Manda un errore di prova
              </Button>
            </div>
          )}
        </>
      )}

      {canManage && (
        <ErrorSettings
          view={data}
          onSave={save}
          onRotate={async () => (await send(`/api/projects/${project.id}/errors/key`, "POST")) !== null}
          onClear={async () => (await send(`/api/projects/${project.id}/errors`, "DELETE")) !== null}
        />
      )}
      <Technical>
        <p className="text-muted text-meta">
          Gli SDK mandano a <span className="font-mono">/api/ingest/api/&lt;numero&gt;/envelope/</span>. Cookie, intestazioni di accesso, IP, email e valori delle variabili del
          progetto vengono tolti prima di salvare.
        </p>
      </Technical>
    </div>
  );
}
