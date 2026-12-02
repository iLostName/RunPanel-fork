"use client";

import { useState } from "react";
import { Button, Input, Label, TextField } from "@heroui/react";
import { Icon } from "@iconify/react";
import { ConfirmDialog } from "@/components/ui/ConfirmDialog";
import { CopyField } from "@/components/ui/CopyField";
import { FormError } from "@/components/ui/FormError";
import { Code, FieldHint, Hint } from "@/components/ui/Hint";
import { LoadError } from "@/components/ui/LoadError";
import { Panel, PanelHeader } from "@/components/ui/Panel";
import { Segmented } from "@/components/ui/Segmented";
import { SelectField } from "@/components/ui/SelectField";
import { SettingToggle } from "@/components/ui/SettingToggle";
import { SkeletonBlock } from "@/components/ui/Skeletons";
import { Advanced, Technical } from "@/components/ui/Technical";
import { useClipboard } from "@/lib/hooks/useClipboard";
import { useNodeApi } from "@/lib/hooks/useNode";
import { useResource } from "@/lib/hooks/useResource";
import { toast } from "@/lib/toast";
import { isBlockedRepoHost } from "@/lib/validation";
import {
  badgeMarkdown,
  deployBadgeText,
  deployButtonFile,
  deployButtonText,
  readmeSnippets,
  renderBadge,
  uptimeBadgeText,
  type BadgeFile,
  type BadgeLang,
  type BadgeText,
  type DeployBadgeState,
  type UptimePeriod,
} from "@/lib/badge";
import { DEPLOY_LINK_RUNTIMES, deployLinkPath, parseDeployLink, type DeployLinkRuntime } from "@/lib/deploy-link";
import { usePendingSave, type RegisterPendingSave } from "../pending-saves";
import type { Project } from "../types";

/** `GET /api/projects/{id}/badges` — services/badges/view.ts. */
interface BadgesView {
  deploy: boolean;
  uptime: boolean;
  uptimePeriod: UptimePeriod;
  lang: BadgeLang;
  canEdit: boolean;
  preview: { deploy: DeployBadgeState; up24h: number | null; up30d: number | null };
  paths: Record<BadgeFile, string> | null;
  base: string | null;
  reachable: boolean | null;
  statusPageUrl: string | null;
  source: { repo: string | null; branch: string | null; runtime: string };
}

interface Draft {
  deploy: boolean;
  uptime: boolean;
  uptimePeriod: UptimePeriod;
  lang: BadgeLang;
}

const RUNTIME_LABELS: Record<DeployLinkRuntime, string> = {
  node: "Node.js",
  static: "Sito statico",
  docker: "Docker",
  compose: "Docker Compose",
  custom: "Personalizzato",
};

/** Whether GitHub can fetch from this address: not localhost, not a private network. */
function originReachable(origin: string): boolean {
  try {
    return origin ? !isBlockedRepoHost(new URL(origin).hostname) : true;
  } catch {
    return true;
  }
}

/** A badge drawn here by the same function the server draws it with, as an image. */
function BadgeImage({ text }: { text: BadgeText }) {
  const svg = renderBadge(text);
  return (
    // eslint-disable-next-line @next/next/no-img-element -- a data: image drawn here, not a file to optimise
    <img src={`data:image/svg+xml;charset=utf-8,${encodeURIComponent(svg)}`} alt={`${text.label}: ${text.message}`} height={20} />
  );
}

/**
 * Impostazioni › Badge e link: the badges a README can show, and the link that
 * opens the new project wizard on a repository.
 *
 * Two switches and a preview for whoever wants a badge; the words, the
 * period, the addresses and a new address in expert mode. Whoever can only
 * read the project sees whether they are on, never their addresses, which
 * work for anyone who has them. The switches save with the tab's bar.
 */
