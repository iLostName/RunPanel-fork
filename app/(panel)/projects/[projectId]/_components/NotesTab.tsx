"use client";

import { useState } from "react";
import Link from "next/link";
import { Button, Label, TextArea, TextField } from "@heroui/react";
import { Icon } from "@iconify/react";
import { toast } from "@/lib/toast";
import { formatRelative } from "@/lib/format";
import { cn } from "@/lib/utils";
import { useResource } from "@/lib/hooks/useResource";
import { usePollInterval } from "@/lib/hooks/usePollingInterval";
import { useNodeApi, useServerHref } from "@/lib/hooks/useNode";
import { KIND_TEXT, NOTE_BODY_MAX, STATUS_TEXT, noteTitle, type Note, type NoteKind, type NoteStatus } from "@/lib/project-notes";
import type { DeployNotesSetting } from "@/lib/deploy-notes";
import { Code } from "@/components/ui/Hint";
import { Technical } from "@/components/ui/Technical";
import { Panel, PanelHeader } from "@/components/ui/Panel";
import { Segmented } from "@/components/ui/Segmented";
import { Badge, type BadgeTone } from "@/components/ui/Badge";
import { CheckboxField } from "@/components/ui/CheckboxField";
import { ConfirmDialog } from "@/components/ui/ConfirmDialog";
import { CopyField } from "@/components/ui/CopyField";
import { EmptyState } from "@/components/ui/EmptyState";
import { LoadError } from "@/components/ui/LoadError";
import { RowMenu } from "@/components/ui/ListRow";
import { SkeletonBlock } from "@/components/ui/Skeletons";

/**
 * Appunti: what to fix and what to add, written here — from a phone while
 * trying the site, from a desk — and worked through by an AI assistant
 * connected over MCP, which marks each note as it goes and answers on it.
 * The rules are lib/project-notes.ts.
 *
 * Re-read every few seconds while open: the assistant changes these from
 * somewhere else, and seeing a note turn "In corso" and then "Fatto" is the
 * point of having it here.
 */

type Filter = "pending" | "done" | "all";

interface NotesResponse {
  projectId: string;
  notes: Note[];
  canEdit: boolean;
}

const KIND_OPTIONS: { value: NoteKind; label: string; icon: string }[] = [
  { value: "fix", label: KIND_TEXT.fix.label, icon: "solar:bug-linear" },
  { value: "feature", label: KIND_TEXT.feature.label, icon: "solar:add-square-linear" },
  { value: "note", label: KIND_TEXT.note.label, icon: "solar:notes-linear" },
];

const KIND_ICON: Record<NoteKind, string> = {
  fix: "solar:bug-linear",
  feature: "solar:add-square-linear",
  note: "solar:notes-linear",
};

const STATUS_TONE: Record<NoteStatus, BadgeTone> = {
  open: "neutral",
  doing: "accent",
  question: "warning",
  done: "success",
};

/** What the person types in Claude Code: the panel's MCP prompt (services/mcp/server.ts). */
const PROMPT_COMMAND = "/mcp__runpanel__appunti";

const DEPLOY_NOTES_OPTIONS: { value: DeployNotesSetting; label: string }[] = [
  { value: "auto", label: "Automatico" },
  { value: "on", label: "Sempre" },
  { value: "off", label: "Mai" },
];

