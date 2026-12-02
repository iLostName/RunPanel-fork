"use client";

import { useMemo, useState } from "react";
import { Button } from "@heroui/react";
import { Icon } from "@iconify/react";
import { SettingToggle } from "@/components/ui/SettingToggle";
import { SelectField } from "@/components/ui/SelectField";
import { Technical } from "@/components/ui/Technical";
import { KeyValue } from "@/components/ui/KeyValue";
import { Badge, type BadgeTone } from "@/components/ui/Badge";
import { toast } from "@/lib/toast";
import { MSG } from "@/lib/copy";
import { useNodeApi } from "@/lib/hooks/useNode";
import { nextAfter, parseCron } from "@/lib/cron";
import type { WeeklyStatus } from "@/lib/notify-channels";
import {
  ALARM_WORDS,
  WEEKDAY_NAMES,
  WEEKDAY_ORDER,
  WEEKLY_CATCH_UP_MS,
  WEEKLY_DEFAULT,
  diskFree,
  itBytes,
  itDuration,
  itInteger,
  itPercent,
  nextWeeklyAt,
  sendWords,
  weeklyCron,
  type WeekFacts,
  type WeeklyLevel,
  type WeeklySchedule,
} from "@/lib/weekly-summary";
import { NotifyBody } from "./NotifyBody";

interface Preview {
  level: WeeklyLevel;
  title: string;
  body: string;
  quiet: boolean;
  facts: WeekFacts;
}

const two = (value: number) => String(value).padStart(2, "0");
const DAYS = WEEKDAY_ORDER.map((day) => ({ value: String(day), label: WEEKDAY_NAMES[day][0].toUpperCase() + WEEKDAY_NAMES[day].slice(1) }));
const HOURS = Array.from({ length: 24 }, (_, hour) => ({ value: String(hour), label: two(hour) }));

/** Every quarter of an hour, plus the minute already chosen if it is not on that grid. */
function minuteOptions(current: number) {
  const values = new Set([0, 15, 30, 45, current]);
  return [...values].sort((a, b) => a - b).map((minute) => ({ value: String(minute), label: two(minute) }));
}

const LEVEL: Record<WeeklyLevel, { label: string; tone: BadgeTone }> = {
  ok: { label: "Tutto bene", tone: "success" },
  warn: { label: "Da guardare", tone: "warning" },
  danger: { label: "Qualcosa non va", tone: "danger" },
};

const same = (a: WeeklySchedule, b: WeeklySchedule) => a.weekday === b.weekday && a.hour === b.hour && a.minute === b.minute;

/**
 * When the summary goes next, with the scheduler's own rule (lib/weekly-summary.ts):
 * what is stored while the day and the hour are those saved — «soon» when it
 * is due and the scheduler is about to catch it up — and otherwise the first
 * one from now in the panel's zone, never within six days of the last one sent.
 */
function upcoming(schedule: WeeklySchedule, saved: WeeklyStatus | null, timeZone: string): number | "soon" | null {
  const now = Date.now();
  if (saved?.nextAt && same(schedule, saved)) {
    const stored = Date.parse(saved.nextAt);
    if (Number.isFinite(stored) && stored >= now) return stored;
    if (Number.isFinite(stored) && now - stored <= WEEKLY_CATCH_UP_MS) return "soon";
  }
  const parsed = parseCron(weeklyCron(schedule));
  if (!parsed.ok) return null;
  const last = saved?.lastAt ? Date.parse(saved.lastAt) : Number.NaN;
  return nextWeeklyAt(now, Number.isFinite(last) ? last : null, (from) => nextAfter(parsed.spec, new Date(from), timeZone)?.getTime() ?? null);
}

function upcomingWords(next: number | "soon" | null, timeZone: string): string {
  if (next === "soon") return "Prossimo invio: tra poco";
  return next === null ? "Nessun invio in programma" : `Prossimo invio: ${sendWords(next, timeZone)}`;
}

/** The numbers behind the preview, for expert mode. */
function rawCounts(facts: WeekFacts) {
  const { deploys, backups, disk, traffic, security } = facts;
  return [
    {
      label: "Deploy",
      value: `${deploys.ok} riusciti, ${deploys.failed} falliti, ${deploys.running} in corso · ${deploys.waiting} in attesa della CI, ${deploys.skipped} push saltati`,
    },
    {
      label: "Disponibilità",
      value:
        facts.uptime.length === 0
          ? "nessuna app controllata"
          : facts.uptime
              .map((app) => `${app.name} ${itPercent(app.ratio)} su ${itInteger(app.checks)} controlli, ${app.outages} interruzioni (${itDuration(app.downMs)})`)
              .join(" · "),
    },
    { label: "Backup", value: `${backups.ok} riusciti, ${backups.partial} parziali, ${backups.failed} falliti · ${itBytes(backups.bytes)}` },
    {
      label: "Disco",
      value: disk
        ? `${itBytes(disk.usedBytes)} su ${itBytes(disk.totalBytes)}, ${itBytes(diskFree(disk))} liberi,${disk.growthBytes >= 0 ? "+" : "-"}${itBytes(Math.abs(disk.growthBytes))} in ${itDuration(disk.spanMs)}`
        : "nessuna lettura del Monitor",
    },
    { label: "Allarmi", value: facts.alarms.length === 0 ? "nessuno" : facts.alarms.map((alarm) => `${ALARM_WORDS[alarm.kind] ?? alarm.kind} ×${alarm.count}`).join(", ") },
    { label: "Cron", value: facts.cron.length === 0 ? "nessuno giù" : facts.cron.map((outage) => `${outage.name} ×${outage.count}`).join(", ") },
    {
      label: "Traffico",
      value: traffic
        ? `${itInteger(traffic.requests)} richieste (prima: ${traffic.previousRequests === null ? "—" : itInteger(traffic.previousRequests)}), ${itInteger(traffic.visitors)} visitatori`
        : "nessun dato",
    },
    { label: "Sicurezza", value: security ? `${security.toFix} da sistemare` : "nessun controllo" },
    { label: "Periodo", value: `${facts.from} → ${facts.to}`, mono: true },
  ];
}

