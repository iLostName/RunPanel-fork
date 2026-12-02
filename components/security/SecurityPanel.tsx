"use client";

import { useState } from "react";
import Link from "next/link";
import { Button, Label, TextArea, TextField } from "@heroui/react";
import { Icon } from "@iconify/react";
import { toast } from "@/lib/toast";
import { MSG } from "@/lib/copy";
import { formatRelative } from "@/lib/format";
import { cn } from "@/lib/utils";
import { ACK_NOTE_MAX, type SecurityItem } from "@/lib/host-security";
import { TONE_ICON } from "@/components/ui/CheckList";
import { CommandBlock } from "@/components/ui/CommandBlock";
import { ConfirmDialog } from "@/components/ui/ConfirmDialog";
import { EmptyState } from "@/components/ui/EmptyState";
import { FormDialog } from "@/components/ui/FormDialog";
import { Hint } from "@/components/ui/Hint";
import { Panel, PanelHeader } from "@/components/ui/Panel";
import { StatTile } from "@/components/ui/StatTile";
import { Advanced } from "@/components/ui/Technical";
import type { SecurityView } from "@/services/host-security/report";

/**
 * One server's security check: three tiles, what to fix, what was accepted,
 * and the rest. Every item says its verdict and why it matters in a sentence
 * each, then one of three things: «Correggi» (owner, after a confirmation that
 * says what will happen), commands to paste, or «Accetta il rischio» with a
 * note. The proof and the commands sit in «Avanzate», open by themselves in
 * expert mode. Whoever is not the owner reads the verdicts only.
 *
 * Every call goes through `apiFor`, so in a cluster a fix or an acceptance is
 * sent to the server it is about.
 */
