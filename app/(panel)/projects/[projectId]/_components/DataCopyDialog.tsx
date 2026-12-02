"use client";

import { useMemo, useState } from "react";
import { Button, Input, Label, TextField } from "@heroui/react";
import { Icon } from "@iconify/react";
import { toast } from "@/lib/toast";
import { MSG } from "@/lib/copy";
import { useResource } from "@/lib/hooks/useResource";
import { useNodeApi, useServerHref } from "@/lib/hooks/useNode";
import { useExpertMode } from "@/components/Providers";
import { FormDialog } from "@/components/ui/FormDialog";
import { Code, Hint } from "@/components/ui/Hint";
import { LoadError } from "@/components/ui/LoadError";
import { SkeletonText } from "@/components/ui/Skeletons";
import { SelectField } from "@/components/ui/SelectField";
import { CheckboxField } from "@/components/ui/CheckboxField";
import { LinkButton } from "@/components/ui/LinkButton";
import { Advanced, Technical } from "@/components/ui/Technical";
import { formatBytes, formatCount } from "@/lib/format";
import { enginePairProblem } from "@/lib/data-copy/guards";
import { DEFAULT_MAX_GB, MAX_GB_CHOICES, MAX_GB_SETTING, environmentNoun } from "@/lib/data-copy/text";
import {
  ACTION_HINT,
  ACTION_LABEL,
  COPY_ACTIONS,
  ruleLabel,
  rulesHash,
  tableLabel,
  type CopyAction,
  type CopyRule,
} from "@/lib/data-copy/rules";
import type { DataCopyOverview, DataCopyPreview, DataCopyDatabase } from "./types";

type Step = "route" | "rules" | "preview" | "confirm";

/** Said on `window` when a copy starts, for the overview's panel to follow it, wherever the dialog was opened. */
export const DATA_COPY_STARTED = "runpanel:data-copy-started";

/** What a dump of each family is made with, for expert mode. */
const DUMP_FLAGS: Record<string, string> = {
  postgresql: "pg_dump --format=plain --no-owner --no-privileges --load-via-partition-root → psql --single-transaction -v ON_ERROR_STOP=1",
  mysql: "mysqldump --single-transaction --quick --routines --triggers --events --hex-blob --complete-insert (--set-gtid-purged=OFF su MySQL) → mysql",
  mongodb: "mongodump --archive --gzip --db → mongorestore --drop --nsFrom/--nsTo",
  redis: "redis-cli --rdb - (o valkey-cli) → dump.rdb sostituito a server fermo",
};

function databaseLabel(db: DataCopyDatabase): string {
  return `${db.name} · ${db.engine} ${db.version}`;
}

/**
 * «Copia i dati da produzione», in four steps: from where to where, the
 * rules, a preview that writes nothing, and the environment's name typed to
 * confirm. The copy itself runs on the server; the overview's panel follows it.
 *
 * The rules are production's and apply to every copy into the staging and the
 * previews: saved on the way from the second step to the third.
 */
