"use client";

import { useMemo, useState } from "react";
import { Button } from "@heroui/react";
import { Icon } from "@iconify/react";
import { FormError } from "@/components/ui/FormError";
import { FieldHint, Hint } from "@/components/ui/Hint";
import { LoadError } from "@/components/ui/LoadError";
import { Panel, PanelHeader } from "@/components/ui/Panel";
import { Segmented } from "@/components/ui/Segmented";
import { SettingToggle } from "@/components/ui/SettingToggle";
import { SkeletonBlock } from "@/components/ui/Skeletons";
import { PHONE_QUERY, useMediaQuery } from "@/lib/hooks/useMediaQuery";
import { useNodeApi } from "@/lib/hooks/useNode";
import { useResource } from "@/lib/hooks/useResource";
import { normalizeDesign, renderMaintenancePage, servesCustomHtml, type MaintenanceDesign } from "@/lib/maintenance-page";
import { toast } from "@/lib/toast";
import { usePendingSave, type RegisterPendingSave } from "../pending-saves";
import type { Project, SettingsSectionId } from "../types";
import { DesignEditor } from "./maintenance/DesignEditor";
import { MaintenancePreview, useSettled, type PreviewDevice } from "./maintenance/MaintenancePreview";
import { PlannedPanel, fromLocalInput, toLocalInput } from "./maintenance/PlannedPanel";
import type { MaintenanceView } from "./maintenance/types";

/**
 * Impostazioni › Manutenzione: the page nginx shows in place of the app when
 * it does not answer, and the planned maintenance that shows it on purpose.
 *
 * The design saves with the tab's bar, like every setting; starting and
 * ending a maintenance are actions with their own buttons, like stopping the
 * app. Both reach nginx before their answer comes back. The preview is drawn
 * by the function that writes the file nginx serves, from what is typed now.
 */
