"use client";

import { useState } from "react";
import { Button } from "@heroui/react";
import { toast } from "@/lib/toast";
import { MSG } from "@/lib/copy";
import { CI_TIMEOUT_CHOICES, parseCiSettings, type CiSettings } from "@/lib/ci-gate";
import { parsePreviewSettings } from "@/lib/previews";
import { useNodeApi } from "@/lib/hooks/useNode";
import { Segmented } from "@/components/ui/Segmented";
import { SettingToggle } from "@/components/ui/SettingToggle";
import { CommandField } from "@/components/ui/CommandField";
import { FieldHint } from "@/components/ui/Hint";
import { Technical } from "@/components/ui/Technical";
import type { Project } from "../types";

/**
 * «Aspetta la CI»: an automatic deploy starts only when GitHub's checks on
 * the commit are green (lib/ci-gate.ts). Off by default; under «Come parte il
 * deploy» because it changes when a push becomes a deploy, whichever way the
 * push arrives.
 *
 * Saved as it is switched, like the rest of the section: every change talks
 * to GitHub (the hook's events, whether the token reads the CI). Whether the
 * token can read it is one of the section's checks, from the server.
 */
export function CiWaitPanel({
  project,
  onSaved,
}: {
  project: Project;
  /** The project as saved, for the page; then the section reads its checks again. */
  onSaved: (project: Project) => void;
}) {
  const api = useNodeApi();
  const settings = parseCiSettings(project.ci_settings ?? null);
  const previewsOn = !project.environment_of && parsePreviewSettings(project.preview_settings ?? null).enabled;
  const [checks, setChecks] = useState(settings.checks.join("\n"));
  const [savedChecks, setSavedChecks] = useState(settings.checks.join("\n"));
  const [busy, setBusy] = useState(false);

  // Follow a change made elsewhere (another tab, the API) to the stored list.
  const stored = settings.checks.join("\n");
  if (stored !== savedChecks) {
    setSavedChecks(stored);
    setChecks(stored);
  }

  async function save(patch: Partial<CiSettings>, done: string) {
    setBusy(true);
    try {
      const res = await fetch(api(`/api/projects/${project.id}`), {
        method: "PATCH",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ ciSettings: patch }),
      });
      const data = await res.json().catch(() => ({}));
      if (!res.ok) {
        toast.error(data.details?.[0]?.message ?? data.error ?? MSG.updateFailed);
        return;
      }
      toast.success(done);
      if (data.ciWarning) toast.warning(data.ciWarning);
      if (data.webhookWarning) toast.warning(data.webhookWarning);
      onSaved({ ...project, ci_settings: data.ci_settings ?? null });
    } catch {
      toast.error(MSG.updateFailed);
    } finally {
      setBusy(false);
    }
  }

  const timeouts: number[] = [...CI_TIMEOUT_CHOICES];
  if (!timeouts.includes(settings.timeoutMin)) timeouts.push(settings.timeoutMin);
  timeouts.sort((a, b) => a - b);

  return (
    <div className="space-y-3">
      <SettingToggle
        label="Aspetta la CI"
        description="Il deploy automatico parte solo quando i controlli di GitHub sul commit sono tutti verdi."
        isSelected={settings.enabled}
        isDisabled={busy}
        onChange={(enabled) => void save({ enabled }, enabled ? "Il deploy aspetterà la CI" : "Il deploy non aspetta più la CI")}
      />

      {settings.enabled && (
        <>
          <div>
            <span className="text-muted mb-2 block text-sm font-medium">Tempo massimo</span>
            <Segmented
              label="Tempo massimo di attesa della CI"
              value={String(settings.timeoutMin)}
              onChange={(value) => void save({ timeoutMin: Number(value) }, "Tempo massimo salvato")}
              options={timeouts.map((minutes) => ({ value: String(minutes), label: `${minutes} min` }))}
            />
            <FieldHint>
              Se la CI fallisce o non finisce in tempo, il push viene saltato e ti arriva una notifica. Se dopo 2 minuti non
              c&apos;è nessun controllo, il deploy parte. Il deploy a mano parte sempre subito.
            </FieldHint>
          </div>

          <Technical>
            <div className="space-y-3">
              <CommandField
                label="Solo questi controlli"
                rows={3}
                value={checks}
                placeholder={"test\nlint"}
                hint="Un nome per riga, come lo mostra GitHub. Vuoto: contano tutti i controlli. Gli stati scritti dal pannello (runpanel/…) non contano mai."
                onChange={setChecks}
              />
              {checks !== savedChecks && (
                <Button
                  size="sm"
                  variant="secondary"
                  isPending={busy}
                  onPress={() => void save({ checks: checks.split("\n") }, "Controlli salvati")}
                >
                  Salva i controlli
                </Button>
              )}
              {previewsOn && (
                <SettingToggle
                  label="Anche per le anteprime"
                  description="Il push su una pull request aspetta la sua CI prima di aggiornare l'anteprima."
                  isSelected={settings.previews}
                  isDisabled={busy}
                  onChange={(previews) => void save({ previews }, previews ? "Le anteprime aspetteranno la CI" : "Le anteprime non aspettano la CI")}
                />
              )}
            </div>
          </Technical>
        </>
      )}
    </div>
  );
}