export function DataCopyDialog({
  projectId,
  isOpen,
  onOpenChange,
  onStarted,
}: {
  projectId: string;
  isOpen: boolean;
  onOpenChange: (open: boolean) => void;
  onStarted?: (copyId: string) => void;
}) {
  const api = useNodeApi();
  const href = useServerHref();
  const { expert } = useExpertMode();
  const { data, error, refresh } = useResource<DataCopyOverview>(isOpen ? api(`/api/projects/${projectId}/data-copy`) : null);

  const [step, setStep] = useState<Step>("route");
  const [sourceId, setSourceId] = useState<string | null>(null);
  const [targetId, setTargetId] = useState<string | null>(null);
  /** A database inside each, chosen in «Avanzate»: kept with the service it was chosen for. */
  const [sourceDb, setSourceDb] = useState<{ id: string; name: string } | null>(null);
  const [targetDb, setTargetDb] = useState<{ id: string; name: string } | null>(null);
  /** The set being edited, with the source it belongs to; the saved one until something changes. */
  const [draft, setDraft] = useState<{ key: string; rules: CopyRule[] } | null>(null);
  const [preview, setPreview] = useState<DataCopyPreview | null>(null);
  const [previewError, setPreviewError] = useState<string | null>(null);
  const [loadingPreview, setLoadingPreview] = useState(false);
  const [plainOk, setPlainOk] = useState(false);
  const [rawOk, setRawOk] = useState(false);
  const [confirm, setConfirm] = useState("");

  const sources = useMemo(() => data?.sources ?? [], [data]);
  const targets = useMemo(() => data?.targets ?? [], [data]);
  // The first source unless one was chosen, and the first destination that can take it.
  const source = sources.find((s) => s.id === sourceId) ?? sources[0] ?? null;
  const chosenTarget = targets.find((t) => t.id === targetId) ?? null;
  const target =
    source && chosenTarget && !enginePairProblem(source, chosenTarget)
      ? chosenTarget
      : (source ? targets.find((t) => !enginePairProblem(source, t)) : null) ?? chosenTarget;
  const sourceDatabase = source ? (sourceDb?.id === source.id ? sourceDb.name : source.database) : null;
  const targetDatabase = target ? (targetDb?.id === target.id ? targetDb.name : target.database) : null;
  const noun = environmentNoun(data?.environment.kind ?? "staging");

  const setKey = source ? JSON.stringify([source.id, sourceDatabase ?? ""]) : "";
  const saved = data?.ruleSets.find((set) => source && set.serviceId === source.id && set.database === (sourceDatabase ?? "")) ?? null;
  const rules = draft?.key === setKey ? draft.rules : (saved?.rules ?? []);
  const savedHash = rulesHash(saved?.rules ?? []);
  const setRules = (next: CopyRule[]) => setDraft({ key: setKey, rules: next });

  const pairProblem = source && target ? enginePairProblem(source, target) : null;
  const readsSource = (data?.readsProduction ?? []).filter((ref) => !source || ref.service === source.serviceName);

  async function loadPreview(withRules: CopyRule[] | null, samples: boolean): Promise<DataCopyPreview | null> {
    if (!source || !target) return null;
    setLoadingPreview(true);
    setPreviewError(null);
    try {
      const res = await fetch(api(`/api/projects/${projectId}/data-copy/preview`), {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          sourceId: source.id,
          targetId: target.id,
          sourceDatabase,
          targetDatabase,
          ...(withRules ? { rules: withRules } : {}),
          samples,
        }),
      });
      const body = await res.json().catch(() => ({}));
      if (!res.ok) {
        setPreviewError(body.error ?? MSG.loadFailed);
        return null;
      }
      setPreview(body as DataCopyPreview);
      return body as DataCopyPreview;
    } catch {
      setPreviewError(MSG.unreachable);
      return null;
    } finally {
      setLoadingPreview(false);
    }
  }

  async function saveRules(): Promise<boolean> {
    if (!source) return false;
    if (rulesHash(rules) === savedHash) return true;
    const res = await fetch(api(`/api/projects/${projectId}/data-copy/rules`), {
      method: "PUT",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ serviceId: source.id, database: sourceDatabase, rules }),
    });
    const body = await res.json().catch(() => ({}));
    if (!res.ok) {
      toast.error(body.error ?? MSG.saveFailed);
      return false;
    }
    // What the server kept, as the new saved set: the draft goes once the overview has it.
    setDraft({ key: setKey, rules: body.rules as CopyRule[] });
    await refresh();
    return true;
  }

  async function submit(): Promise<boolean | void> {
    if (step === "route") {
      if (!source || !target || pairProblem) return false;
      if (source.rulesApply) {
        setStep("rules");
        void loadPreview(null, false);
      } else {
        setStep("preview");
        void loadPreview(null, false);
      }
      return false;
    }
    if (step === "rules") {
      if (!(await saveRules())) return false;
      setPlainOk(false);
      setStep("preview");
      void loadPreview(null, expert);
      return false;
    }
    if (step === "preview") {
      setStep("confirm");
      return false;
    }
    // Confirm: the copy starts on the server.
    if (!source || !target || !preview) return false;
    const res = await fetch(api(`/api/projects/${projectId}/data-copy`), {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        sourceId: source.id,
        targetId: target.id,
        sourceDatabase,
        targetDatabase,
        confirm,
        rulesHash: preview.rulesHash,
        acceptedPlain: plainOk ? preview.plain.map((column) => column.key) : [],
        plain: !source.rulesApply && rawOk,
      }),
    });
    const body = await res.json().catch(() => ({}));
    if (!res.ok) {
      toast.error(body.error ?? MSG.createFailed);
      if (body.code === "rules_changed") {
        setStep("preview");
        void loadPreview(null, expert);
      }
      return false;
    }
    toast.success("Copia avviata: la segui dalla Panoramica.");
    window.dispatchEvent(new CustomEvent(DATA_COPY_STARTED, { detail: body.copyId as string }));
    onStarted?.(body.copyId as string);
  }

  const busyElsewhere = Boolean(data?.busy && !data.busy.mine);
  const running = data?.copies.some((copy) => copy.status === "running") ?? false;
  const previewReady = Boolean(preview) && !loadingPreview;
  const needsPlainOk = (preview?.plain.length ?? 0) > 0;
  const canContinue =
    step === "route"
      ? Boolean(source && target && !pairProblem && !data?.blocker && !running && !busyElsewhere)
      : step === "rules"
        ? !loadingPreview && !previewError
        : step === "preview"
          ? previewReady && Boolean(preview?.canStart) && (!needsPlainOk || plainOk) && (source?.rulesApply || rawOk)
          : confirm.trim() === (data?.environment.name ?? "\u0000");

  const titles: Record<Step, string> = {
    route: "Da dove a dove",
    rules: "Regole di anonimizzazione",
    preview: "Anteprima",
    confirm: "Conferma",
  };
  const order: Step[] = source?.rulesApply === false ? ["route", "preview", "confirm"] : ["route", "rules", "preview", "confirm"];
  const back = order[order.indexOf(step) - 1];

  return (
    <FormDialog
      isOpen={isOpen}
      onOpenChange={onOpenChange}
      title={`Copia i dati da produzione · ${titles[step]}`}
      submitLabel={step === "confirm" ? "Copia i dati" : "Avanti"}
      destructive={step === "confirm"}
      isSubmitDisabled={!canContinue}
      wide
      onSubmit={submit}
    >
      {error && !data && <LoadError what="la copia dei dati" error={error} onRetry={() => void refresh()} />}
      {!data && !error && <SkeletonText className="w-full" />}

      {data && back && (
        <Button variant="ghost" size="sm" onPress={() => setStep(back)} className="-mt-2">
          <Icon icon="solar:arrow-left-linear" width={16} aria-hidden />
          Indietro
        </Button>
      )}

      {data?.blocker && <Hint tone="warn">{data.blocker}</Hint>}
      {data && !data.blocker && running && <Hint tone="info">C&apos;è già una copia in corso per questo ambiente: la segui dalla Panoramica.</Hint>}
      {data && !data.blocker && busyElsewhere && (
        <Hint tone="warn">C&apos;è una copia dei dati in corso per un altro ambiente di questo server: si fa una copia alla volta.</Hint>
      )}

      {data && !data.blocker && step === "route" && (
        <div className="space-y-4">
          {sources.length === 0 ? (
            <Hint tone="info">La produzione non ha database da copiare.</Hint>
          ) : (
            <SelectField
              label="Database della produzione"
              value={source?.id ?? null}
              onChange={(id) => {
                setSourceId(id);
                setPreview(null);
              }}
              options={sources.map((s) => ({ value: s.id, label: databaseLabel(s) }))}
            />
          )}

          {source && targets.length > 0 && (
            <SelectField
              label={`Database ${noun.the === "l'anteprima" ? "dell'anteprima" : "dello staging"}`}
              value={target?.id ?? null}
              onChange={(id) => {
                setTargetId(id);
                setPreview(null);
              }}
              options={targets.map((t) => {
                const problem = enginePairProblem(source, t);
                return { value: t.id, label: databaseLabel(t), isDisabled: Boolean(problem), description: problem ?? undefined };
              })}
            />
          )}

          {source && !targets.some((t) => !enginePairProblem(source, t)) && (
            <Hint tone="tip" title={`${noun.The} non ha un database suo`}>
              <p>Serve un database {source.engine} dell&apos;ambiente, alla stessa versione della produzione o più nuovo.</p>
              <LinkButton
                href={href(`/services/new?projectId=${projectId}&type=${encodeURIComponent(source.type)}&version=${encodeURIComponent(source.version)}`)}
                variant="secondary"
                className="mt-3"
              >
                Crea {source.engine} {source.version} per {noun.the}
              </LinkButton>
            </Hint>
          )}

          {source && target && pairProblem && <Hint tone="warn">{pairProblem}</Hint>}

          {source && target && !pairProblem && (
            <Hint tone="warn">
              I dati di «{target.name}» vengono cancellati e sostituiti da quelli della produzione
              {source.rulesApply ? ", anonimizzati con le regole." : ", così come sono."}
            </Hint>
          )}

          {readsSource.length > 0 && (
            <Hint tone="warn" title={`L'app ${noun.the === "l'anteprima" ? "dell'anteprima" : "dello staging"} usa il database della produzione`}>
              La copia non cambierebbe niente: togli il riferimento da {readsSource.map((ref) => ref.key).join(", ")} in Variabili.
            </Hint>
          )}

          {source && target && !pairProblem && (source.databases.length > 1 || target.databases.length > 1) && (
            <Advanced title="Database interni" summary={`${sourceDatabase ?? "—"} → ${targetDatabase ?? "—"}`}>
              <SelectField
                label="Da"
                value={sourceDatabase}
                onChange={(name) => setSourceDb({ id: source.id, name })}
                options={source.databases.map((name) => ({ value: name, label: name }))}
              />
              <SelectField
                label="A"
                value={targetDatabase}
                onChange={(name) => setTargetDb({ id: target.id, name })}
                options={target.databases.map((name) => ({ value: name, label: name }))}
              />
            </Advanced>
          )}
        </div>
      )}

      {data && !data.blocker && step === "rules" && (
        <RulesStep
          rules={rules}
          onChange={setRules}
          preview={preview}
          loading={loadingPreview}
          error={previewError}
          onRetry={() => void loadPreview(null, false)}
          mysql={source?.family === "mysql"}
        />
      )}

      {data && !data.blocker && step === "preview" && (
        <PreviewStep
          preview={preview}
          loading={loadingPreview}
          error={previewError}
          onRetry={() => void loadPreview(null, expert)}
          plainOk={plainOk}
          onPlainOk={setPlainOk}
          rawOk={rawOk}
          onRawOk={setRawOk}
          family={source?.family ?? null}
          limit={data.limit}
          onLimit={async (gb) => {
            const res = await fetch(api("/api/settings"), {
              method: "PUT",
              headers: { "Content-Type": "application/json" },
              body: JSON.stringify({ preferences: { [MAX_GB_SETTING]: gb } }),
            });
            if (!res.ok) {
              toast.error(MSG.saveFailed);
              return;
            }
            await refresh();
            void loadPreview(null, expert);
          }}
        />
      )}

      {data && !data.blocker && step === "confirm" && source && target && (
        <div className="space-y-4">
          <p className="text-muted text-sm leading-relaxed">
            Da <strong className="text-foreground">{source.name}</strong> a <strong className="text-foreground">{target.name}</strong>. I dati
            di «{target.name}» vengono sostituiti; {noun.the} resta {noun.stopped} durante la scrittura e poi riparte. La produzione viene solo
            letta.
          </p>
          <TextField value={confirm} onChange={setConfirm} autoFocus>
            <Label>
              Scrivi <Code>{data.environment.name}</Code> per confermare
            </Label>
            <Input autoComplete="off" />
          </TextField>
        </div>
      )}
    </FormDialog>
  );
}