export function MaintenanceSection({
  project,
  active,
  registerPending,
  onGoToSection,
  onPlannedChange,
}: {
  project: Project;
  /** The section is the one on screen. Nothing is fetched before it first is: a logo can weigh a little. */
  active: boolean;
  registerPending: RegisterPendingSave;
  onGoToSection: (section: SettingsSectionId) => void;
  /** The header says when a planned maintenance is on. */
  onPlannedChange: (maintenance: Project["maintenance"]) => void;
}) {
  const api = useNodeApi();
  const [opened, setOpened] = useState(active);
  if (active && !opened) setOpened(true);
  const { data, error: loadError, loading, refresh } = useResource<MaintenanceView>(
    opened ? api(`/api/projects/${project.id}/maintenance`) : null,
    { intervalMs: 0 }
  );
  /** The answer of the last change made here, which is newer than the load. */
  const [latest, setLatest] = useState<MaintenanceView | null>(null);
  const view = latest ?? data;

  const [draft, setDraft] = useState<MaintenanceDesign | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [saving, setSaving] = useState(false);

  // Back to what is stored whenever that changes — the first load, a save —
  // and never on a render that only repeats it, which would wipe what is typed.
  const storedJson = view ? JSON.stringify(view.design) : null;
  const [baseline, setBaseline] = useState<string | null>(null);
  if (storedJson !== baseline) {
    setBaseline(storedJson);
    setDraft(view ? (JSON.parse(storedJson as string) as MaintenanceDesign) : null);
    setError(null);
  }

  // The planned maintenance's note and end, here because the preview shows them as typed.
  const plannedJson = view ? JSON.stringify(view.planned) : null;
  const [plannedBaseline, setPlannedBaseline] = useState<string | null>(null);
  const [note, setNote] = useState("");
  const [until, setUntil] = useState("");
  const [previewState, setPreviewState] = useState<"down" | "planned" | null>(null);
  if (plannedJson !== plannedBaseline) {
    setPlannedBaseline(plannedJson);
    setNote(view?.planned.note ?? "");
    setUntil(toLocalInput(view?.planned.until ?? null));
    if (view) setPreviewState(view.planned.on ? "planned" : "down");
  }

  // A phone previews as a phone until someone picks otherwise.
  const phone = useMediaQuery(PHONE_QUERY);
  const [deviceChoice, setDevice] = useState<PreviewDevice | null>(null);
  const device = deviceChoice ?? (phone ? "phone" : "desktop");
  const [scheme, setScheme] = useState<"light" | "dark">("light");

  const dirty = draft !== null && storedJson !== null && JSON.stringify(draft) !== storedJson;
  const shownState = previewState ?? "down";
  const shownScheme = draft?.darkPalette ? scheme : "light";
  const html = useMemo(() => {
    if (!draft) return "";
    try {
      return renderMaintenancePage(normalizeDesign(draft), {
        planned: shownState === "planned" ? { note, until: fromLocalInput(until) } : null,
        preview: { scheme: shownScheme },
      });
    } catch {
      return "";
    }
  }, [draft, shownState, note, until, shownScheme]);
  const settledHtml = useSettled(html);

  async function save(): Promise<boolean> {
    if (!draft) return true;
    setSaving(true);
    try {
      const res = await fetch(api(`/api/projects/${project.id}/maintenance`), {
        method: "PUT",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(draft),
      });
      const body = await res.json().catch(() => ({}));
      if (!res.ok) throw new Error(body.error ?? "Salvataggio non riuscito");
      const next = body as MaintenanceView;
      setLatest(next);
      setError(null);
      if (next.applied && !next.applied.ok) toast.error(`Pagina salvata, ma nginx non l'ha applicata: ${next.applied.message}`);
      return true;
    } catch (err) {
      setError(err instanceof Error ? err.message : "Salvataggio non riuscito");
      return false;
    } finally {
      setSaving(false);
    }
  }

  function reset() {
    setDraft(storedJson ? (JSON.parse(storedJson) as MaintenanceDesign) : null);
    setError(null);
  }

  usePendingSave(registerPending, "maintenance", "Manutenzione", dirty, save, reset);

  if (!opened) return null;
  if (!view || !draft) {
    if (loadError && !loading) return <LoadError error={loadError} onRetry={() => void refresh()} what="la pagina di manutenzione" />;
    return (
      <div className="space-y-4">
        <SkeletonBlock className="h-40" />
        <SkeletonBlock className="h-96" />
      </div>
    );
  }

  const primaryHost = view.hosts.find((host) => host.served) ?? view.hosts[0] ?? null;

  function changed(next: MaintenanceView) {
    setLatest(next);
    onPlannedChange(next.planned.on ? { until: next.planned.until, since: next.planned.since } : null);
  }

  return (
    <div className="space-y-4">
      <Panel className="space-y-4">
        <PanelHeader
          title="Pagina di manutenzione"
          description="Quando il sito non risponde (app ferma, in errore o che si riavvia durante un deploy), chi lo apre vede questa pagina invece dell'errore di nginx."
          actions={
            <SettingToggle
              label="Attiva"
              hideLabelOnPhone
              isSelected={draft.enabled}
              isDisabled={!view.canEdit}
              onChange={(enabled) => setDraft({ ...draft, enabled })}
              className="w-auto"
            />
          }
        />

        {view.hosts.length === 0 ? (
          <Hint tone="warn" title="Serve un indirizzo">
            <p>
              La pagina la mostra nginx davanti agli indirizzi del progetto. Aggiungine uno, anche un indirizzo di prova, e vale da
              subito.
            </p>
            <Button size="sm" variant="secondary" className="mt-2" onPress={() => onGoToSection("addresses")}>
              <Icon icon="solar:global-linear" width={15} aria-hidden />
              Vai a Indirizzi
            </Button>
          </Hint>
        ) : !view.proxy.ready ? (
          <Hint tone="warn" title="nginx non è pronto">
            {view.proxy.detail} La pagina è salvata e arriva su nginx appena è configurato.
          </Hint>
        ) : (
          <div className="flex flex-wrap items-center gap-1.5 text-sm">
            <span className="text-muted">Vale su</span>
            {view.hosts.map((host) => (
              <a
                key={host.hostname}
                href={host.url}
                target="_blank"
                rel="noreferrer"
                title={host.served ? undefined : "nginx ora non serve questo indirizzo: guarda Indirizzi"}
                className={
                  host.served
                    ? "border-border text-foreground hover:border-accent/50 rounded-[var(--radius)] border px-1.5 py-0.5 font-mono text-meta transition-colors"
                    : "border-warning/40 text-warning rounded-[var(--radius)] border px-1.5 py-0.5 font-mono text-meta line-through"
                }
              >
                {host.hostname}
              </a>
            ))}
          </div>
        )}

        {!draft.enabled && (
          <Hint>
            Spenta: quando l&apos;app non risponde chi visita il sito vede l&apos;errore di nginx («502 Bad Gateway»). La pagina resta
            pronta per la modalità manutenzione, che la mostra comunque.
          </Hint>
        )}

        <div className="flex flex-wrap items-center gap-2">
          <Segmented<"down" | "planned">
            label="Situazione da mostrare"
            value={shownState}
            onChange={setPreviewState}
            options={[
              { value: "down", label: "Sito che non risponde" },
              { value: "planned", label: "In manutenzione" },
            ]}
          />
          <Segmented<PreviewDevice>
            label="Dispositivo"
            value={device}
            onChange={setDevice}
            options={[
              { value: "desktop", label: "Computer", icon: "solar:monitor-linear" },
              { value: "phone", label: "Telefono", icon: "solar:smartphone-linear" },
            ]}
          />
          {draft.darkPalette && (
            <Segmented<"light" | "dark">
              label="Tema del visitatore"
              value={scheme}
              onChange={setScheme}
              options={[
                { value: "light", label: "Chiaro", icon: "solar:sun-2-linear" },
                { value: "dark", label: "Scuro", icon: "solar:moon-linear" },
              ]}
            />
          )}
        </div>

        <MaintenancePreview html={settledHtml} device={device} hostname={primaryHost?.hostname ?? "il-tuo-sito.it"} />

        <FieldHint>
          Risponde con il codice 503 e «riprova più tardi»: i motori di ricerca capiscono che è temporanea e non tolgono il sito dai
          risultati. Chi apre l&apos;app direttamente dalla sua porta (http://IP:porta) non passa da nginx e non la vede.
          {servesCustomHtml(normalizeDesign(draft)) ? " L'anteprima mostra la tua pagina HTML." : ""}
        </FieldHint>
      </Panel>

      <PlannedPanel
        projectId={project.id}
        view={view}
        note={note}
        onNoteChange={(next) => {
          setNote(next);
          setPreviewState("planned");
        }}
        until={until}
        onUntilChange={(next) => {
          setUntil(next);
          setPreviewState("planned");
        }}
        onChanged={changed}
      />

      {view.canEdit ? (
        <DesignEditor
          design={draft}
          onChange={setDraft}
          statusPageUrl={view.statusPageUrl}
          onError={(message) => toast.error(message)}
        />
      ) : (
        <Hint icon="solar:lock-keyhole-minimalistic-linear">L&apos;aspetto e i testi della pagina li cambia chi gestisce le impostazioni del progetto.</Hint>
      )}

      <FormError>{error}</FormError>
      {saving && <p className="text-muted text-xs">Salvataggio della pagina di manutenzione…</p>}
    </div>
  );
}