export function SecurityPanel({
  data,
  apiFor,
  hrefFor = (href) => href,
  onChanged,
  onCheckStarted,
}: {
  data: SecurityView;
  apiFor: (path: string) => string;
  hrefFor?: (href: string) => string;
  onChanged: () => void | Promise<unknown>;
  /** A fix starts a new check on the server: the page waits for it. */
  onCheckStarted: () => void;
}) {
  const [confirming, setConfirming] = useState<SecurityItem | null>(null);
  const [accepting, setAccepting] = useState<SecurityItem | null>(null);
  const [note, setNote] = useState("");
  const [busy, setBusy] = useState<string | null>(null);

  const owner = data.owner;
  // Red first: a database open to everyone before a reboot that can wait.
  const open = data.checks
    .filter((item) => item.state === "issue" && !item.accepted)
    .sort((a, b) => Number(b.tone === "danger") - Number(a.tone === "danger"));
  const accepted = data.checks.filter((item) => item.state === "issue" && item.accepted);
  const rest = data.checks.filter((item) => item.state !== "issue");
  const counts = data.counts;
  const key = (item: SecurityItem) => `${item.check}|${item.subject}`;

  async function send(path: string, init: RequestInit): Promise<{ ok: boolean; body: Record<string, unknown> }> {
    try {
      const res = await fetch(apiFor(path), init);
      const body = (await res.json().catch(() => ({}))) as Record<string, unknown>;
      return { ok: res.ok, body };
    } catch {
      toast.error(MSG.unreachable);
      return { ok: false, body: {} };
    }
  }

  async function applyFix(item: SecurityItem): Promise<boolean> {
    if (!item.fix) return true;
    const { ok, body } = await send("/api/security/fix", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ fix: item.fix.id }),
    });
    if (!ok) {
      if (typeof body.error === "string") toast.error(body.error);
      return false;
    }
    toast.success(typeof body.message === "string" ? body.message : "Fatto");
    onCheckStarted();
    await onChanged();
    return true;
  }

  async function accept(item: SecurityItem): Promise<boolean> {
    const { ok, body } = await send("/api/security/acks", {
      method: "PUT",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ check: item.check, subject: item.subject, note: note.trim() || null }),
    });
    if (!ok) {
      if (typeof body.error === "string") toast.error(body.error);
      return false;
    }
    toast.success("Rischio accettato: non conta più tra le cose da sistemare");
    await onChanged();
    return true;
  }

  async function revoke(item: SecurityItem) {
    if (!item.accepted) return;
    setBusy(key(item));
    const { ok, body } = await send(`/api/security/acks/${item.accepted.id}`, { method: "DELETE" });
    setBusy(null);
    if (!ok) {
      if (typeof body.error === "string") toast.error(body.error);
      return;
    }
    toast.success("Di nuovo tra le cose da sistemare");
    await onChanged();
  }

  if (data.applicable === false) {
    return (
      <Hint tone={data.containerised ? "warn" : "info"}>
        {data.containerised
          ? "Il pannello gira in un container: questi controlli guarderebbero il container, non il server."
          : "Il controllo di sicurezza guarda i server Linux: su questo sistema non c'è niente da controllare."}
      </Hint>
    );
  }

  if (!data.checkedAt || !counts) {
    return (
      <Panel padding="flush">
        <EmptyState
          className="py-10"
          icon="solar:shield-check-linear"
          title={data.running ? "Primo controllo in corso…" : "Ancora nessun controllo"}
          description={
            data.running
              ? "Il pannello sta guardando SSH, firewall, porte e aggiornamenti. Ci vuole qualche secondo."
              : data.scheduled
                ? "Il primo parte da solo pochi minuti dopo l'avvio del pannello, poi ogni 6 ore. Con «Ricontrolla» parte adesso."
                : "Premi «Ricontrolla» per il primo."
          }
        />
      </Panel>
    );
  }

  const row = (item: SecurityItem) => (
    <SecurityRow
      key={key(item)}
      item={item}
      owner={owner}
      busy={busy === key(item)}
      hrefFor={hrefFor}
      onFix={() => setConfirming(item)}
      onAccept={() => {
        setNote("");
        setAccepting(item);
      }}
      onRevoke={() => void revoke(item)}
    />
  );

  return (
    <div className="space-y-4">
      {data.root === false && (
        <Hint tone="warn">Il pannello non gira da root: alcune verifiche sono parziali e le correzioni sono comandi da incollare.</Hint>
      )}
      {data.lastError && <Hint tone="warn">L&apos;ultimo controllo non è riuscito: {data.lastError}</Hint>}

      <div className="grid grid-cols-2 gap-3 lg:grid-cols-3">
        <StatTile
          label="Controlli"
          icon="solar:list-check-linear"
          value={String(counts.checks)}
          hint={counts.unverifiable > 0 ? `${counts.unverifiable} non verificabili` : "tutti verificati"}
        />
        <StatTile
          label="Da sistemare"
          icon="solar:danger-triangle-linear"
          value={String(counts.toFix)}
          hint={counts.toFix === 0 ? "niente da fare" : "vedi sotto"}
        />
        <StatTile
          label="Ultimo controllo"
          icon="solar:clock-circle-linear"
          value={formatRelative(data.checkedAt)}
          hint={data.running ? "controllo in corso…" : data.scheduled ? "poi ogni 6 ore" : "solo a mano"}
        />
      </div>

      {open.length > 0 ? (
        <Panel>
          <PanelHeader
            title="Da sistemare"
            description={owner ? "Ognuno ha accanto il modo per sistemarlo, o puoi accettare il rischio." : "Le correzioni le fa il proprietario del pannello."}
          />
          <ul className="divide-border mt-2 divide-y">{open.map(row)}</ul>
        </Panel>
      ) : (
        <Hint tone="tip" title="Niente da sistemare">
          {counts.unverifiable > 0
            ? "Quello che il pannello può vedere è in ordine. Le voci non verificabili sono qui sotto."
            : "Tutto quello che il pannello controlla è in ordine."}
        </Hint>
      )}

      {accepted.length > 0 && (
        <Panel>
          <PanelHeader title="Accettati" description="Rischi voluti: restano qui, ma non contano più e non mandano avvisi." />
          <ul className="divide-border mt-2 divide-y">{accepted.map(row)}</ul>
        </Panel>
      )}

      <Panel>
        <PanelHeader title="Il resto dei controlli" />
        <ul className="divide-border mt-2 divide-y">{rest.map(row)}</ul>
      </Panel>

      <ConfirmDialog
        isOpen={confirming !== null}
        onOpenChange={(isOpen) => !isOpen && setConfirming(null)}
        title={confirming?.fix ? `${confirming.fix.label}: ${confirming.title.toLowerCase()}` : ""}
        description={confirming?.fix?.confirm}
        confirmLabel={confirming?.fix?.label ?? "Conferma"}
        onConfirm={() => (confirming ? applyFix(confirming) : true)}
      />
      <FormDialog
        isOpen={accepting !== null}
        onOpenChange={(isOpen) => !isOpen && setAccepting(null)}
        title="Accetta il rischio"
        description={
          <>
            <span className="text-foreground">{accepting?.text}</span> Esce dal conto delle cose da sistemare e resta visibile in «Accettati».
            Puoi tornare indietro quando vuoi.
          </>
        }
        submitLabel="Accetta il rischio"
        onSubmit={() => (accepting ? accept(accepting) : true)}
      >
        <TextField value={note} onChange={setNote}>
          <Label>Perché va bene così (facoltativo)</Label>
          <TextArea rows={3} maxLength={ACK_NOTE_MAX} placeholder="Es. «La porta 9000 è il mio MinIO, raggiungibile solo dalla VPN»" />
        </TextField>
      </FormDialog>
    </div>
  );
}