const ACTION_OPTIONS = COPY_ACTIONS.map((action) => ({ value: action, label: ACTION_LABEL[action], description: ACTION_HINT[action] }));

function RulesStep({
  rules,
  onChange,
  preview,
  loading,
  error,
  onRetry,
  mysql,
}: {
  rules: CopyRule[];
  onChange: (next: CopyRule[]) => void;
  preview: DataCopyPreview | null;
  loading: boolean;
  error: string | null;
  onRetry: () => void;
  mysql: boolean;
}) {
  const tables = preview?.tables ?? [];
  const tableKey = (schema: string, name: string) => JSON.stringify([schema, name]);
  const tableOptions = tables.map((t) => ({ value: tableKey(t.schema, t.name), label: tableLabel(t.schema, t.name) }));
  const columnsOf = (rule: CopyRule) => tables.find((t) => t.schema === rule.schema && t.name === rule.table)?.columns ?? [];
  const set = (index: number, patch: Partial<CopyRule>) => onChange(rules.map((rule, i) => (i === index ? { ...rule, ...patch } : rule)));
  const fresh = (preview?.suggestions ?? []).filter(
    (s) => !rules.some((r) => r.schema === s.schema && r.table === s.table && r.column === s.column)
  );

  if (error) return <LoadError what="la produzione" error={error} onRetry={onRetry} />;
  if (loading && !preview) return <SkeletonText className="w-full" />;

  return (
    <div className="space-y-4">
      <p className="text-muted text-sm leading-relaxed">
        Le regole valgono per lo staging e per tutte le anteprime. Ognuna cambia una colonna intera, o toglie righe: un testo libero o un JSON che
        contiene dati personali non lo vede.
      </p>

      {rules.length === 0 && <p className="text-muted text-sm">Nessuna regola: i dati arriverebbero così come sono.</p>}

      <ul className="space-y-3">
        {rules.map((rule, index) => {
          const columns = columnsOf(rule);
          return (
            <li key={index} className="border-border space-y-2 rounded-[var(--radius)] border p-3">
              <div className="grid grid-cols-1 gap-2 md:grid-cols-3">
                <SelectField
                  ariaLabel="Tabella"
                  value={tableKey(rule.schema, rule.table)}
                  onChange={(value) => {
                    const [schema, table] = JSON.parse(value) as [string, string];
                    set(index, { schema, table, column: rule.action === "remove" ? null : "", condition: null });
                  }}
                  options={
                    tableOptions.some((o) => o.value === tableKey(rule.schema, rule.table))
                      ? tableOptions
                      : [...tableOptions, { value: tableKey(rule.schema, rule.table), label: `${tableLabel(rule.schema, rule.table)} (non c'è più)` }]
                  }
                  placeholder="Tabella"
                />
                {rule.action === "remove" ? (
                  <span className="text-muted self-center text-sm">righe</span>
                ) : (
                  <SelectField
                    ariaLabel="Colonna"
                    value={rule.column || null}
                    onChange={(column) => set(index, { column })}
                    options={columns.map((c) => ({ value: c.name, label: c.name, description: c.type }))}
                    placeholder="Colonna"
                  />
                )}
                <SelectField
                  ariaLabel="Cosa fare"
                  value={rule.action}
                  onChange={(action: CopyAction) =>
                    set(index, {
                      action,
                      column: action === "remove" ? null : rule.column ?? "",
                      value: action === "fixed" ? (rule.value ?? "") : null,
                      condition: null,
                    })
                  }
                  options={ACTION_OPTIONS}
                />
              </div>
              {rule.action === "fixed" && (
                <TextField value={rule.value ?? ""} onChange={(value) => set(index, { value })}>
                  <Label>Valore</Label>
                  <Input />
                </TextField>
              )}
              {rule.action === "remove" && (
                <div className="grid grid-cols-1 items-end gap-2 md:grid-cols-3">
                  <SelectField
                    label="Solo dove"
                    value={rule.condition?.column ?? "*"}
                    onChange={(column) =>
                      set(index, { condition: column === "*" ? null : { column, op: rule.condition?.op ?? "=", value: rule.condition?.value ?? "" } })
                    }
                    options={[{ value: "*", label: "Tutte le righe" }, ...columns.map((c) => ({ value: c.name, label: c.name }))]}
                  />
                  {rule.condition && (
                    <>
                      <SelectField
                        ariaLabel="Confronto"
                        value={rule.condition.op}
                        onChange={(op: "=" | "!=") => rule.condition && set(index, { condition: { ...rule.condition, op } })}
                        options={[
                          { value: "=", label: "è uguale a" },
                          { value: "!=", label: "è diverso da" },
                        ]}
                      />
                      <TextField
                        value={rule.condition.value}
                        onChange={(value) => rule.condition && set(index, { condition: { ...rule.condition, value } })}
                        aria-label="Valore della condizione"
                      >
                        <Input placeholder="valore" />
                      </TextField>
                    </>
                  )}
                </div>
              )}
              <div className="flex justify-end">
                <Button variant="ghost" size="sm" onPress={() => onChange(rules.filter((_, i) => i !== index))}>
                  <Icon icon="solar:trash-bin-minimalistic-linear" width={16} aria-hidden />
                  Togli
                </Button>
              </div>
            </li>
          );
        })}
      </ul>

      <div className="flex flex-wrap gap-2">
        <Button
          variant="secondary"
          size="sm"
          isDisabled={tables.length === 0}
          onPress={() =>
            onChange([
              ...rules,
              { schema: tables[0]?.schema ?? (mysql ? "" : "public"), table: tables[0]?.name ?? "", column: "", action: "email", value: null, condition: null },
            ])
          }
        >
          <Icon icon="solar:add-circle-linear" width={16} aria-hidden />
          Aggiungi una regola
        </Button>
        <Button variant="secondary" size="sm" isDisabled={fresh.length === 0} onPress={() => onChange([...rules, ...fresh])}>
          <Icon icon="solar:magic-stick-3-linear" width={16} aria-hidden />
          Suggerisci{fresh.length > 0 ? ` (${fresh.length})` : ""}
        </Button>
      </div>
      <p className="text-muted text-xs">
        «Suggerisci» propone le colonne che sembrano personali: email, telefono, nome, cognome, indirizzo, IBAN, codice fiscale, IP, token, password.
      </p>
    </div>
  );
}