export function BadgesSection({
  project,
  active,
  registerPending,
}: {
  project: Project;
  /** The section is on screen: nothing is fetched before it first is. */
  active: boolean;
  registerPending: RegisterPendingSave;
}) {
  const api = useNodeApi();
  const [opened, setOpened] = useState(active);
  if (active && !opened) setOpened(true);
  const { data, error: loadError, loading, refresh } = useResource<BadgesView>(
    opened ? api(`/api/projects/${project.id}/badges`) : null,
    { intervalMs: 0 }
  );
  const [latest, setLatest] = useState<BadgesView | null>(null);
  const view = latest ?? data;

  const stored: Draft | null = view ? { deploy: view.deploy, uptime: view.uptime, uptimePeriod: view.uptimePeriod, lang: view.lang } : null;
  const storedJson = stored ? JSON.stringify(stored) : null;
  const [baseline, setBaseline] = useState<string | null>(null);
  const [draft, setDraft] = useState<Draft | null>(null);
  if (storedJson !== baseline) {
    setBaseline(storedJson);
    setDraft(stored);
  }
  const [error, setError] = useState<string | null>(null);
  const [rotateOpen, setRotateOpen] = useState(false);
  const readme = useClipboard();

  const dirty = draft !== null && storedJson !== null && JSON.stringify(draft) !== storedJson;

  async function save(): Promise<boolean> {
    if (!draft) return true;
    try {
      const res = await fetch(api(`/api/projects/${project.id}/badges`), {
        method: "PUT",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(draft),
      });
      const body = await res.json().catch(() => ({}));
      if (!res.ok) throw new Error(body.error ?? "Salvataggio non riuscito");
      setLatest(body as BadgesView);
      setError(null);
      return true;
    } catch (err) {
      setError(err instanceof Error ? err.message : "Salvataggio non riuscito");
      return false;
    }
  }

  function reset() {
    setDraft(stored);
    setError(null);
  }

  usePendingSave(registerPending, "badges", "Badge e link", dirty, save, reset);

  // The address a README will use: this panel's public one, or, for a project
  // of another server, the page's own — the one serving it to the reader.
  const origin = view?.base ?? (typeof window !== "undefined" ? window.location.origin : "");
  const reachable = view?.reachable ?? originReachable(origin);

  if (!opened) return null;
  if (!view || !draft) {
    if (loadError && !loading) return <LoadError error={loadError} onRetry={() => void refresh()} what="i badge" />;
    return <SkeletonBlock className="h-64" />;
  }

  const period = draft.uptimePeriod;
  const uptimeRatio = period === "24h" ? view.preview.up24h : view.preview.up30d;
  const snippets =
    view.paths && origin
      ? readmeSnippets({
          base: origin,
          paths: {
            ...(view.deploy ? { "deploy.svg": view.paths["deploy.svg"] } : {}),
            ...(view.uptime ? { "uptime.svg": view.paths["uptime.svg"] } : {}),
          },
          statusPageUrl: view.statusPageUrl,
        })
      : null;

  async function rotate(): Promise<boolean> {
    const res = await fetch(api(`/api/projects/${project.id}/badges/rotate`), { method: "POST" });
    const body = await res.json().catch(() => ({}));
    if (!res.ok) {
      toast.error(body.error ?? "Non è stato possibile cambiare l'indirizzo");
      return false;
    }
    setLatest(body as BadgesView);
    toast.success("Nuovo indirizzo pronto: quelli vecchi non funzionano più");
    return true;
  }

  async function copyReadme() {
    if (!snippets?.markdown) return;
    if (await readme.copy(snippets.markdown)) toast.success("Copiato: incollalo nel README");
    else toast.error("Copia non riuscita: seleziona il testo a mano");
  }

  return (
    <div className="space-y-4">
      <Panel className="space-y-4">
        <PanelHeader
          title="Badge per il README"
          description="Due immagini da mettere nel README del repository: come è andato l'ultimo deploy e quanto l'app ha risposto."
        />

        <div className="space-y-3">
          <SettingToggle
            label="Stato dell'ultimo deploy"
            isSelected={draft.deploy}
            isDisabled={!view.canEdit}
            onChange={(deploy) => setDraft({ ...draft, deploy })}
          />
          <SettingToggle
            label={period === "24h" ? "Uptime delle ultime 24 ore" : "Uptime degli ultimi 30 giorni"}
            isSelected={draft.uptime}
            isDisabled={!view.canEdit}
            onChange={(uptime) => setDraft({ ...draft, uptime })}
          />
        </div>

        <div className="flex flex-wrap items-center gap-2" aria-label="Anteprima">
          <span className="text-muted text-sm">Anteprima</span>
          <BadgeImage text={deployBadgeText(view.preview.deploy, draft.lang)} />
          <BadgeImage text={uptimeBadgeText(uptimeRatio, period, draft.lang)} />
        </div>

        <FieldHint>Chi ha l&apos;indirizzo vede solo lo stato o la percentuale: né il nome del progetto, né il server, né il commit.</FieldHint>

        {view.canEdit && !reachable && (
          <Hint tone="warn" title="Indirizzo non raggiungibile da fuori">
            GitHub non riesce a raggiungere questo indirizzo: il badge non si vedrà. Imposta l&apos;indirizzo pubblico del pannello in
            Impostazioni › Generale.
          </Hint>
        )}

        {view.canEdit ? (
          snippets?.markdown ? (
            <div className="flex flex-wrap items-center gap-2">
              <Button variant="primary" size="sm" onPress={() => void copyReadme()} isDisabled={dirty}>
                <Icon icon={readme.copied ? "solar:check-read-linear" : "solar:copy-linear"} width={16} aria-hidden />
                Copia per il README
              </Button>
              {dirty && <span className="text-muted text-xs">Salva prima le modifiche.</span>}
            </div>
          ) : (
            <p className="text-muted text-sm">Accendi un badge e salva: poi lo copi da qui per il README.</p>
          )
        ) : (
          <Hint icon="solar:lock-keyhole-minimalistic-linear">
            I badge li accende, e ne vede gli indirizzi, chi gestisce le impostazioni del progetto.
          </Hint>
        )}

        {view.canEdit && (
          <Technical>
            <div className="border-border space-y-4 border-t pt-4">
              <div className="flex flex-wrap gap-4">
                <div className="space-y-1.5">
                  <span className="text-muted text-xs font-medium">Lingua dei badge</span>
                  <Segmented<BadgeLang>
                    label="Lingua dei badge"
                    value={draft.lang}
                    onChange={(lang) => setDraft({ ...draft, lang })}
                    options={[
                      { value: "it", label: "Italiano" },
                      { value: "en", label: "Inglese" },
                    ]}
                  />
                </div>
                <div className="space-y-1.5">
                  <span className="text-muted text-xs font-medium">Uptime</span>
                  <Segmented<UptimePeriod>
                    label="Periodo dell'uptime"
                    value={draft.uptimePeriod}
                    onChange={(uptimePeriod) => setDraft({ ...draft, uptimePeriod })}
                    options={[
                      { value: "30d", label: "30 giorni" },
                      { value: "24h", label: "24 ore" },
                    ]}
                  />
                </div>
              </div>
              <FieldHint>La lingua è quella di chi legge il README, non la tua.</FieldHint>

              {view.paths && origin ? (
                <>
                  <div className="grid gap-3">
                    <CopyField label="Indirizzo del badge del deploy" value={`${origin}${view.paths["deploy.svg"]}`} wrap />
                    <CopyField label="Indirizzo del badge dell'uptime" value={`${origin}${view.paths["uptime.svg"]}`} wrap />
                    {snippets?.markdown && <CopyField label="Markdown" value={snippets.markdown} wrap />}
                    {snippets?.html && <CopyField label="HTML" value={snippets.html} wrap />}
                  </div>
                  <FieldHint>
                    Un badge spento risponde come un indirizzo che non esiste. GitHub può tenere un badge in cache per qualche minuto.
                    {view.statusPageUrl && " Il badge dell'uptime porta alla pagina di stato pubblica."}
                  </FieldHint>
                  <div>
                    <Button variant="secondary" size="sm" onPress={() => setRotateOpen(true)}>
                      <Icon icon="solar:refresh-linear" width={16} aria-hidden />
                      Rigenera l&apos;indirizzo
                    </Button>
                    <FieldHint>I badge già pubblicati smettono di funzionare.</FieldHint>
                  </div>
                </>
              ) : (
                <p className="text-muted text-sm">L&apos;indirizzo dei badge nasce al primo salvataggio.</p>
              )}
            </div>
          </Technical>
        )}

        <FormError>{error}</FormError>
      </Panel>

      {view.canEdit && <DeployLinkPanel view={view} origin={origin} />}

      <ConfirmDialog
        isOpen={rotateOpen}
        onOpenChange={setRotateOpen}
        title="Rigenerare l'indirizzo dei badge?"
        description="I badge già pubblicati smettono di funzionare subito: dovrai incollare l'indirizzo nuovo nei README."
        confirmLabel="Rigenera"
        destructive
        onConfirm={rotate}
      />
    </div>
  );
}

