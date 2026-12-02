"use client";

import { useEffect, useState } from "react";
import { useSearchParams } from "next/navigation";
import { ConfirmDialog } from "@/components/ui/ConfirmDialog";
import { toast } from "@/lib/toast";
import { MSG } from "@/lib/copy";
import { confirmQuestion } from "@/lib/notify-actions";

interface ActionInfo {
  kind: "restart" | "rollback" | "deploy" | "ci-deploy";
  project: { id: string; name: string };
  commit: { sha: string; short: string; subject: string | null } | null;
  usable: boolean;
  used: boolean;
  expired: boolean;
}

const TITLES: Record<ActionInfo["kind"], (info: ActionInfo) => string> = {
  rollback: (info) => (info.commit ? `Tornare a ${info.commit.short}?` : "Tornare alla versione precedente?"),
  "ci-deploy": () => "Deploy anche con la CI rossa?",
  deploy: (info) => `Deploy di ${info.project.name}?`,
  restart: (info) => `Riavviare ${info.project.name}?`,
};

const CONFIRM_LABELS: Record<ActionInfo["kind"], string> = {
  rollback: "Sì, torna indietro",
  "ci-deploy": "Sì, fai il deploy",
  deploy: "Sì, fai il deploy",
  restart: "Sì, riavvia",
};

/** The token leaves the address the way `useUrlTab` writes it: no navigation, the other params kept. */
function dropToken(): void {
  const next = new URLSearchParams(window.location.search);
  next.delete("action");
  const query = next.toString();
  window.history.replaceState(null, "", `${window.location.pathname}${query ? `?${query}` : ""}${window.location.hash}`);
}

/**
 * The confirmation a button of a push opens: «Rollback» and «Deploy
 * comunque» land on the project's page with `?action=<token>`, and the
 * question is asked here, with the commit and what it costs, before anything
 * happens. The token is read from the server that sent the push — this one —
 * and works once.
 */
export function NotifyActionDialog({ onStarted }: { onStarted?: () => void }) {
  const token = useSearchParams()?.get("action") ?? null;
  const [info, setInfo] = useState<ActionInfo | null>(null);

  const forget = () => {
    setInfo(null);
    dropToken();
  };

  useEffect(() => {
    if (!token) return;
    const controller = new AbortController();
    void (async () => {
      try {
        const res = await fetch(`/api/notifications/actions/${encodeURIComponent(token)}`, { signal: controller.signal, cache: "no-store" });
        const body = (await res.json().catch(() => ({}))) as Partial<ActionInfo> & { error?: string };
        if (!res.ok) {
          toast.error(body.error ?? "Questo bottone non vale più");
          dropToken();
          return;
        }
        if (!body.usable) {
          toast.warning(body.used ? "Questo bottone è già stato usato" : "Questo bottone è scaduto", {
            description: "Puoi sempre scegliere la versione dalla scheda Deploy.",
          });
          dropToken();
          return;
        }
        setInfo(body as ActionInfo);
      } catch (err) {
        if (err instanceof DOMException && err.name === "AbortError") return;
        toast.error(MSG.unreachable);
      }
    })();
    return () => controller.abort();
  }, [token]);

  async function confirm(): Promise<boolean> {
    if (!token) return true;
    const res = await fetch(`/api/notifications/actions/${encodeURIComponent(token)}`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: "{}",
    });
    const body = (await res.json().catch(() => ({}))) as { error?: string; message?: string };
    if (!res.ok) {
      toast.error(body.error ?? "Azione non riuscita");
      forget();
      return true;
    }
    toast.success(body.message ?? "Deploy avviato");
    forget();
    onStarted?.();
    return true;
  }

  if (!info) return null;
  return (
    <ConfirmDialog
      isOpen
      onOpenChange={(open) => !open && forget()}
      title={TITLES[info.kind](info)}
      description={confirmQuestion(info.kind, { name: info.project.name, sha: info.commit?.sha, subject: info.commit?.subject })}
      confirmLabel={CONFIRM_LABELS[info.kind]}
      onConfirm={confirm}
    />
  );
}