function PreviewStep({
  preview,
  loading,
  error,
  onRetry,
  plainOk,
  onPlainOk,
  rawOk,
  onRawOk,
  family,
  limit,
  onLimit,
}: {
  preview: DataCopyPreview | null;
  loading: boolean;
  error: string | null;
  onRetry: () => void;
  plainOk: boolean;
  onPlainOk: (ok: boolean) => void;
  rawOk: boolean;
  onRawOk: (ok: boolean) => void;
  family: string | null;
  limit: DataCopyOverview["limit"];
  onLimit: (gb: string) => void;
}) {
  if (error) return <LoadError what="l'anteprima" error={error} onRetry={onRetry} />;
  if (loading || !preview) return <SkeletonText className="w-full" />;

  return (
    <div className="space-y-4">
      {!preview.rulesApply ? (
        <>
          <Hint tone="warn">{preview.plainWarning}</Hint>
          <CheckboxField label="Copia senza anonimizzazione" isSelected={rawOk} onChange={onRawOk} />
        </>
      ) : (
        <>
          {preview.rules.length === 0 ? (
            <p className="text-muted text-sm">Nessuna regola: i dati arrivano così come sono.</p>
          ) : (
            <ul className="space-y-2">
              {preview.rules.map((report) => (
                <li key={report.index} className="text-sm">
                  <div className="flex flex-wrap items-baseline gap-x-2">
                    <span className="text-foreground font-mono">{ruleLabel(report.rule)}</span>
                    <span className="text-muted">{ACTION_LABEL[report.rule.action]}</span>
                    <span className="text-muted">
                      {report.rows === null
                        ? ""
                        : report.rule.action === "remove"
                          ? `${formatCount(report.rows)} ${report.rows === 1 ? "riga" : "righe"}`
                          : `${formatCount(report.rows)} ${report.rows === 1 ? "valore" : "valori"}`}
                    </span>
                  </div>
                  {report.problems.map((problem) => (
                    <p key={problem} className="text-danger text-xs">
                      {problem}
                    </p>
                  ))}
                  {report.samples && report.samples.length > 0 && (
                    <Technical>
                      <ul className="text-muted mt-1 space-y-0.5 font-mono text-xs">
                        {report.samples.map((sample, i) => (
                          <li key={i}>
                            {sample.before} → {sample.after}
                          </li>
                        ))}
                      </ul>
                    </Technical>
                  )}
                </li>
              ))}
            </ul>
          )}

          {preview.conditionCountsHidden && (
            <p className="text-muted text-xs">Le righe che una condizione toglie le conta solo chi ha la console sul database della produzione.</p>
          )}

          {preview.foreignKeys.map((note) => (
            <Hint key={note.message} tone="warn">
              <span className={note.blocking ? "text-danger" : undefined}>{note.message}</span>
            </Hint>
          ))}

          {preview.plain.length > 0 && (
            <Hint tone="warn" title="Restano in chiaro">
              <p>{preview.plain.map((column) => column.label).join(", ")}</p>
              <p className="mt-1">Sembrano dati personali e nessuna regola li cambia.</p>
              <CheckboxField label="Va bene così" isSelected={plainOk} onChange={onPlainOk} className="mt-2" />
            </Hint>
          )}
        </>
      )}

      {preview.errors
        .filter((message) => !preview.rules.some((report) => report.problems.some((problem) => message.endsWith(problem))))
        .filter((message) => !preview.foreignKeys.some((note) => note.message === message))
        .map((message) => (
          <Hint key={message} tone="warn">
            <span className="text-danger">{message}</span>
          </Hint>
        ))}
      {preview.warnings.map((message) => (
        <p key={message} className="text-muted text-xs">
          {message}
        </p>
      ))}

      <p className="text-muted text-sm">{preview.estimate.text}</p>
      {preview.estimate.bytes !== null && preview.estimate.bytes > 512 * 1024 ** 2 && (
        <p className="text-muted text-xs">La copia legge tutta la produzione in una volta: su un database così, meglio in un&apos;ora tranquilla.</p>
      )}

      <Technical>
        {family && DUMP_FLAGS[family] && (
          <p className="text-muted text-xs">
            Comandi: <Code>{DUMP_FLAGS[family]}</Code>
          </p>
        )}
        {!preview.samplesShown && preview.rulesApply && preview.rules.length > 0 && (
          <p className="text-muted mt-1 text-xs">Gli esempi prima e dopo li vede solo chi ha la console sul database della produzione.</p>
        )}
        <div className="mt-2 flex flex-wrap items-center gap-2">
          <span className="text-muted text-xs">Copia più grande ammessa su questo server:</span>
          {limit.canChange ? (
            <SelectField
              ariaLabel="Copia più grande ammessa"
              value={limit.setting && (MAX_GB_CHOICES as readonly string[]).includes(limit.setting) ? limit.setting : String(DEFAULT_MAX_GB)}
              onChange={onLimit}
              options={MAX_GB_CHOICES.map((gb) => ({ value: gb, label: `${gb} GB` }))}
              className="w-28"
            />
          ) : (
            <span className="text-foreground text-xs">{formatBytes(limit.maxBytes)}</span>
          )}
        </div>
      </Technical>
    </div>
  );
}
