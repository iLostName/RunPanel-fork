"use client";

import Link from "next/link";
import { Popover } from "@heroui/react";
import { Pressable } from "react-aria-components";
import { cn } from "@/lib/utils";
import { useServerHref } from "@/lib/hooks/useNode";
import {
  groupDot,
  groupKey,
  groupLine,
  groupTitle,
  markLink,
  outcomeTone,
  type ChartMark,
  type ChartMarkGroup,
  type ChartMarkTone,
} from "@/lib/chart-marks";

/**
 * The deploys, crashes and scheduled restarts over a chart, as `MetricChart`
 * is handed them (`lib/chart-marks.ts`).
 */
export interface ChartMarks {
  items: readonly ChartMark[];
  /** How many older ones the server left out, for the summary. */
  omitted?: number;
  /** The project's name in front of each mark: on the Monitor, where they are many projects'. */
  showProject?: boolean;
  /** The server the marks come from, for their links; the page's own when absent. */
  memberId?: string | null;
}

export const MARK_TONE_TEXT: Record<ChartMarkTone, string> = {
  success: "text-success",
  danger: "text-danger",
  warning: "text-warning",
  muted: "text-muted",
};

/**
 * One line per group of marks, laid over the plot in HTML like the hover dot:
 * an SVG stretched to its box would stretch a dash and a dot with it.
 *
 * Each line is a press target that opens the group's list with a link per
 * mark ("Apri il deploy"). Not a tab stop: the plot already is one, and its
 * arrows reach the marks and Enter opens them, so a week of deploys does not
 * become fifty stops between a chart and the next.
 */
export function ChartMarksLayer({
  groups,
  from,
  to,
  pinned,
  onPin,
  label,
  showProject,
  memberId,
}: {
  groups: readonly ChartMarkGroup[];
  from: number;
  to: number;
  /** The key (`groupKey`) of the group whose list is open. */
  pinned: string | null;
  onPin: (key: string | null) => void;
  label: (mark: ChartMark) => string;
  showProject: boolean;
  memberId?: string | null;
}) {
  const href = useServerHref();
  const x = (ts: number) => ((ts - from) / (to - from || 1)) * 100;

  return (
    <>
      {groups.map((group) => {
        const key = groupKey(group);
        const line = groupLine(group);
        const dot = groupDot(group);
        const title = groupTitle(group);
        const words = group.marks.map(label);
        const left = Math.max(0, Math.min(100, x(group.at)));
        return (
          <Popover key={key} isOpen={pinned === key} onOpenChange={(open) => onPin(open ? key : null)}>
            <Pressable>
              <span
                role="button"
                tabIndex={-1}
                aria-label={title ? `${title}: ${words.join("; ")}` : words[0]}
                className="absolute inset-y-0 z-[1] w-3 -translate-x-1/2 cursor-pointer outline-none"
                style={{ left: `${left}%` }}
              >
                {line && (
                  <span
                    className={cn(
                      "absolute inset-y-0 left-1/2 border-l-[1.5px] border-current opacity-75",
                      line.dashed && "border-dashed",
                      MARK_TONE_TEXT[line.tone]
                    )}
                    aria-hidden
                  />
                )}
                {dot && (
                  <span
                    className={cn(
                      "absolute top-0 left-1/2 size-2 -translate-x-1/2 -translate-y-1/2 rounded-full bg-current ring-2 ring-[var(--surface)]",
                      MARK_TONE_TEXT[dot]
                    )}
                    aria-hidden
                  />
                )}
              </span>
            </Pressable>
            <Popover.Content placement="top" className="max-w-xs">
              <Popover.Dialog aria-label={title ?? words[0]} className="space-y-2 text-xs outline-none">
                {title && <p className="text-foreground font-medium">{title}</p>}
                <ul className="space-y-2">
                  {group.marks.map((mark, i) => {
                    const link = markLink(mark, showProject);
                    return (
                      <li key={`${mark.kind}-${mark.deploymentId ?? mark.at}-${i}`} className="space-y-0.5">
                        <p className="text-foreground flex items-start gap-1.5 leading-relaxed">
                          <span
                            className={cn("mt-1.5 size-1.5 shrink-0 rounded-full bg-current", MARK_TONE_TEXT[outcomeTone(mark.outcome)])}
                            aria-hidden
                          />
                          <span className="min-w-0">{words[i]}</span>
                        </p>
                        {link && (
                          <Link
                            href={memberId !== undefined ? href(link.href, memberId) : href(link.href)}
                            className="text-accent ml-3 inline-block hover:underline"
                            onClick={() => onPin(null)}
                          >
                            {link.label}
                          </Link>
                        )}
                      </li>
                    );
                  })}
                </ul>
              </Popover.Dialog>
            </Popover.Content>
          </Popover>
        );
      })}
    </>
  );
}
