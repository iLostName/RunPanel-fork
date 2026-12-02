"use client";

import { useState } from "react";
import { Button } from "@heroui/react";
import { Icon } from "@iconify/react";
import { Section } from "@/components/ui/Section";
import { FieldHint } from "@/components/ui/Hint";
import { QrCode } from "@/components/ui/QrCode";
import { Technical } from "@/components/ui/Technical";
import { ConfirmDialog } from "@/components/ui/ConfirmDialog";
import { useResource } from "@/lib/hooks/useResource";
import { formatRelative } from "@/lib/format";
import { MSG } from "@/lib/copy";
import { toast } from "@/lib/toast";

interface TelegramState {
  available: boolean;
  botUsername: string | null;
  link: { username: string | null; telegramId: string; linkedAt: string; lastUsedAt: string | null } | null;
}

/**
 * Account › Telegram: this account and the server's Telegram bot.
 *
 * «Collega» makes a link to the bot, valid ten minutes, as a link and a QR
 * code; pressing Avvia in Telegram links the account, and the page notices by
 * itself. Linked, the bot answers /stato, /log, /deploy and /riavvia and the
 * buttons under alerts, always with this account's permissions. Of the panel
 * serving the page: each server has its own bot.
 *
 * Shown only where a bot listens, or while the account is still linked to
 * one — the commands switched off since — so the link can be taken away.
 */
export function TelegramLinkSection() {
  const [pending, setPending] = useState<{ url: string; expiresAt: string } | null>(null);
  const [busy, setBusy] = useState(false);
  const [unlinking, setUnlinking] = useState(false);
  const [linkedSeen, setLinkedSeen] = useState(false);
  // While a link waits for Avvia, the page asks every three seconds whether it happened.
  const state = useResource<TelegramState>("/api/account/telegram", { intervalMs: pending && !linkedSeen ? 3_000 : 0 });
  const data = state.data;
  const linked = data?.link ?? null;
  if (Boolean(linked) !== linkedSeen) setLinkedSeen(Boolean(linked));
  const waiting = pending !== null && !linked;

  async function link() {
    setBusy(true);
    try {
      const res = await fetch("/api/account/telegram", { method: "POST" });
      const body = (await res.json().catch(() => ({}))) as { url?: string; expiresAt?: string; error?: string };
      if (!res.ok || !body.url || !body.expiresAt) {
        toast.error(body.error ?? "Link non creato");
        return;
      }
      const next = { url: body.url, expiresAt: body.expiresAt };
      setPending(next);
      // Ten minutes on, the link is no good: back to «Collega».
      window.setTimeout(() => setPending((shown) => (shown === next ? null : shown)), Math.max(0, Date.parse(next.expiresAt) - Date.now()));
    } catch {
      toast.error(MSG.unreachable);
    } finally {
      setBusy(false);
    }
  }

  async function unlink(): Promise<boolean> {
    try {
      const res = await fetch("/api/account/telegram", { method: "DELETE" });
      const body = (await res.json().catch(() => ({}))) as { error?: string };
      if (!res.ok) {
        toast.error(body.error ?? "Non scollegato");
        return false;
      }
      toast.success("Scollegato: il bot non fa più niente per te");
      setPending(null);
      await state.refresh();
      return true;
    } catch {
      toast.error(MSG.unreachable);
      return false;
    }
  }

  // Nothing to show where no bot listens, unless a link is left to take away.
  if (!data || (!data.available && !linked)) return null;
  const name = linked ? (linked.username ? `@${linked.username}` : "un account senza nome utente") : null;

  return (
    <Section title="Telegram" summary={name ? `Collegato come ${name}` : "Non collegato"}>
      {linked ? (
        <div className="space-y-3">
          <p className="text-foreground text-sm">
            Collegato come <strong>{name}</strong>
            {linked.lastUsedAt ? <span className="text-muted"> · usato {formatRelative(linked.lastUsedAt)}</span> : null}
          </p>
          <FieldHint>
            {data.available ? (
              <>
                Scrivi al bot{data.botUsername ? ` @${data.botUsername}` : ""} /stato, /log, /deploy o /riavvia, e usa i bottoni sotto
                gli avvisi. Puoi fare dal bot solo quello che puoi fare nel pannello.
              </>
            ) : (
              "Su questo server il bot ora non ascolta: i comandi tornano quando chi gestisce le notifiche riaccende «Comandi e bottoni». Intanto puoi scollegarti."
            )}
          </FieldHint>
          <FieldHint>
            Il collegamento si scioglie da solo quando cambi o reimposti la password, esci da tutti gli altri dispositivi, o attivi o
            disattivi la verifica in due passaggi.
          </FieldHint>
          <Technical>
            <p className="text-muted font-mono text-xs">id Telegram {linked.telegramId}</p>
          </Technical>
          <Button variant="secondary" size="sm" onPress={() => setUnlinking(true)}>
            Scollega
          </Button>
        </div>
      ) : waiting && pending ? (
        <div className="space-y-3">
          <p className="text-foreground text-sm">Apri il link su Telegram e premi Avvia. Il link vale 10 minuti.</p>
          <div className="flex flex-wrap items-center gap-4">
            <QrCode value={pending.url} size={168} label="QR code per collegare Telegram" />
            <div className="space-y-2">
              <Button variant="primary" size="sm" onPress={() => window.open(pending.url, "_blank", "noopener,noreferrer")}>
                <Icon icon="solar:plain-linear" width={15} aria-hidden />
                Apri Telegram
              </Button>
              <p className="text-muted text-xs">In attesa che premi Avvia…</p>
            </div>
          </div>
          <Button variant="ghost" size="sm" onPress={() => setPending(null)}>
            Annulla
          </Button>
        </div>
      ) : (
        <div className="space-y-3">
          <FieldHint>
            Collega il tuo account Telegram al bot{data.botUsername ? ` @${data.botUsername}` : ""}: potrai chiedergli lo stato dei progetti,
            le ultime righe di un log, un deploy o un riavvio, e usare i bottoni sotto gli avvisi. Il bot risponde solo in privato.
          </FieldHint>
          <Button variant="primary" size="sm" isPending={busy} onPress={() => void link()}>
            Collega
          </Button>
        </div>
      )}

      <ConfirmDialog
        isOpen={unlinking}
        onOpenChange={setUnlinking}
        title="Scollegare Telegram?"
        description="Il bot non ti riconoscerà più: per usarlo di nuovo dovrai collegarti da qui."
        confirmLabel="Scollega"
        onConfirm={unlink}
      />
    </Section>
  );
}
