"use client";

import { useState } from "react";
import { Button } from "@heroui/react";
import { MetricChart, formatMetric } from "@/components/charts/MetricChart";
import type { ChartMarks } from "@/components/charts/ChartMarks";
import { useExpertMode } from "@/components/Providers";
import { EmptyState } from "@/components/ui/EmptyState";
import { Hint } from "@/components/ui/Hint";
import { KeyValue } from "@/components/ui/KeyValue";
import { LoadError } from "@/components/ui/LoadError";
import { Panel, PanelHeader } from "@/components/ui/Panel";
import { Segmented } from "@/components/ui/Segmented";
import { SkeletonBlock } from "@/components/ui/Skeletons";
import { StatTile } from "@/components/ui/StatTile";
import { useProjectTraffic, type ProjectTraffic } from "@/components/traffic/useProjectTraffic";
import { MSG } from "@/lib/copy";
import { formatBytes, formatCount, formatRelative } from "@/lib/format";
import { useNodeApi } from "@/lib/hooks/useNode";
import { toast } from "@/lib/toast";
import type { TrafficRange } from "@/lib/traffic";
import type { Project, SettingsSectionId, TabId } from "./types";

const RANGES = [
  { value: "24h" as const, label: "24 ore" },
  { value: "7d" as const, label: "7 giorni" },
  { value: "30d" as const, label: "30 giorni" },
];

const NOTE =
  "Visitatori stimati (±2%) e contati giorno per giorno: la stessa persona in due giorni conta due volte. Conta solo le visite che passano dagli indirizzi, non quelle da IP:porta.";

const iso = (ms: number) => new Date(ms).toISOString();

/**
 * Who visits the project's addresses, from the logs nginx writes for them:
 * visitors, pages, errors, where people come from. No cookies and no script
 * in the site, and no address kept — see `lib/traffic.ts`.
 *
 * Only for a project with a port: without one there is no address to visit,
 * the way a native project has no Terminale. The expert's extras — classes,
 * response times, each address, the reader — sit below the plain numbers.
 */
export function TrafficTab({ project, onGoTo }: { project: Project; onGoTo: (tab: TabId, section?: SettingsSectionId) => void }) {
  const [range, setRange] = useState<TrafficRange>("24h");
  // With the deploys of the period: a jump in errors reads next to the version that brought it.
  const { data, error, loading, stale, refresh } = useProjectTraffic(project.id, range, { marks: true });
  const { expert } = useExpertMode();
  const canManage = (project.permission?.level ?? "manage") === "manage";

  if (!data && loading) {
    return (
      <div className="space-y-4">
        <SkeletonBlock className="h-10" />
        <SkeletonBlock className="h-56" />
      </div>
    );
  }
  if (!data) return <LoadError what="il traffico" error={error ?? MSG.unreachable} onRetry={() => void refresh()} />;

  const counted = data.totals.requests > 0 || data.lastRequestAt !== null;
  if (data.state !== "on" && !counted) {
    return <NotCounting data={data} canManage={canManage} onGoTo={onGoTo} onChanged={refresh} />;
  }

  const { totals, series } = data;
  const marks = data.marks ? { items: data.marks, omitted: data.marksOmitted } : null;
  const common = { t: series.t, from: data.from, to: data.to, step: data.step, range: data.range, stale, height: 112, marks };

  return (
    <div className="space-y-4">
      {data.state !== "on" && <StateHint data={data} />}

      <div className="flex flex-wrap items-center justify-between gap-3">
        <Segmented value={range} onChange={setRange} options={RANGES} label="Periodo" />
        <p className="text-muted text-sm">
          {data.lastRequestAt ? `Ultima visita ${formatRelative(iso(data.lastRequestAt))}` : "Ancora nessuna visita"}
        </p>
      </div>

      <div className="grid grid-cols-1 gap-3 sm:grid-cols-3">
        <StatTile icon="solar:users-group-rounded-linear" label="Visitatori" value={formatCount(totals.visitors)} />
        <StatTile icon="solar:document-text-linear" label="Pagine viste" value={formatCount(totals.pageviews)} />
        <StatTile
          icon="solar:danger-triangle-linear"
          label="Errori"
          value={totals.errorRate === null ? "—" : formatMetric(totals.errorRate * 100, "percent")}
          note={
            totals.errorRate === null ? undefined : totals.s5xx > 0 ? (
              <span className="text-danger">
                {formatCount(totals.s5xx)} {totals.s5xx === 1 ? "risposta dell'app con errore" : "risposte dell'app con errore"}
              </span>
            ) : (
              "nessun errore"
            )
          }
        />
      </div>

      <Panel>
        <MetricChart
          {...common}
          title="Richieste"
          unit="count"
          series={[
            { label: "Richieste", values: series.requests },
            { label: "Errori", values: series.errors, tone: "danger" },
          ]}
          current={formatCount(totals.requests)}
          emptyText="Ancora nessuna richiesta in questo periodo."
        />
      </Panel>

      <div className="grid grid-cols-1 gap-4 lg:grid-cols-2">
        <TopList title="Pagine più viste" rows={data.topPaths} mono empty="Nessuna pagina vista in questo periodo." />
        <TopList title="Da dove arrivano" rows={data.topReferrers} empty="Nessun sito di provenienza: chi arriva scrive l'indirizzo, o lo apre da un'app." />
      </div>

      {expert && <ExpertDetails data={data} common={common} />}

      {data.cloudflare && (
        <Hint>Alcuni indirizzi sono dietro Cloudflare: le richieste servite dalla sua cache non arrivano qui.</Hint>
      )}
      <p className="text-muted text-xs">{NOTE}</p>
    </div>
  );
}

