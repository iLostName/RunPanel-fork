"use client";

import { useState } from "react";
import { Button, Label, TextArea, TextField } from "@heroui/react";
import { Icon } from "@iconify/react";
import { BROWSER_KEYS, type BrowserKey, type DsnAddress, type ErrorSettings as Settings, type RetentionDays } from "@/lib/error-rules";
import type { ErrorsView } from "@/services/errors/view";
import { Panel, PanelHeader } from "@/components/ui/Panel";
import { SettingToggle } from "@/components/ui/SettingToggle";
import { SelectField } from "@/components/ui/SelectField";
import { Segmented } from "@/components/ui/Segmented";
import { CopyField } from "@/components/ui/CopyField";
import { KeyValue } from "@/components/ui/KeyValue";
import { Code } from "@/components/ui/Hint";
import { Advanced } from "@/components/ui/Technical";
import { ConfirmDialog } from "@/components/ui/ConfirmDialog";

/**
 * The settings of «Errori», for whoever manages the project: the collection,
 * what the app is handed, the notifications; and in «Avanzate» the DSN and
 * its key, the address the app uses, the origins a browser may send from,
 * how long errors are kept, «Nuova chiave» and «Svuota».
 */

const ADDRESS_OPTIONS: { value: DsnAddress; label: string }[] = [
  { value: "auto", label: "Automatico" },
  { value: "internal", label: "Interno" },
  { value: "public", label: "Pubblico" },
];

const RETENTION_OPTIONS: { value: `${RetentionDays}`; label: string }[] = [
  { value: "7", label: "7 giorni" },
  { value: "30", label: "30 giorni" },
  { value: "90", label: "90 giorni" },
];

