"use client";

import { Button, Input, TextArea, TextField } from "@heroui/react";
import { Icon } from "@iconify/react";
import { CommandField } from "@/components/ui/CommandField";
import { Field } from "@/components/ui/Field";
import { FieldHint, Hint } from "@/components/ui/Hint";
import { Panel, PanelHeader } from "@/components/ui/Panel";
import { Segmented } from "@/components/ui/Segmented";
import { SettingToggle } from "@/components/ui/SettingToggle";
import { Advanced } from "@/components/ui/Technical";
import { cn } from "@/lib/utils";
import {
  BACKGROUNDS,
  FONTS,
  FOOTER_MAX,
  ICONS,
  LINKS_MAX,
  LINK_LABEL_MAX,
  MESSAGE_MAX,
  PRESETS,
  RETRY_CHOICES,
  STRINGS,
  TITLE_MAX,
  iconSvg,
  linkFromInput,
  mixColors,
  paletteProblems,
  renderMaintenancePage,
  safeLinkUrl,
  staticLanguage,
  type MaintenanceBackground,
  type MaintenanceDesign,
  type MaintenanceFont,
  type MaintenanceIcon,
  type MaintenanceLanguage,
  type MaintenanceLink,
  type MaintenancePalette,
} from "@/lib/maintenance-page";
import { ColorField, LogoField } from "./fields";

/** A dark version made from a light palette, for a preset or colours that came without one. */
function derivedDark(palette: MaintenancePalette): MaintenancePalette {
  return { background: "#0e0f14", text: "#eceef3", accent: mixColors(palette.accent, "#ffffff", 0.22) };
}

function linkProblem(link: MaintenanceLink): string | null {
  if (!link.url.trim()) return link.label.trim() ? "Manca il link" : null;
  return safeLinkUrl(link.url) || linkFromInput(link.url) ? null : "Usa un indirizzo web, un'email o un numero di telefono";
}

/**
 * The look and the words of the page. Every change shows up in the preview
 * above as it is made, and is saved with the tab's save bar.
 */