function TopList({ title, rows, empty, mono = false }: { title: string; rows: ProjectTraffic["topPaths"]; empty: string; mono?: boolean }) {
  const top = rows[0]?.hits ?? 0;
  return (
    <Panel className="space-y-3">
      <PanelHeader title={title} />
      {rows.length === 0 ? (
        <p className="text-muted text-sm">{empty}</p>
      ) : (
        <ul className="space-y-1.5">
          {rows.map((row) => (
            <li key={row.value} className="relative flex items-center justify-between gap-3 overflow-hidden rounded-sm px-2 py-1 text-sm">
              {/* How each compares with the first, as a bar behind the text. */}
              <span className="bg-accent/10 absolute inset-y-0 left-0" style={{ width: `${top > 0 ? Math.max(2, (row.hits / top) * 100) : 0}%` }} aria-hidden />
              <span className={`text-foreground relative min-w-0 truncate ${mono ? "font-mono text-xs" : ""}`}>{row.value}</span>
              <span className="text-muted relative shrink-0 tabular-nums">{formatCount(row.hits)}</span>
            </li>
          ))}
        </ul>
      )}
    </Panel>
  );
}

function StateHint({ data }: { data: ProjectTraffic }) {
  const text =
    data.state === "off"
      ? (data.reason ?? "Le statistiche sono spente su questo server: qui sotto i numeri di quando erano accese.")
      : data.state === "no-hosts"
        ? "Il progetto non ha più indirizzi: qui sotto i numeri di quando ne aveva."
        : (data.reason ?? "Su questo server le statistiche non sono disponibili.");
  return <Hint tone="warn">{text}</Hint>;
}

/** Why there is nothing to show, and the one step that changes it. */
function NotCounting({
  data,
  canManage,
  onGoTo,
  onChanged,
}: {
  data: ProjectTraffic;
  canManage: boolean;
  onGoTo: (tab: TabId, section?: SettingsSectionId) => void;
  onChanged: () => Promise<void>;
}) {
  const api = useNodeApi();
  const [busy, setBusy] = useState(false);

  async function enable() {
    setBusy(true);
    try {
      const res = await fetch(api("/api/domains/traffic"), {
        method: "PUT",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ enabled: true }),
      });
      const body = await res.json().catch(() => ({}));
      if (!res.ok) toast.error(body.details?.[0]?.message ?? body.error ?? MSG.saveFailed);
      else if (body.settings?.problem) toast.error(body.settings.problem);
      else if (body.applied && !body.applied.ok) toast.error(body.applied.message);
      else if (body.notApplied) toast.success(`Attivate. Su nginx arrivano appena è pronto: ${body.notApplied}`);
      else toast.success("Statistiche attivate: i primi numeri arrivano con la prossima visita.");
    } catch {
      toast.error(MSG.unreachable);
    } finally {
      setBusy(false);
      await onChanged();
    }
  }

  if (data.state === "no-hosts") {
    return (
      <EmptyState
        icon="solar:link-round-linear"
        title="Ancora nessun indirizzo"
        description="Le statistiche arrivano dagli indirizzi: aggiungine uno in Impostazioni › Indirizzi."
        action={
          canManage ? (
            <Button size="sm" variant="secondary" onPress={() => onGoTo("settings", "addresses")}>
              Aggiungi un indirizzo
            </Button>
          ) : undefined
        }
        className="border-border rounded-[var(--radius)] border border-dashed"
      />
    );
  }
  if (data.state === "off") {
    return (
      <div className="space-y-3">
        {data.reason && <Hint tone="warn">{data.reason}</Hint>}
        <EmptyState
          icon="solar:chart-2-linear"
          title="Statistiche spente"
          description={
            data.canEnable
              ? "Le statistiche sono spente su questo server. I numeri vengono dal log di nginx: niente cookie e niente script nei tuoi siti."
              : "Le statistiche sono spente su questo server. Chiedi a chi gestisce il server di attivarle in Domini."
          }
          action={
            data.canEnable ? (
              <Button size="sm" variant="primary" isPending={busy} onPress={() => void enable()}>
                Attiva
              </Button>
            ) : undefined
          }
          className="border-border rounded-[var(--radius)] border border-dashed"
        />
      </div>
    );
  }
  return (
    <EmptyState
      icon="solar:forbidden-circle-linear"
      title="Statistiche non disponibili"
      description={data.reason ?? "Su questo server le statistiche del traffico non sono disponibili."}
      className="border-border rounded-[var(--radius)] border border-dashed"
    />
  );
}

