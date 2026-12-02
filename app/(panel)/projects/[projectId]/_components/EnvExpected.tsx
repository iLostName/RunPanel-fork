"use client";

import { useState } from "react";
import { Button } from "@heroui/react";
import { Icon } from "@iconify/react";
import { toast } from "@/lib/toast";
import { MSG, envSourceLabel } from "@/lib/copy";
import { useNodeApi } from "@/lib/hooks/useNode";
import { Panel, PanelHeader } from "@/components/ui/Panel";
import { Badge } from "@/components/ui/Badge";
import { Code } from "@/components/ui/Hint";
import { SettingToggle } from "@/components/ui/SettingToggle";
import { Technical } from "@/components/ui/Technical";

/** A name of `GET /api/projects/{id}/env/expected`. */
export interface ExpectedKey {
  key: string;
  /** False for a name `variables.optional` says the app does without. */
  required: boolean;
  /** The help the example file gives it. */
  comment: string | null;
  state: "ok" | "missing" | "empty" | "ignored" | "withheld";
  source: { kind: string; name?: string; via?: string; environment?: string } | null;
  /** Why an inherited name is held back. */
  reason: string | null;
}

/** `GET /api/projects/{id}/env/expected` (services/env-check.ts). */
export interface ExpectedVars {
  file: string | null;
  dir: string | null;
  commit: string | null;
  truncated: boolean;
  block: boolean;
  ignore: string[];
  keys: ExpectedKey[];
  counts: { missing: number; empty: number; ignored: number; ok: number; optional: number };
}

/**
 * «Variabili mancanti»: the names the code expects — its `.env.example`, the
 * contract's `variables` — that the app does not receive, each with «Aggiungi»
 * (a row in the editor with the name written, saved like any other) and
 * «Ignora». The ignored ones at the bottom, to put back; the switch that
 * makes a deploy stop on them under it. Nothing at all for a project whose
 * code says nothing.
 */