/** One item: verdict, why, the actions; the proof and the commands in «Avanzate». */
function SecurityRow({
  item,
  owner,
  busy,
  hrefFor,
  onFix,
  onAccept,
  onRevoke,
}: {
  item: SecurityItem;
  owner: boolean;
  busy: boolean;
  hrefFor: (href: string) => string;
  onFix: () => void;
  onAccept: () => void;
  onRevoke: () => void;
}) {
  const tone = TONE_ICON[item.tone];
  const issue = item.state === "issue";
  const advanced = item.evidence.length > 0 || item.commands !== null;
  const summary = [item.commands ? "comandi da incollare" : null, item.evidence.length > 0 ? "prove" : null].filter(Boolean).join(", ");
  const acceptedBy = item.accepted ? [item.accepted.by ? `da ${item.accepted.by}` : null, formatRelative(item.accepted.at)].filter(Boolean).join(" ") : "";

  return (
    <li className="flex items-start gap-3 py-3">
      <Icon icon={tone.icon} width={16} className={cn("mt-0.5 shrink-0", tone.className)} aria-hidden />
      <div className="min-w-0 flex-1">
        {/* The text keeps at least 14rem before the actions move under it: on
            a phone they used to squeeze it to a word per line. */}
        <div className="flex flex-wrap items-start justify-between gap-x-3 gap-y-2">
          <div className="min-w-0 flex-[1_1_14rem]">
            <p className="text-foreground text-sm">{item.title}</p>
            <p className="text-muted mt-0.5 text-xs break-words">{item.text}</p>
            {item.why && <p className="text-muted mt-0.5 text-xs break-words">{item.why}</p>}
            {item.accepted && (
              <p className="text-muted mt-1 text-xs break-words">
                Accettato {acceptedBy}
                {item.accepted.note ? `: «${item.accepted.note}»` : "."}
              </p>
            )}
            {issue && !owner && !item.accepted && <p className="text-muted mt-1 text-xs">Chiedi al proprietario del pannello.</p>}
          </div>
          <div className="flex shrink-0 flex-wrap items-center gap-2">
            {owner && issue && !item.accepted && item.fix && (
              <Button size="sm" variant="secondary" onPress={onFix}>
                {item.fix.label}
              </Button>
            )}
            {issue && item.href && (
              <Link href={hrefFor(item.href)} className="touch-target text-muted hover:text-foreground text-xs underline">
                {item.hrefLabel ?? "Vai"}
              </Link>
            )}
            {owner && issue && !item.accepted && (
              <Button size="sm" variant="ghost" onPress={onAccept}>
                Accetta il rischio
              </Button>
            )}
            {owner && item.accepted && (
              <Button size="sm" variant="ghost" isPending={busy} onPress={onRevoke}>
                Non accettare più
              </Button>
            )}
          </div>
        </div>
        {advanced && (
          <Advanced className="mt-2" summary={summary}>
            {item.commands && (
              <div className="space-y-2">
                {item.commands.warning && <Hint tone="warn">{item.commands.warning}</Hint>}
                <CommandBlock commands={item.commands.lines} />
              </div>
            )}
            {item.evidence.length > 0 && (
              <ul className="text-muted text-meta space-y-0.5 font-mono break-all">
                {item.evidence.map((line, index) => (
                  <li key={`${index}:${line}`}>{line}</li>
                ))}
              </ul>
            )}
          </Advanced>
        )}
      </div>
    </li>
  );
}
