"use client";

import { useState } from "react";
import { Button } from "@heroui/react";
import { Icon } from "@iconify/react";
import { useExpertMode } from "@/components/Providers";
import { FieldHint, Hint } from "@/components/ui/Hint";
import { KeyValue } from "@/components/ui/KeyValue";
import { LinkButton } from "@/components/ui/LinkButton";
import { LoadError } from "@/components/ui/LoadError";
import { Panel, PanelHeader } from "@/components/ui/Panel";
import { SelectField } from "@/components/ui/SelectField";
import { SettingToggle } from "@/components/ui/SettingToggle";
import { SkeletonText } from "@/components/ui/Skeletons";
import { MSG } from "@/lib/copy";
import { formatCount, formatRelative } from "@/lib/format";
import { useCan } from "@/lib/hooks/useMe";
import { useNodeApi, useServerHref } from "@/lib/hooks/useNode";
import { useResource } from "@/lib/hooks/useResource";
import { SLEEP_MINUTES, formatWakeTime } from "@/lib/sleep";
import { toast } from "@/lib/toast";
import { usePendingSave, type RegisterPendingSave } from "../pending-saves";
import type { Project, SettingsSectionId, SleepResponse } from "../types";

interface SleepForm {
  enabled: boolean;
  idleMinutes: number;
}

const MINUTE_OPTIONS = SLEEP_MINUTES.map((minutes) => ({
  value: String(minutes),
  label: minutes < 60 ? `${minutes} minuti` : minutes === 60 ? "1 ora" : `${minutes / 60} ore`,
}));

const iso = (ms: number | null) => (ms === null ? null : new Date(ms).toISOString());

/**
 * What the expert reads about an app's sleep, and its two buttons: the
 * connections open now, the last visit, when it would fall asleep and why
 * not yet, the wakes of today, "Addormenta ora" and "Sveglia ora". In the
 * settings under the switch, and on the overview.
 */
export function SleepDetails({ project, view, onChanged }: { project: Project; view: SleepResponse; onChanged: () => void }) {
  const api = useNodeApi();
  const [busy, setBusy] = useState(false);
  const canOperate = project.permission?.level !== "read";

  async function act(action: "sleep" | "wake") {
    setBusy(true);
    try {
      const res = await fetch(api(`/api/projects/${project.id}/sleep`), {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ action }),
      });
      const body = await res.json().catch(() => ({}));
      if (!res.ok) toast.error(body.error ?? MSG.saveFailed);
      else toast.success(action === "sleep" ? "La sto addormentando." : "La sto svegliando.");
    } catch {
      toast.error(MSG.unreachable);
    } finally {
      setBusy(false);
      // A stop or a start takes a moment: the GET says how it went.
      setTimeout(onChanged, 2_000);
    }
  }

  return (
    <div className="space-y-3">
      <KeyValue
        items={[
          ...(view.state.asleep
            ? [{ label: "Dorme da", value: formatRelative(view.state.asleepSince) }]
            : [
                { label: "Connessioni aperte adesso", value: view.connections === null ? "non si possono contare qui" : formatCount(view.connections) },
                {
                  label: "Si addormenta",
                  value:
                    view.sleepAt !== null
                      ? `tra circa ${formatRelative(iso(view.sleepAt)).replace(/^tra /, "")}`
                      : view.wait
                        ? `non ora: ${view.wait.text}`
                        : "al prossimo controllo",
                },
              ]),
          { label: "Ultima richiesta", value: view.lastRequestAt ? formatRelative(iso(view.lastRequestAt)) : "nessuna da quando contano le statistiche" },
          { label: "Svegliata oggi", value: view.state.wakesToday === 1 ? "1 volta" : `${formatCount(view.state.wakesToday)} volte` },
        ]}
      />
      {canOperate && (
        <div className="flex flex-wrap gap-2">
          {view.state.asleep ? (
            <Button variant="secondary" size="sm" isPending={busy} onPress={() => void act("wake")}>
              <Icon icon="solar:sun-linear" width={16} aria-hidden />
              Sveglia ora
            </Button>
          ) : (
            <Button variant="secondary" size="sm" isPending={busy} isDisabled={project.status !== "running"} onPress={() => void act("sleep")}>
              <Icon icon="solar:moon-sleep-linear" width={16} aria-hidden />
              Addormenta ora
            </Button>
          )}
        </div>
      )}
    </div>
  );
}

