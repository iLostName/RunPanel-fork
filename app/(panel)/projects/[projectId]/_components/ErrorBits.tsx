"use client";

import { STATUS_LABEL, type IssueStatus } from "@/lib/error-rules";
import { Badge, type BadgeTone } from "@/components/ui/Badge";
import { cn } from "@/lib/utils";

/** The small pieces «Errori» draws in more than one place. */

const STATUS_TONE: Record<IssueStatus, BadgeTone> = {
  open: "warning",
  regressed: "danger",
  resolved: "success",
  ignored: "neutral",
};

export function IssueStatusBadge({ status, resolveOnDeploy = false }: { status: IssueStatus; resolveOnDeploy?: boolean }) {
  return <Badge tone={STATUS_TONE[status]}>{status === "resolved" && resolveOnDeploy ? "Risolto al prossimo deploy" : STATUS_LABEL[status]}</Badge>;
}

/** A bar per hour of the last day, oldest first; empty hours a dot of height. */
export function HourBars({ bars, className }: { bars: readonly number[]; className?: string }) {
  const max = Math.max(1, ...bars);
  const total = bars.reduce((a, b) => a + b, 0);
  return (
    <svg
      viewBox="0 0 72 20"
      width={72}
      height={20}
      role="img"
      aria-label={`${total} ${total === 1 ? "evento" : "eventi"} nelle ultime 24 ore`}
      className={cn("text-danger shrink-0", className)}
    >
      {bars.map((count, i) => {
        const h = count === 0 ? 1 : Math.max(2, Math.round((count / max) * 20));
        return <rect key={i} x={i * 3} y={20 - h} width={2} height={h} rx={0.5} fill="currentColor" opacity={count === 0 ? 0.25 : 0.9} />;
      })}
    </svg>
  );
}

/** «3 eventi». */
export function eventsWord(n: number): string {
  return `${n.toLocaleString("it-IT")} ${n === 1 ? "evento" : "eventi"}`;
}