/**
 * «Riepilogo settimanale» in a channel's dialog: a switch, off by default,
 * and when on the day and the hour, when it goes next, the preview, and —
 * for a saved channel — sending one now.
 */
export function WeeklySummarySection({
  value,
  onChange,
  saved,
  channelId,
  channelName,
  channelEnabled,
  timeZone,
}: {
  /** Null when off. */
  value: WeeklySchedule | null;
  onChange: (next: WeeklySchedule | null) => void;
  /** What is stored, for «Prossimo invio». */
  saved: WeeklyStatus | null;
  /** A saved channel's: «Invia ora un'anteprima» sends to it. */
  channelId: string | null;
  channelName: string;
  /** A channel switched off sends nothing, its summary included. */
  channelEnabled: boolean;
  /** The panel's zone, which the day and the hour are read in. */
  timeZone: string;
}) {
  const api = useNodeApi();
  // What the switch brings back when it is turned on again: the three fields only, which is all the API takes.
  const [remembered, setRemembered] = useState<WeeklySchedule>(() => {
    const from = value ?? saved ?? WEEKLY_DEFAULT;
    return { weekday: from.weekday, hour: from.hour, minute: from.minute };
  });
  const [preview, setPreview] = useState<Preview | null>(null);
  const [loading, setLoading] = useState(false);
  const [sending, setSending] = useState(false);

  const nextAt = useMemo(() => (value ? upcoming(value, saved, timeZone) : null), [value, saved, timeZone]);

  function set(next: WeeklySchedule) {
    setRemembered(next);
    onChange(next);
  }

  async function showPreview() {
    setLoading(true);
    try {
      const res = await fetch(api("/api/notifications/weekly"));
      const body = (await res.json().catch(() => ({}))) as Partial<Preview> & { error?: string };
      if (!res.ok || typeof body.body !== "string" || !body.facts) {
        toast.error(body.error ?? "Anteprima non disponibile");
        return;
      }
      setPreview(body as Preview);
    } catch {
      toast.error(MSG.unreachable);
    } finally {
      setLoading(false);
    }
  }

  async function sendNow() {
    if (!channelId) return;
    setSending(true);
    try {
      const res = await fetch(api(`/api/notifications/channels/${channelId}/weekly`), { method: "POST" });
      const body = (await res.json().catch(() => ({}))) as { ok?: boolean; error?: string };
      if (body.ok) toast.success(`Riepilogo inviato a «${channelName}»: controlla che sia arrivato.`);
      else toast.error(body.error ?? "Invio non riuscito");
    } catch {
      toast.error(MSG.unreachable);
    } finally {
      setSending(false);
    }
  }

  return (
    <div className="space-y-3">
      <SettingToggle
        label="Riepilogo settimanale"
        description="Una volta a settimana, un messaggio con com'è andata: deploy, disponibilità, backup, disco e allarmi."
        isSelected={value !== null}
        onChange={(on) => onChange(on ? remembered : null)}
      />

      {value && (
        <>
          <div className="grid gap-4 sm:grid-cols-3">
            <SelectField label="Giorno" value={String(value.weekday)} onChange={(day) => set({ ...value, weekday: Number(day) })} options={DAYS} />
            <SelectField label="Ora" value={String(value.hour)} onChange={(hour) => set({ ...value, hour: Number(hour) })} options={HOURS} />
            <SelectField
              label="Minuti"
              value={String(value.minute)}
              onChange={(minute) => set({ ...value, minute: Number(minute) })}
              options={minuteOptions(value.minute)}
            />
          </div>

          <p className="text-muted text-sm">
            {channelEnabled ? upcomingWords(nextAt, timeZone) : "Il canale è spento: il riepilogo riparte quando lo riattivi."}
            <Technical>
              <span className="text-meta"> · ora di {timeZone}</span>
            </Technical>
          </p>

          <div className="flex flex-wrap items-center gap-2">
            <Button size="sm" variant="secondary" isPending={loading} isDisabled={loading} onPress={() => void showPreview()}>
              <Icon icon="solar:eye-linear" width={15} aria-hidden />
              Vedi l&apos;anteprima
            </Button>
            {channelId && (
              <Button size="sm" variant="ghost" isPending={sending} isDisabled={sending} onPress={() => void sendNow()}>
                <Icon icon="solar:plain-linear" width={15} aria-hidden />
                Invia ora un&apos;anteprima
              </Button>
            )}
          </div>

          {preview && (
            <div className="border-border space-y-2 rounded-[var(--radius)] border px-3 py-3" aria-live="polite">
              <div className="flex flex-wrap items-center gap-2">
                <span className="text-foreground text-sm font-medium">{preview.title}</span>
                <Badge tone={LEVEL[preview.level].tone}>{LEVEL[preview.level].label}</Badge>
              </div>
              <NotifyBody html={preview.body} className="text-muted text-sm leading-relaxed" />
              <Technical>
                <div className="border-separator border-t pt-2">
                  <KeyValue items={rawCounts(preview.facts)} className="text-xs" />
                </div>
              </Technical>
            </div>
          )}
        </>
      )}
    </div>
  );
}