export function DesignEditor({
  design,
  onChange,
  statusPageUrl,
  onError,
}: {
  design: MaintenanceDesign;
  onChange: (next: MaintenanceDesign) => void;
  statusPageUrl: string | null;
  onError: (message: string) => void;
}) {
  const set = <K extends keyof MaintenanceDesign>(key: K, value: MaintenanceDesign[K]) => onChange({ ...design, [key]: value });
  const words = STRINGS[staticLanguage(design.language)];
  const custom = design.mode === "html";
  const problems = [
    ...paletteProblems(design.palette),
    ...(design.darkPalette ? paletteProblems(design.darkPalette).map((problem) => `Versione scura: ${problem.charAt(0).toLowerCase()}${problem.slice(1)}`) : []),
  ];

  function setPalette(patch: Partial<MaintenancePalette>) {
    onChange({ ...design, preset: "custom", palette: { ...design.palette, ...patch } });
  }
  function setDarkPalette(patch: Partial<MaintenancePalette>) {
    if (!design.darkPalette) return;
    onChange({ ...design, preset: "custom", darkPalette: { ...design.darkPalette, ...patch } });
  }
  function setLink(index: number, link: MaintenanceLink) {
    onChange({ ...design, links: design.links.map((current, i) => (i === index ? link : current)) });
  }

  const statusLinked = statusPageUrl !== null && design.links.some((link) => link.url === statusPageUrl);
  const retryChoices = RETRY_CHOICES.includes(design.retrySeconds as (typeof RETRY_CHOICES)[number])
    ? [...RETRY_CHOICES]
    : [...RETRY_CHOICES, design.retrySeconds].sort((a, b) => a - b);

  return (
    <>
      {custom && (
        <Hint icon="solar:code-square-linear" title="Stai usando una pagina HTML tua">
          Aspetto e testi qui sotto non contano finché è attiva: la trovi in fondo, in Per esperti.
        </Hint>
      )}

      <Panel className={cn("space-y-5", custom && "opacity-60")}>
        <PanelHeader title="Aspetto" description="Colori, sfondo, carattere e illustrazione. Nessun file esterno: la pagina funziona anche con il server in difficoltà." />

        <div className="space-y-2">
          <span className="text-muted block text-sm font-medium">Tema</span>
          <div role="radiogroup" aria-label="Tema della pagina" className="grid grid-cols-2 gap-2 sm:grid-cols-4">
            {PRESETS.map((preset) => {
              const selected = design.preset === preset.id;
              return (
                <button
                  key={preset.id}
                  type="button"
                  role="radio"
                  aria-checked={selected}
                  onClick={() =>
                    onChange({ ...design, preset: preset.id, palette: { ...preset.palette }, darkPalette: preset.dark ? { ...preset.dark } : null })
                  }
                  className={cn(
                    "flex min-w-0 flex-col gap-2 rounded-[var(--radius)] border p-2 text-left transition-colors",
                    selected ? "selected border-transparent" : "border-border hover:bg-surface-hover"
                  )}
                >
                  <span
                    aria-hidden
                    className="flex h-12 items-end gap-1.5 overflow-hidden rounded-[calc(var(--radius)-2px)] p-2"
                    style={{ background: preset.palette.background, boxShadow: `inset 0 0 0 1px ${mixColors(preset.palette.background, preset.palette.text, 0.12)}` }}
                  >
                    <span className="h-1.5 w-7 rounded-full" style={{ background: preset.palette.text }} />
                    <span className="size-4 rounded-full" style={{ background: preset.palette.accent }} />
                    {preset.dark && (
                      <span
                        className="ml-auto size-5 rounded-full"
                        style={{ background: preset.dark.background, boxShadow: `inset 0 0 0 2px ${preset.dark.accent}` }}
                        title="Ha anche la versione scura"
                      />
                    )}
                  </span>
                  <span className="text-foreground truncate text-sm">{preset.label}</span>
                </button>
              );
            })}
          </div>
        </div>

        <div className="space-y-3">
          <div className="grid gap-3 sm:grid-cols-3">
            <ColorField label="Sfondo" value={design.palette.background} onChange={(background) => setPalette({ background })} />
            <ColorField label="Testo" value={design.palette.text} onChange={(text) => setPalette({ text })} />
            <ColorField label="Colore principale" value={design.palette.accent} onChange={(accent) => setPalette({ accent })} />
          </div>
          <SettingToggle
            label="Versione scura"
            description="Per chi ha il telefono o il computer impostato sul tema scuro."
            isSelected={design.darkPalette !== null}
            onChange={(on) =>
              onChange({
                ...design,
                darkPalette: on ? { ...(PRESETS.find((preset) => preset.id === design.preset)?.dark ?? derivedDark(design.palette)) } : null,
              })
            }
          />
          {design.darkPalette && (
            <div className="grid gap-3 sm:grid-cols-3">
              <ColorField label="Sfondo scuro" value={design.darkPalette.background} onChange={(background) => setDarkPalette({ background })} />
              <ColorField label="Testo chiaro" value={design.darkPalette.text} onChange={(text) => setDarkPalette({ text })} />
              <ColorField label="Principale, al buio" value={design.darkPalette.accent} onChange={(accent) => setDarkPalette({ accent })} />
            </div>
          )}
          {problems.length > 0 && (
            <Hint tone="warn" title="Si legge male">
              <ul className="list-disc space-y-0.5 pl-4">
                {problems.map((problem) => (
                  <li key={problem}>{problem}</li>
                ))}
              </ul>
            </Hint>
          )}
        </div>

        <div className="space-y-2">
          <span className="text-muted block text-sm font-medium">Sfondo</span>
          <Segmented<MaintenanceBackground>
            label="Sfondo"
            value={design.background}
            onChange={(background) => set("background", background)}
            options={BACKGROUNDS.map((background) => ({ value: background.id, label: background.label }))}
          />
        </div>

        <div className="space-y-2">
          <span className="text-muted block text-sm font-medium">Carattere</span>
          <Segmented<MaintenanceFont>
            label="Carattere"
            value={design.font}
            onChange={(font) => set("font", font)}
            options={FONTS.map((font) => ({ value: font.id, label: <span style={{ fontFamily: font.stack }}>{font.label}</span> }))}
          />
        </div>

        <div className="space-y-2">
          <span className="text-muted block text-sm font-medium">Illustrazione</span>
          <div role="radiogroup" aria-label="Illustrazione" className="flex flex-wrap gap-2">
            {[...ICONS.map((icon) => ({ id: icon.id as MaintenanceIcon, label: icon.label })), { id: "none" as MaintenanceIcon, label: "Nessuna" }].map(
              (icon) => {
                const selected = design.icon === icon.id;
                return (
                  <button
                    key={icon.id}
                    type="button"
                    role="radio"
                    aria-checked={selected}
                    aria-label={icon.label}
                    title={icon.label}
                    onClick={() => set("icon", icon.id)}
                    className={cn(
                      "flex size-12 items-center justify-center rounded-[var(--radius)] border transition-colors [&_svg]:size-6",
                      selected ? "selected border-transparent" : "border-border text-muted hover:bg-surface-hover hover:text-foreground"
                    )}
                  >
                    {icon.id === "none" ? (
                      <Icon icon="solar:forbidden-circle-linear" width={22} aria-hidden />
                    ) : (
                      // Our own constants, never anything typed: lib/maintenance-page.ts.
                      <span aria-hidden className="contents" dangerouslySetInnerHTML={{ __html: iconSvg(icon.id) }} />
                    )}
                  </button>
                );
              }
            )}
          </div>
        </div>

        <div className="space-y-2">
          <span className="text-muted block text-sm font-medium">Logo</span>
          <LogoField value={design.logo} onChange={(logo) => set("logo", logo)} onError={onError} />
          <FieldHint>In cima alla pagina, sopra l&apos;illustrazione. Viene ridotto e salvato dentro la pagina stessa.</FieldHint>
        </div>

        <SettingToggle
          label="Contenuto in un riquadro"
          description="Testi e pulsanti su una scheda in rilievo, invece che direttamente sullo sfondo."
          isSelected={design.card}
          onChange={(card) => set("card", card)}
        />
      </Panel>

      <Panel className={cn("space-y-5", custom && "opacity-60")}>
        <PanelHeader title="Testi e pulsanti" description="Lasciali vuoti per usare quelli già pronti, nella lingua della pagina." />

        <div className="space-y-2">
          <span className="text-muted block text-sm font-medium">Lingua</span>
          <Segmented<MaintenanceLanguage>
            label="Lingua della pagina"
            value={design.language}
            onChange={(language) => set("language", language)}
            options={[
              { value: "auto", label: "Automatica" },
              { value: "it", label: "Italiano" },
              { value: "en", label: "English" },
            ]}
          />
          <FieldHint>
            {design.language === "auto"
              ? "Italiano per chi ha il browser in italiano, inglese per tutti gli altri. I testi che scrivi tu restano come li scrivi."
              : "I testi già pronti, i pulsanti e il conto alla rovescia sono in questa lingua."}
          </FieldHint>
        </div>

        <Field label="Titolo">
          <TextField value={design.title} onChange={(title) => set("title", title)} aria-label="Titolo della pagina">
            <Input maxLength={TITLE_MAX} placeholder={words.title} />
          </TextField>
        </Field>

        <Field label="Messaggio" hint="Una riga vuota separa i paragrafi. In modalità manutenzione il testo pronto cambia da solo.">
          <TextField value={design.message} onChange={(message) => set("message", message)} aria-label="Messaggio della pagina">
            <TextArea rows={3} maxLength={MESSAGE_MAX} placeholder={words.downMessage} />
          </TextField>
        </Field>

        <div className="space-y-2">
          <div className="flex items-baseline justify-between gap-2">
            <span className="text-muted text-sm font-medium">Pulsanti</span>
            <span className="text-muted text-meta">
              {design.links.length} di {LINKS_MAX}
            </span>
          </div>
          {design.links.map((link, index) => {
            const problem = linkProblem(link);
            return (
              <div key={index} className="grid items-start gap-2 sm:grid-cols-[minmax(0,11rem)_minmax(0,1fr)_auto]">
                <TextField value={link.label} onChange={(label) => setLink(index, { ...link, label })} aria-label={`Testo del pulsante ${index + 1}`}>
                  <Input maxLength={LINK_LABEL_MAX} placeholder={index === 0 ? "Scrivici" : "Instagram"} />
                </TextField>
                <div className="min-w-0">
                  <TextField
                    value={link.url}
                    onChange={(url) => setLink(index, { ...link, url })}
                    onBlur={() => {
                      const fixed = linkFromInput(link.url);
                      if (fixed && fixed !== link.url) setLink(index, { ...link, url: fixed });
                    }}
                    isInvalid={problem !== null}
                    aria-label={`Link del pulsante ${index + 1}`}
                  >
                    <Input placeholder="ciao@esempio.it, +39 333 1234567 o instagram.com/…" autoComplete="off" spellCheck={false} />
                  </TextField>
                  {problem && <p className="text-danger text-meta mt-1">{problem}</p>}
                </div>
                <Button
                  variant="ghost"
                  isIconOnly
                  aria-label={`Rimuovi il pulsante ${index + 1}`}
                  onPress={() => set("links", design.links.filter((_, i) => i !== index))}
                >
                  <Icon icon="solar:trash-bin-minimalistic-linear" width={16} aria-hidden />
                </Button>
              </div>
            );
          })}
          <div className="flex flex-wrap gap-2">
            <Button
              variant="secondary"
              size="sm"
              isDisabled={design.links.length >= LINKS_MAX}
              onPress={() => set("links", [...design.links, { label: "", url: "" }])}
            >
              <Icon icon="solar:add-circle-linear" width={15} aria-hidden />
              Aggiungi un pulsante
            </Button>
            {statusPageUrl && !statusLinked && (
              <Button
                variant="ghost"
                size="sm"
                isDisabled={design.links.length >= LINKS_MAX}
                onPress={() =>
                  set("links", [...design.links, { label: design.language === "en" ? "Service status" : "Stato dei servizi", url: statusPageUrl }])
                }
              >
                <Icon icon="solar:pulse-2-linear" width={15} aria-hidden />
                Aggiungi la pagina di stato
              </Button>
            )}
          </div>
          <FieldHint>Un indirizzo web, un&apos;email o un numero di telefono: il link giusto lo compone il pannello. Il primo pulsante è quello in evidenza.</FieldHint>
        </div>

        <Field label="Piè di pagina" hint="Una riga in fondo, per esempio il nome dell'attività.">
          <TextField value={design.footer} onChange={(footer) => set("footer", footer)} aria-label="Piè di pagina">
            <Input maxLength={FOOTER_MAX} placeholder="© 2026 La mia attività" />
          </TextField>
        </Field>
      </Panel>

      <Panel className="space-y-4">
        <PanelHeader title="Quando il sito torna" />
        <SettingToggle
          label="Ricarica da sola"
          description="La pagina controlla ogni tanto se il sito risponde di nuovo e, appena succede, si ricarica: chi aspetta non deve fare niente."
          isSelected={design.autoRetry}
          onChange={(autoRetry) => set("autoRetry", autoRetry)}
        />
        {design.autoRetry && (
          <div className="space-y-2">
            <span className="text-muted block text-sm font-medium">Ogni quanto controlla</span>
            <Segmented<string>
              label="Ogni quanto controlla"
              value={String(design.retrySeconds)}
              onChange={(value) => set("retrySeconds", Number(value))}
              options={retryChoices.map((seconds) => ({ value: String(seconds), label: seconds < 60 ? `${seconds} s` : `${seconds / 60} min` }))}
            />
            <FieldHint>Con un po&apos; di scarto casuale, così tanti visitatori in attesa non bussano tutti nello stesso istante.</FieldHint>
          </div>
        )}
      </Panel>

      <Advanced title="Per esperti" summary="CSS aggiuntivo, pagina HTML tutta tua">
        <CommandField
          label="CSS aggiuntivo"
          value={design.customCss}
          onChange={(customCss) => set("customCss", customCss)}
          rows={5}
          placeholder={"h1 { letter-spacing: 0; }\n.btn.primary { border-radius: 999px; }"}
          hint={
            <>
              Aggiunto dopo lo stile del modello. Classi utili: <code className="font-mono">.box</code>, <code className="font-mono">h1</code>,{" "}
              <code className="font-mono">.msg</code>, <code className="font-mono">.note</code>, <code className="font-mono">.btn</code>,{" "}
              <code className="font-mono">.art</code>, <code className="font-mono">footer</code>; i colori sono variabili come{" "}
              <code className="font-mono">--accent</code>.
            </>
          }
        />

        <div className="space-y-3">
          <SettingToggle
            label="Usa una pagina HTML tutta tua"
            description="Servita esattamente come la scrivi, al posto del modello. Nota e rientro previsto non vengono aggiunti."
            isSelected={custom}
            onChange={(on) =>
              onChange({
                ...design,
                mode: on ? "html" : "template",
                // A starting point instead of an empty box: the page as it looks now.
                customHtml: on && !design.customHtml.trim() ? renderMaintenancePage({ ...design, mode: "template" }, { planned: null }) : design.customHtml,
              })
            }
          />
          {custom && (
            <>
              <CommandField label="HTML della pagina" value={design.customHtml} onChange={(customHtml) => set("customHtml", customHtml)} rows={14} />
              <div className="flex flex-wrap gap-2">
                <Button
                  variant="secondary"
                  size="sm"
                  onPress={() => set("customHtml", renderMaintenancePage({ ...design, mode: "template" }, { planned: null }))}
                >
                  <Icon icon="solar:restart-linear" width={15} aria-hidden />
                  Riparti dal modello
                </Button>
              </div>
              <FieldHint>
                Un unico file: stili, immagini e script dentro la pagina, perché quando il sito è giù non c&apos;è nessuno a servire il
                resto. nginx la manda con il codice 503, così i motori di ricerca capiscono che è temporanea.
              </FieldHint>
            </>
          )}
        </div>
      </Advanced>
    </>
  );
}