export function NotesTab({
  projectId,
  projectName,
  deployNotes,
  onChange,
}: {
  projectId: string;
  projectName: string;
  /**
   * Whether a failed deploy of this project opens a note (lib/deploy-notes.ts),
   * from the project; absent for a preview, which never gets one, and from an
   * older server.
   */
  deployNotes?: { setting: DeployNotesSetting; enabled: boolean } | null;
  /** After a change made here: the tab's count comes with the project. */
  onChange?: () => void;
}) {
  const api = useNodeApi();
  const href = useServerHref();
  const poll = usePollInterval(10_000);
  const [filter, setFilter] = useState<Filter>("pending");

  const url = api(`/api/projects/${projectId}/notes`);
  const { data, error, loading, refresh } = useResource<NotesResponse>(url, { intervalMs: poll });

  const all = data?.notes ?? [];
  const pending = all.filter((n) => n.status !== "done");
  const done = all.filter((n) => n.status === "done");
  const shown = filter === "pending" ? pending : filter === "done" ? done : all;
  const canEdit = data?.canEdit ?? false;

  // --- writing ---------------------------------------------------------------------
  const [kind, setKind] = useState<NoteKind>("fix");
  const [body, setBody] = useState("");
  const [urgent, setUrgent] = useState(false);
  const [adding, setAdding] = useState(false);

  async function send(path: string, method: "POST" | "PATCH" | "DELETE", payload?: unknown): Promise<boolean> {
    try {
      const res = await fetch(api(path), {
        method,
        headers: payload === undefined ? undefined : { "Content-Type": "application/json" },
        body: payload === undefined ? undefined : JSON.stringify(payload),
      });
      const answer = await res.json().catch(() => ({}));
      if (!res.ok) {
        toast.error(answer.error ?? "Non riuscito");
        return false;
      }
      await refresh();
      onChange?.();
      return true;
    } catch {
      toast.error("Il pannello non risponde");
      return false;
    }
  }

  async function add() {
    if (!body.trim() || adding) return;
    setAdding(true);
    const ok = await send(`/api/projects/${projectId}/notes`, "POST", { kind, body, urgent });
    setAdding(false);
    if (ok) {
      setBody("");
      setUrgent(false);
      setFilter("pending");
    }
  }

  const [editing, setEditing] = useState<{ id: string; body: string } | null>(null);
  const [deleting, setDeleting] = useState<Note | null>(null);
  const notePath = (note: Note) => `/api/projects/${projectId}/notes/${note.id}`;

  if (error && !data) return <LoadError what="gli appunti" error={error} onRetry={() => void refresh()} />;
  if (loading && !data) return <SkeletonBlock className="h-48" />;

  return (
    <div className="max-w-3xl space-y-4">
      {canEdit && (
        <Panel className="space-y-3">
          <Segmented label="Tipo di appunto" value={kind} onChange={setKind} options={KIND_OPTIONS} />
          <TextField value={body} onChange={setBody} aria-label="Nuovo appunto">
            <Label className="sr-only">Nuovo appunto</Label>
            <TextArea
              rows={3}
              maxLength={NOTE_BODY_MAX}
              placeholder={
                kind === "fix"
                  ? "Cosa non va? Es. «Il form contatti non invia la mail su iPhone»"
                  : kind === "feature"
                    ? "Cosa aggiungere? Es. «Un filtro per data nella pagina ordini»"
                    : "Cosa ricordare? Es. «I prezzi vanno sempre IVA inclusa»"
              }
              onKeyDown={(e) => {
                if (e.key === "Enter" && (e.metaKey || e.ctrlKey)) {
                  e.preventDefault();
                  void add();
                }
              }}
            />
          </TextField>
          <div className="flex flex-wrap items-center justify-between gap-3">
            <CheckboxField label="Urgente" isSelected={urgent} onChange={setUrgent} />
            <Button variant="primary" size="sm" isPending={adding} isDisabled={!body.trim()} onPress={() => void add()}>
              <Icon icon="solar:add-circle-linear" width={16} aria-hidden />
              Aggiungi
            </Button>
          </div>
          <p className="text-muted text-meta">La prima riga è il titolo. Scrivi come lo diresti a chi deve farlo: cosa, dove, come te lo aspetti.</p>
        </Panel>
      )}

      <div className="flex flex-wrap items-center justify-between gap-3">
        <Segmented
          label="Quali appunti"
          value={filter}
          onChange={setFilter}
          options={[
            { value: "pending", label: `Da fare${pending.length ? ` · ${pending.length}` : ""}` },
            { value: "done", label: `Fatti${done.length ? ` · ${done.length}` : ""}` },
            { value: "all", label: "Tutti" },
          ]}
        />
      </div>

      {shown.length === 0 ? (
        <EmptyState
          icon={filter === "done" ? "solar:check-circle-linear" : "solar:notes-linear"}
          title={filter === "done" ? "Ancora niente di fatto" : filter === "pending" && all.length > 0 ? "Tutto fatto" : "Nessun appunto"}
          description={
            filter === "done"
              ? "Quando un appunto è fatto, compare qui con la risposta di chi l'ha fatto."
              : canEdit
                ? "Scrivi qui sopra cosa sistemare o aggiungere: poi chiedi all'AI di leggere gli appunti e farli."
                : "Chi gestisce il progetto non ha scritto appunti."
          }
          className="border-border rounded-[var(--radius)] border border-dashed"
        />
      ) : (
        <ul className="space-y-3">
          {shown.map((note) => {
            const title = noteTitle(note.body);
            const rest = note.body.trim().split(/\r?\n/).slice(1).join("\n").trim();
            const isEditing = editing?.id === note.id;
            return (
              <li key={note.id}>
                <Panel className={cn("space-y-2", note.status === "done" && "opacity-80")}>
                  <div className="flex items-start gap-3">
                    <Icon icon={KIND_ICON[note.kind]} width={18} className="text-muted mt-0.5 shrink-0" aria-label={KIND_TEXT[note.kind].label} />
                    <div className="min-w-0 flex-1">
                      <div className="flex flex-wrap items-center gap-1.5">
                        <span className={cn("text-foreground text-sm font-medium break-words", note.status === "done" && "line-through decoration-1")}>
                          {title}
                        </span>
                        {note.urgent && note.status !== "done" && (
                          <Badge tone="danger" icon="solar:fire-linear">
                            Urgente
                          </Badge>
                        )}
                        <Badge tone={STATUS_TONE[note.status]}>{STATUS_TEXT[note.status].label}</Badge>
                      </div>
                      {isEditing ? (
                        <div className="mt-2 space-y-2">
                          <TextField value={editing.body} onChange={(v) => setEditing({ id: note.id, body: v })} aria-label="Testo dell'appunto">
                            <TextArea rows={4} maxLength={NOTE_BODY_MAX} autoFocus />
                          </TextField>
                          <div className="flex gap-2">
                            <Button
                              size="sm"
                              variant="primary"
                              isDisabled={!editing.body.trim()}
                              onPress={async () => {
                                if (await send(notePath(note), "PATCH", { body: editing.body })) setEditing(null);
                              }}
                            >
                              Salva
                            </Button>
                            <Button size="sm" variant="ghost" onPress={() => setEditing(null)}>
                              Annulla
                            </Button>
                          </div>
                          {note.status === "question" && (
                            <p className="text-muted text-meta">Salvando, l&apos;appunto torna «Da fare» con la tua risposta dentro.</p>
                          )}
                        </div>
                      ) : (
                        rest && <p className="text-foreground/90 mt-1 text-sm break-words whitespace-pre-wrap">{rest}</p>
                      )}
                      <p className="text-muted text-meta mt-1.5">
                        {KIND_TEXT[note.kind].label}
                        {note.createdBy ? ` · ${note.createdBy}` : ""} · {formatRelative(note.createdAt)}
                        {note.origin === "deploy" && (
                          <Technical>
                            {" "}
                            · da un deploy fallito{note.deploymentId && <> · <Code>{note.deploymentId}</Code></>}
                          </Technical>
                        )}
                      </p>
                    </div>
                    {canEdit && !isEditing && (
                      <div className="flex shrink-0 items-center gap-1">
                        {note.status === "done" ? (
                          <Button size="sm" variant="ghost" onPress={() => void send(notePath(note), "PATCH", { status: "open" })}>
                            Riapri
                          </Button>
                        ) : (
                          <Button
                            size="sm"
                            variant="ghost"
                            isIconOnly
                            aria-label="Segna come fatto"
                            onPress={() => void send(notePath(note), "PATCH", { status: "done" })}
                          >
                            <Icon icon="solar:check-circle-linear" width={18} aria-hidden />
                          </Button>
                        )}
                        <RowMenu
                          label={`Azioni per «${title}»`}
                          actions={[
                            { id: "edit", label: note.status === "question" ? "Rispondi / modifica" : "Modifica", icon: "solar:pen-linear", onAction: () => setEditing({ id: note.id, body: note.body }) },
                            ...(note.status !== "done"
                              ? [{ id: "urgent", label: note.urgent ? "Non più urgente" : "Segna urgente", icon: "solar:fire-linear", onAction: () => void send(notePath(note), "PATCH", { urgent: !note.urgent }) }]
                              : []),
                            ...KIND_OPTIONS.filter((k) => k.value !== note.kind).map((k) => ({
                              id: `kind-${k.value}`,
                              label: `Diventa «${k.label}»`,
                              icon: k.icon,
                              onAction: () => void send(notePath(note), "PATCH", { kind: k.value }),
                            })),
                            ...(note.status !== "open" && note.status !== "done"
                              ? [{ id: "reopen", label: "Rimetti da fare", icon: "solar:restart-linear", onAction: () => void send(notePath(note), "PATCH", { status: "open" }) }]
                              : []),
                            { id: "delete", label: "Elimina", icon: "solar:trash-bin-trash-linear", danger: true, onAction: () => setDeleting(note) },
                          ]}
                        />
                      </div>
                    )}
                  </div>

                  {note.reply && (
                    <div
                      className={cn(
                        "ml-7 rounded-[var(--radius)] border px-3 py-2",
                        note.status === "question" ? "border-warning/35 bg-warning/5" : "border-border bg-surface-secondary"
                      )}
                    >
                      <p className="text-muted text-meta mb-0.5 flex items-center gap-1">
                        <Icon icon={note.status === "question" ? "solar:question-circle-linear" : "solar:chat-round-check-linear"} width={13} aria-hidden />
                        {note.status === "question" ? "Domanda" : "Risposta"}
                        {note.replyBy ? ` di ${note.replyBy}` : ""}
                        {note.replyAt ? ` · ${formatRelative(note.replyAt)}` : ""}
                      </p>
                      <p className="text-foreground text-sm break-words whitespace-pre-wrap">{note.reply}</p>
                    </div>
                  )}
                </Panel>
              </li>
            );
          })}
        </ul>
      )}

      {deployNotes && (canEdit || deployNotes.enabled) && (
        <Panel className="space-y-3">
          <PanelHeader
            title="Apri un appunto quando un deploy fallisce"
            description={
              deployNotes.setting === "auto"
                ? deployNotes.enabled
                  ? "Acceso, perché il progetto ha appunti scritti da voi. L'appunto si chiude da solo al primo deploy riuscito."
                  : "Si accende quando scrivi il primo appunto. L'appunto si chiude da solo al primo deploy riuscito."
                : deployNotes.setting === "on"
                  ? "Un deploy fallito apre un appunto di RunPanel, con l'errore e il log ridotto. Si chiude da solo al primo deploy riuscito."
                  : "Nessun appunto per i deploy falliti."
            }
          />
          {canEdit && (
            <Segmented
              label="Apri un appunto quando un deploy fallisce"
              value={deployNotes.setting}
              onChange={(setting) => void send(`/api/projects/${projectId}`, "PATCH", { deployNotes: setting })}
              options={DEPLOY_NOTES_OPTIONS}
            />
          )}
        </Panel>
      )}

      <Panel className="space-y-3">
        <PanelHeader
          title="Falli leggere all'AI"
          description="Un assistente collegato al pannello legge gli appunti, li fa nel codice e risponde qui su ciascuno."
        />
        <ol className="text-foreground space-y-2 text-sm">
          <li className="flex gap-2">
            <span className="text-muted font-mono">1.</span>
            <span>
              Collega l&apos;assistente (Claude Code o un altro client MCP) una volta sola, con un token del pannello:{" "}
              <Link href={href("/mcp")} className="text-accent hover:underline">
                come collegarlo
              </Link>
              .
            </span>
          </li>
          <li className="flex gap-2">
            <span className="text-muted font-mono">2.</span>
            <span>Apri l&apos;assistente nella cartella del codice di «{projectName}» e scrivi:</span>
          </li>
        </ol>
        <CopyField value={PROMPT_COMMAND} label="Comando per Claude Code" />
        <p className="text-muted text-meta">
          Oppure chiedi a parole: «leggi gli appunti di {projectName} su RunPanel e falli». Ogni appunto passa a «In corso», poi a «Fatto» con
          cosa è stato cambiato, o a «Serve una risposta» con una domanda: rispondi modificando l&apos;appunto e torna da fare.
        </p>
      </Panel>

      <ConfirmDialog
        isOpen={deleting !== null}
        onOpenChange={(open) => !open && setDeleting(null)}
        title="Eliminare l'appunto?"
        description={deleting ? `«${noteTitle(deleting.body)}» sparisce, con la sua risposta.` : undefined}
        confirmLabel="Elimina"
        destructive
        onConfirm={async () => {
          if (!deleting) return;
          const ok = await send(notePath(deleting), "DELETE");
          if (!ok) return false;
          setDeleting(null);
        }}
      />
    </div>
  );
}
