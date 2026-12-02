"use client";

import { Button } from "@heroui/react";
import { Icon } from "@iconify/react";
import { Panel } from "@/components/ui/Panel";
import { Sparkline } from "@/components/ui/Sparkline";
import { formatCount } from "@/lib/format";
import { downsample } from "@/lib/metrics-math";
import { errorWords, useProjectTraffic } from "./useProjectTraffic";

/**
 * The project's last day of visits in one line, on its overview: visitors,
 * page views and errors, a small curve of the requests, and the way to the
 * Traffico tab. Shown only while the statistics are on for the project — the
 * tab says why they are not.
 */
export function TrafficSummary({ projectId, onOpen }: { projectId: string; onOpen: () => void }) {
  const { data } = useProjectTraffic(projectId, "24h");
  if (!data || data.state !== "on") return null;
  const { totals } = data;
  const nobody = totals.requests === 0;

  return (
    <Panel className="flex flex-col gap-3 sm:flex-row sm:items-center">
      <Icon icon="solar:chart-2-linear" width={20} className="text-muted hidden shrink-0 sm:block" aria-hidden />
      <p className="text-foreground min-w-0 flex-1 text-sm">
        <span className="text-muted">Ultime 24 ore: </span>
        {nobody ? (
          "ancora nessuna visita"
        ) : (
          <>
            {formatCount(totals.visitors)} {totals.visitors === 1 ? "visitatore" : "visitatori"} · {formatCount(totals.pageviews)}{" "}
            {totals.pageviews === 1 ? "pagina vista" : "pagine viste"} ·{" "}
            <span className={totals.s5xx > 0 ? "text-danger" : undefined}>{errorWords(totals.errorRate)}</span>
          </>
        )}
      </p>
      {!nobody && <Sparkline values={downsample(data.series.requests, 48)} height={28} className="sm:w-32" />}
      <Button variant="ghost" size="sm" className="self-start sm:self-auto" onPress={onOpen}>
        Dettagli
      </Button>
    </Panel>
  );
}