/**
 * «Link "Deploy su RunPanel"»: a button for a README that opens the wizard of
 * this panel on a repository, already filled in. It creates nothing.
 */
function DeployLinkPanel({ view, origin }: { view: BadgesView; origin: string }) {
  const [repo, setRepo] = useState(view.source.repo ?? "");
  const [branch, setBranch] = useState(view.source.branch ?? "");
  const [runtime, setRuntime] = useState<string>(
    (DEPLOY_LINK_RUNTIMES as readonly string[]).includes(view.source.runtime) ? view.source.runtime : ""
  );
  const lang = view.lang;

  const link = parseDeployLink({ repo: repo.trim(), branch: branch.trim(), runtime });
  const markdown =
    link && origin
      ? badgeMarkdown(
          deployButtonText(lang).label + " RunPanel",
          `${origin}/${deployButtonFile(lang)}`,
          `${origin}${deployLinkPath(link)}`
        )
      : null;

  return (
    <Advanced title="Link «Deploy su RunPanel»" summary="un pulsante per il README che apre il nuovo progetto già compilato">
      <div className="space-y-4">
        <p className="text-muted text-sm">
          Chi lo apre arriva al nuovo progetto di questo pannello, con il repository già scritto. Controlla e preme Continua: il link da
          solo non crea niente.
        </p>
        <div className="grid gap-3 sm:grid-cols-2">
          <TextField value={repo} onChange={setRepo}>
            <Label>Repository GitHub</Label>
            <Input placeholder="owner/nome" className="font-mono text-sm" />
          </TextField>
          <TextField value={branch} onChange={setBranch}>
            <Label>Branch</Label>
            <Input placeholder="quello di default" className="font-mono text-sm" />
          </TextField>
        </div>
        <SelectField
          label="Runtime"
          value={runtime}
          onChange={setRuntime}
          options={[
            { value: "", label: "Lo riconosce il pannello" },
            ...DEPLOY_LINK_RUNTIMES.map((value) => ({ value, label: RUNTIME_LABELS[value] })),
          ]}
          className="sm:max-w-xs"
        />
        <FieldHint>Il runtime del link vale solo quando il pannello non riconosce l&apos;app da solo.</FieldHint>

        {markdown ? (
          <div className="space-y-2">
            <div className="flex items-center gap-2">
              <span className="text-muted text-sm">Anteprima</span>
              <BadgeImage text={deployButtonText(lang)} />
            </div>
            <CopyField label="Markdown" value={markdown} wrap />
          </div>
        ) : (
          <FieldHint>
            Scrivi il repository come <Code>owner/nome</Code>
            {branch.trim() ? ", con un branch valido" : ""}.
          </FieldHint>
        )}

        <Hint tone="warn" title="Prima di pubblicarlo">
          <p>Chi apre il link deve avere un account su questo pannello. Il link non crea niente: apre il nuovo progetto da controllare.</p>
          <p className="mt-1">In un README pubblico rende noto l&apos;indirizzo del pannello.</p>
        </Hint>
      </div>
    </Advanced>
  );
}