/**
 * Impostazioni › Risorse › "Mettila a dormire quando nessuno la usa": after
 * some minutes without visits the app is stopped and gives back its memory
 * and CPU; the first visit wakes it (lib/sleep.ts).
 *
 * One switch and one choice for everybody, saved with the tab's bar; when it
 * cannot go on, the switch stays off and says why. The warnings come only
 * with the switch on, the one about Compose only for a Compose stack. The
 * expert reads what the panel sees (`SleepDetails`).
 */
export function SleepPanel({
  project,
  registerPending,
  onGoToSection,
}: {
  project: Project;
  registerPending: RegisterPendingSave;
  onGoToSection: (section: SettingsSectionId) => void;
}) {
  const api = useNodeApi();
  const href = useServerHref();
  const { expert } = useExpertMode();
  const canHost = useCan("host");
  const canManage = (project.permission?.level ?? "manage") === "manage";
  const { data, error: loadError, refresh } = useResource<SleepResponse>(api(`/api/projects/${project.id}/sleep`), { intervalMs: 30_000 });
  /** The answer of the last save, newer than the load until the next one. */
  const [latest, setLatest] = useState<SleepResponse | null>(null);
  const view = latest ?? data;

  const storedJson = view ? JSON.stringify({ enabled: view.settings.enabled, idleMinutes: view.settings.idleMinutes }) : null;
  const [baseline, setBaseline] = useState<string | null>(null);
  const [form, setForm] = useState<SleepForm | null>(null);
  const [problem, setProblem] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  if (storedJson !== baseline) {
    // A fresh read replaces the form only while it has no edits of its own.
    if (!form || JSON.stringify(form) === baseline) setForm(storedJson ? (JSON.parse(storedJson) as SleepForm) : null);
    setBaseline(storedJson);
  }
  const dirty = Boolean(form && storedJson && JSON.stringify(form) !== storedJson);

  async function save(): Promise<boolean> {
    if (!form) return true;
    const res = await fetch(api(`/api/projects/${project.id}/sleep`), {
      method: "PUT",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(form),
    });
    const body = await res.json().catch(() => ({}));
    if (!res.ok) {
      setProblem(body.details?.[0]?.message ?? body.error ?? MSG.saveFailed);
      return false;
    }
    setProblem(null);
    setLatest(body as SleepResponse);
    if (body.applied && !body.applied.ok) toast.error(`Sonno salvato, ma nginx non l'ha applicato: ${body.applied.message}`);
    return true;
  }

  usePendingSave(registerPending, "sleep", "Sonno", dirty, save, () => {
    setForm(storedJson ? (JSON.parse(storedJson) as SleepForm) : null);
    setProblem(null);
  });

  async function enableTraffic() {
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
      else toast.success("Statistiche del traffico attivate.");
    } catch {
      toast.error(MSG.unreachable);
    } finally {
      setBusy(false);
      setLatest(null);
      await refresh();
    }
  }

  if (loadError && !view) return <LoadError what="il sonno dell'app" error={loadError} onRetry={() => void refresh()} />;
  if (!view || !form) {
    return (
      <Panel>
        <SkeletonText className="w-full" />
      </Panel>
    );
  }

  const blockers = view.blockers;
  const preview = blockers.find((b) => b.code === "preview");
  const blocked = blockers.length > 0 && !view.settings.enabled;
  const update = (patch: Partial<SleepForm>) => setForm((current) => (current ? { ...current, ...patch } : current));
  const wakeTime = formatWakeTime(view.state.lastWakeMs);

  if (preview) {
    return (
      <Panel className="space-y-3">
        <PanelHeader title="Sonno" description="Ferma l'app quando nessuno la usa, e la risveglia alla prima visita" />
        <Hint icon="solar:moon-sleep-linear">{preview.message}</Hint>
        {view.previewOf && (
          <LinkButton href={href(`/projects/${view.previewOf}?tab=settings&section=previews`)} variant="secondary" size="sm">
            Apri le anteprime di produzione
          </LinkButton>
        )}
      </Panel>
    );
  }

  return (
    <Panel className="space-y-4">
      <PanelHeader title="Sonno" description="Ferma l'app quando nessuno la usa, e la risveglia alla prima visita" />
      <SettingToggle
        label="Mettila a dormire quando nessuno la usa"
        description={
          wakeTime
            ? `La prima visita dopo il sonno aspetta qualche secondo. Intanto vede la tua pagina di manutenzione con «Sto svegliando l'app…». L'ultima volta si è svegliata in ${wakeTime}.`
            : "La prima visita dopo il sonno aspetta qualche secondo. Intanto vede la tua pagina di manutenzione con «Sto svegliando l'app…»."
        }
        isSelected={form.enabled}
        onChange={(enabled) => update({ enabled })}
        isDisabled={blocked || !canManage}
      />

      {blockers.length > 0 && (
        <div className="space-y-2">
          {view.settings.enabled && <p className="text-warning text-meta">Il sonno è acceso, ma ora non può funzionare:</p>}
          {blockers.map((blocker) => (
            <p key={blocker.code} className="text-muted text-meta leading-relaxed">
              {blocker.message}
            </p>
          ))}
          <div className="flex flex-wrap gap-2">
            {blockers.some((b) => b.code === "no-names") && (
              <Button variant="secondary" size="sm" onPress={() => onGoToSection("addresses")}>
                Aggiungi un indirizzo
              </Button>
            )}
            {blockers.some((b) => b.code === "traffic-off") &&
              (canHost ? (
                <Button variant="secondary" size="sm" isPending={busy} onPress={() => void enableTraffic()}>
                  Attiva le statistiche
                </Button>
              ) : (
                <p className="text-muted text-meta">Chiedi a chi gestisce il server di attivarle in Domini.</p>
              ))}
          </div>
        </div>
      )}

      {problem && (
        <p role="alert" className="text-danger text-meta leading-relaxed">
          {problem}
        </p>
      )}

      {form.enabled && (
        <>
          <div className="max-w-xs">
            <SelectField
              label="Dopo quanto tempo senza visite"
              value={String(form.idleMinutes)}
              onChange={(value) => update({ idleMinutes: Number(value) })}
              options={MINUTE_OPTIONS}
            />
            <FieldHint className="mt-1">Le visite dei bot e dei motori di ricerca non la tengono sveglia.</FieldHint>
          </div>
          <ul className="text-muted text-meta list-disc space-y-1 pl-5 leading-relaxed">
            {view.runtime === "compose" && (
              <li>Si fermano tutti i container dello stack, anche i worker. I database creati dal pannello restano accesi.</li>
            )}
            <li>Chi apre l&apos;app da IP:porta non la sveglia: lo fanno solo gli indirizzi.</li>
            <li>
              Se l&apos;app fa lavori al suo interno (cron, code), mentre dorme non li fa. Usa le Attività pianificate: un&apos;app
              in container la svegliano loro.
            </li>
            <li>Se riceve webhook, il primo dopo il sonno può fallire: chi lo manda di solito riprova.</li>
            <li>Per un sito che vive dei motori di ricerca il sonno non è consigliato: la prima visita di un crawler aspetta.</li>
          </ul>
        </>
      )}

      {view.state.failures > 0 && (
        <Hint tone="warn" title="L'ultimo risveglio non è riuscito">
          {view.state.lastError ?? "L'app non è ripartita."}{" "}
          {view.state.nextWakeAt ? `Il pannello riprova alla prossima visita, ${formatRelative(view.state.nextWakeAt)}.` : ""}
        </Hint>
      )}

      {expert && view.settings.enabled && (
        <div className="border-border border-t pt-4">
          <SleepDetails
            project={project}
            view={view}
            onChanged={() => {
              setLatest(null);
              void refresh();
            }}
          />
        </div>
      )}
    </Panel>
  );
}