/** What only an expert reads: classes, response times, each address, the reader. */
function ExpertDetails({
  data,
  common,
}: {
  data: ProjectTraffic;
  common: { t: number[]; from: number; to: number; step: number; range: TrafficRange; stale: boolean; height: number; marks: ChartMarks | null };
}) {
  const { totals, series } = data;
  const share = (part: number) => (totals.requests > 0 ? ` (${formatMetric((part / totals.requests) * 100, "percent")})` : "");
  return (
    <div className="space-y-4">
      <div className="grid grid-cols-1 gap-4 lg:grid-cols-2">
        <Panel className="space-y-3">
          <PanelHeader title="Richieste per tipo" />
          <KeyValue
            items={[
              { label: "2xx riuscite", value: formatCount(totals.s2xx) },
              { label: "3xx reindirizzate", value: formatCount(totals.s3xx) },
              { label: "4xx errori del client", value: formatCount(totals.s4xx) },
              { label: "5xx errori dell'app", value: formatCount(totals.s5xx) },
              { label: "Bot", value: `${formatCount(totals.bots)}${share(totals.bots)}` },
              { label: "Pagina di manutenzione", value: formatCount(totals.pageServed) },
              { label: "Dati inviati", value: formatBytes(totals.bytes) },
            ]}
          />
        </Panel>
        <Panel>
          <MetricChart
            {...common}
            title="Tempo di risposta dell'app"
            unit="ms"
            series={[
              { label: "p50", values: series.p50 },
              { label: "p95", values: series.p95, tone: "muted" },
            ]}
            current={totals.p50 !== null ? `p50 ${formatMetric(totals.p50, "ms")} · p95 ${formatMetric(totals.p95, "ms")}` : undefined}
            emptyText="Nessuna risposta dell'app misurata in questo periodo."
          />
        </Panel>
      </div>

      {data.hosts.length > 0 && (
        <Panel className="space-y-3">
          <PanelHeader title="Per indirizzo" />
          <div className="overflow-x-auto">
            <table className="w-full text-sm">
              <thead>
                <tr className="text-muted border-border border-b text-left text-xs">
                  <th className="py-2 pr-4 font-medium">Indirizzo</th>
                  <th className="py-2 pr-4 font-medium">Richieste</th>
                  <th className="py-2 pr-4 font-medium">Visitatori</th>
                  <th className="py-2 pr-4 font-medium">Pagine viste</th>
                  <th className="py-2 pr-4 font-medium">4xx / 5xx</th>
                  <th className="py-2 font-medium">Dati</th>
                </tr>
              </thead>
              <tbody>
                {data.hosts.map((host) => (
                  <tr key={host.hostname} className="border-border/50 border-b last:border-0">
                    <td className="text-foreground py-2 pr-4 font-mono text-xs">{host.hostname}</td>
                    <td className="text-muted py-2 pr-4 tabular-nums">{formatCount(host.requests)}</td>
                    <td className="text-muted py-2 pr-4 tabular-nums">{formatCount(host.visitors)}</td>
                    <td className="text-muted py-2 pr-4 tabular-nums">{formatCount(host.pageviews)}</td>
                    <td className="text-muted py-2 pr-4 tabular-nums">
                      {formatCount(host.s4xx)} / <span className={host.s5xx > 0 ? "text-danger" : undefined}>{formatCount(host.s5xx)}</span>
                    </td>
                    <td className="text-muted py-2 tabular-nums">{formatBytes(host.bytes)}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        </Panel>
      )}

      <Panel className="space-y-3">
        <PanelHeader title="Lettura dei log" description="Il pannello legge il log di nginx di ogni indirizzo ogni 15 secondi" />
        <KeyValue
          items={[
            { label: "Ultima lettura", value: data.reader.lastReadAt ? formatRelative(iso(data.reader.lastReadAt)) : "mai" },
            { label: "Da leggere", value: formatBytes(data.reader.lagBytes) },
          ]}
        />
        {data.reader.errors.map((entry) => (
          <p key={entry.hostname} className="text-warning text-xs">
            {entry.error}
          </p>
        ))}
      </Panel>
    </div>
  );
}