export function EnvExpected({
  projectId,
  report,
  canEdit,
  inEditor,
  onAdd,
  onChanged,
}: {
  projectId: string;
  report: ExpectedVars;
  /** Managing the project: adding, ignoring, the switch. */
  canEdit: boolean;
  /** The names the editor holds, saved or not. */
  inEditor: ReadonlySet<string>;
  onAdd: (keys: string[]) => void;
  /** After «Ignora», «Ripristina» or the switch. */
  onChanged: () => void;
}) {
  const api = useNodeApi();
  const [busy, setBusy] = useState(false);
  if (report.keys.length === 0) return null;

  const missing = report.keys.filter((k) => k.state === "withheld" || (k.state === "missing" && k.required));
  const optional = report.keys.filter((k) => k.state === "missing" && !k.required);
  const empty = report.keys.filter((k) => k.state === "empty");
  const ignored = report.keys.filter((k) => k.state === "ignored");
  const present = report.keys.filter((k) => k.state === "ok" || k.state === "empty");
  const addable = missing.filter((k) => !inEditor.has(k.key)).map((k) => k.key);
  const file = report.file ? (report.dir ? `${report.dir}/${report.file}` : report.file) : null;
  const n = missing.length;

  async function save(envCheck: { block?: boolean; ignore?: string[] }, done: string) {
    setBusy(true);
    try {
      const res = await fetch(api(`/api/projects/${projectId}`), {
        method: "PATCH",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ envCheck }),
      });
      const data = await res.json().catch(() => ({}));
      if (!res.ok) {
        toast.error(data.error ?? MSG.saveFailed);
        return;
      }
      toast.success(done);
      onChanged();
    } catch {
      toast.error(MSG.unreachable);
    } finally {
      setBusy(false);
    }
  }

  return (
    <Panel className="space-y-3">
      <PanelHeader
        title={n > 0 ? `Il codice si aspetta ${n === 1 ? "1 variabile" : `${n} variabili`} che l'app non riceve` : "Variabili attese dal codice"}
        description={
          <>
            {n > 0
              ? "Aggiungile qui sotto, o ignora quelle di cui l'app fa a meno."
              : present.length === report.keys.length
                ? "Arrivano tutte all'app."
                : "Quelle che servono arrivano all'app."}
            <Technical>
              {" "}
              Da {file ? <Code>{file}</Code> : "runpanel.json"}
              {report.commit && <> · commit <Code>{report.commit.slice(0, 7)}</Code></>}
              {report.truncated && " · letto solo l'inizio"}
            </Technical>
          </>
        }
        actions={
          canEdit && addable.length > 1 ? (
            <Button variant="secondary" size="sm" onPress={() => onAdd(addable)}>
              <Icon icon="solar:add-circle-linear" width={16} aria-hidden />
              Aggiungi tutte
            </Button>
          ) : undefined
        }
      />

      {missing.length > 0 && (
        <ul className="divide-separator divide-y">
          {missing.map((k) => (
            <li key={k.key} className="flex flex-wrap items-center justify-between gap-2 py-2">
              <div className="min-w-0 flex-1 basis-48">
                <Code>{k.key}</Code>
                {k.comment && <p className="text-muted text-meta mt-1 break-words">{k.comment}</p>}
                {k.reason && <p className="text-warning text-meta mt-1">{k.reason}</p>}
              </div>
              {canEdit &&
                (inEditor.has(k.key) ? (
                  <Badge tone="accent">Da salvare</Badge>
                ) : (
                  <div className="flex shrink-0 gap-1">
                    <Button size="sm" variant="secondary" onPress={() => onAdd([k.key])}>
                      Aggiungi
                    </Button>
                    {k.state !== "withheld" && (
                      <Button
                        size="sm"
                        variant="ghost"
                        isDisabled={busy}
                        onPress={() => void save({ ignore: [...report.ignore, k.key] }, `${k.key} ignorata: non conta più come mancante`)}
                      >
                        Ignora
                      </Button>
                    )}
                  </div>
                ))}
            </li>
          ))}
        </ul>
      )}

      {empty.length > 0 && (
        <p className="text-warning text-sm">
          {empty.length === 1 ? "Riceve un valore vuoto: " : "Ricevono un valore vuoto: "}
          {empty.map((k, i) => (
            <span key={k.key}>
              {i > 0 && ", "}
              <Code>{k.key}</Code>
            </span>
          ))}
          .
        </p>
      )}
      {optional.length > 0 && (
        <p className="text-muted text-sm">
          Facoltative, non impostate:{" "}
          {optional.map((k, i) => (
            <span key={k.key}>
              {i > 0 && ", "}
              <Code>{k.key}</Code>
            </span>
          ))}
          .
        </p>
      )}

      <Technical>
        {present.length > 0 && (
          <ul className="text-meta text-muted flex flex-wrap gap-x-3 gap-y-1">
            {present.map((k) => (
              <li key={k.key}>
                <Code>{k.key}</Code> {k.source ? envSourceLabel(k.source) : ""}
              </li>
            ))}
          </ul>
        )}
      </Technical>

      {ignored.length > 0 && (
        <div className="space-y-1">
          <p className="text-muted text-meta">Ignorate: l&apos;app ne fa a meno</p>
          <ul className="flex flex-wrap gap-2">
            {ignored.map((k) => (
              <li key={k.key} className="border-border flex items-center gap-1 rounded-[var(--radius)] border py-0.5 pr-0.5 pl-2">
                <Code className="bg-transparent px-0">{k.key}</Code>
                {canEdit && (
                  <Button
                    size="sm"
                    variant="ghost"
                    isDisabled={busy}
                    onPress={() => void save({ ignore: report.ignore.filter((name) => name !== k.key) }, `${k.key} torna tra quelle controllate`)}
                  >
                    Ripristina
                  </Button>
                )}
              </li>
            ))}
          </ul>
        </div>
      )}

      <SettingToggle
        label="Blocca il deploy se mancano"
        description={
          report.block
            ? "Un deploy si ferma prima della build e l'app online resta com'è."
            : "Spento: il deploy lo scrive nel log e continua."
        }
        isSelected={report.block}
        isDisabled={!canEdit || busy}
        onChange={(block) =>
          void save({ block }, block ? "Il deploy si fermerà se mancano delle variabili" : "Il deploy non si fermerà più per le variabili mancanti")
        }
      />
    </Panel>
  );
}