export function ErrorSettings({
  view,
  onSave,
  onRotate,
  onClear,
}: {
  view: ErrorsView;
  onSave: (change: Partial<Settings>) => Promise<boolean>;
  onRotate: () => Promise<boolean>;
  onClear: () => Promise<boolean>;
}) {
  const { settings, dsn } = view;
  const [origins, setOrigins] = useState(settings.origins.join("\n"));
  const [savedOrigins, setSavedOrigins] = useState(settings.origins.join("\n"));
  // The list as saved elsewhere (the «Permetti» of a warning) replaces what is here, unless it was being edited.
  const current = settings.origins.join("\n");
  if (current !== savedOrigins) {
    if (origins === savedOrigins) setOrigins(current);
    setSavedOrigins(current);
  }
  const [rotating, setRotating] = useState(false);
  const [clearing, setClearing] = useState(false);

  const browserOptions = [
    { value: "none" as const, label: "Nessuna" },
    ...BROWSER_KEYS.map((key) => ({
      value: key,
      label: key,
      description: key === view.suggestedBrowserKey ? "Quella del framework di questo progetto" : undefined,
    })),
  ];

  return (
    <Panel className="space-y-4">
      <PanelHeader
        title="Impostazioni"
        description={view.environment ? "Valgono per la produzione e per tutti i suoi ambienti." : "Valgono anche per lo staging e le anteprime del progetto."}
      />
      <SettingToggle
        label="Raccogli gli errori dell'app"
        description="Spenta, gli SDK ricevono un rifiuto e smettono di mandare per un'ora."
        isSelected={settings.enabled}
        onChange={(enabled) => void onSave({ enabled })}
      />
      <SettingToggle
        label="Passa SENTRY_DSN all'app"
        description="Dal prossimo deploy o riavvio l'app riceve SENTRY_DSN, SENTRY_RELEASE e SENTRY_ENVIRONMENT. Con l'SDK di Node o di Python basta Sentry.init()."
        isSelected={settings.injectEnv}
        onChange={(injectEnv) => void onSave({ injectEnv })}
      />
      {settings.injectEnv && (
        <SelectField
          label="Variabile per il browser"
          value={settings.browserKey ?? "none"}
          onChange={(next) => void onSave({ browserKey: next === "none" ? null : (next as BrowserKey) })}
          options={browserOptions}
        />
      )}
      <SettingToggle
        label="Avvisami anche per staging e anteprime"
        description="Di serie arrivano solo gli errori nuovi e quelli tornati della produzione, e solo se sono errori veri: gli avvisi no."
        isSelected={settings.notifyAllEnvs}
        onChange={(notifyAllEnvs) => void onSave({ notifyAllEnvs })}
      />

      <Advanced summary="DSN, chiave, indirizzo, origini, conservazione">
        {dsn && (
          <div className="space-y-3">
            {dsn.app ? (
              <CopyField label="DSN dell'app" value={dsn.app} wrap />
            ) : (
              <p className="text-muted text-meta">L&apos;indirizzo pubblico non è impostato: l&apos;app non riceve un DSN finché non scegli un altro indirizzo.</p>
            )}
            {dsn.browser && <CopyField label="DSN per il browser" value={dsn.browser} wrap />}
            <KeyValue
              items={[
                { label: "Numero del DSN", value: <Code>{String(dsn.id)}</Code> },
                { label: "Chiave", value: <Code>{dsn.key}</Code> },
                { label: "Indirizzo interno", value: <Code>{dsn.internal.replace(/\/\/[^@]+@/, "//")}</Code> },
                ...(dsn.public ? [{ label: "Indirizzo pubblico", value: <Code>{dsn.public.replace(/\/\/[^@]+@/, "//")}</Code> }] : []),
              ]}
            />
          </div>
        )}
        <SettingToggle
          label="Tunnel sul nome dell'app"
          description="Il browser manda gli errori a /_runpanel/errors sul nome del progetto e nginx li passa al pannello: niente CORS, meno blocchi degli ad-blocker, e il pannello può restare privato. Nell'app serve tunnel: «/_runpanel/errors» in Sentry.init."
          isSelected={settings.tunnel}
          onChange={(tunnel) => void onSave({ tunnel })}
        />
        <div className="space-y-1.5">
          <p className="text-foreground text-sm">Indirizzo usato dall&apos;app</p>
          <Segmented label="Indirizzo usato dall'app" value={settings.dsnAddress} onChange={(dsnAddress) => void onSave({ dsnAddress })} options={ADDRESS_OPTIONS} />
          <p className="text-muted text-meta">
            Automatico usa l&apos;indirizzo pubblico se è in HTTPS, sennò la porta del pannello su questa macchina. Se l&apos;app non riesce a mandare, prova
            l&apos;altro.
          </p>
        </div>
        <TextField value={origins} onChange={setOrigins} aria-label="Origini permesse">
          <Label className="text-foreground text-sm">Origini permesse per il browser</Label>
          <TextArea rows={3} placeholder={"https://www.esempio.it\nhttp://localhost:5173"} />
        </TextField>
        <div className="flex flex-wrap items-center justify-between gap-2">
          <p className="text-muted text-meta">Gli indirizzi del progetto sono già permessi. Una per riga, senza percorso.</p>
          <Button
            size="sm"
            variant="secondary"
            isDisabled={origins === savedOrigins}
            onPress={() =>
              void onSave({
                origins: origins
                  .split(/\s+/)
                  .map((o) => o.trim())
                  .filter(Boolean),
              })
            }
          >
            Salva le origini
          </Button>
        </div>
        <div className="space-y-1.5">
          <p className="text-foreground text-sm">Conservazione</p>
          <Segmented
            label="Conservazione degli errori"
            value={`${settings.retentionDays}` as `${RetentionDays}`}
            onChange={(next) => void onSave({ retentionDays: Number(next) as RetentionDays })}
            options={RETENTION_OPTIONS}
          />
        </div>
        <div className="flex flex-wrap gap-2">
          <Button size="sm" variant="secondary" onPress={() => setRotating(true)}>
            <Icon icon="solar:key-linear" width={16} aria-hidden />
            Nuova chiave
          </Button>
          <Button size="sm" variant="danger-soft" onPress={() => setClearing(true)}>
            <Icon icon="solar:trash-bin-trash-linear" width={16} aria-hidden />
            Svuota
          </Button>
        </div>
      </Advanced>

      <ConfirmDialog
        isOpen={rotating}
        onOpenChange={setRotating}
        title="Fare una chiave nuova?"
        description="La chiave di adesso smette subito: un'app o una pagina che la usa ancora non manda più errori. Se il pannello passa SENTRY_DSN all'app, quella nuova arriva al prossimo deploy o riavvio."
        confirmLabel="Nuova chiave"
        onConfirm={async () => {
          const ok = await onRotate();
          if (!ok) return false;
          setRotating(false);
        }}
      />
      <ConfirmDialog
        isOpen={clearing}
        onOpenChange={setClearing}
        title={view.environment ? `Eliminare gli errori di ${view.environment}?` : "Eliminare tutti gli errori?"}
        description="Gli errori raccolti spariscono con i loro eventi. Le impostazioni e la chiave restano."
        confirmLabel="Svuota"
        destructive
        onConfirm={async () => {
          const ok = await onClear();
          if (!ok) return false;
          setClearing(false);
        }}
      />
    </Panel>
  );
}
