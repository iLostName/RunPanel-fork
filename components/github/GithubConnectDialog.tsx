"use client";

import { useState } from "react";
import { Input, Label, TextField } from "@heroui/react";
import { Icon } from "@iconify/react";
import { toast } from "@/lib/toast";
import { FormDialog } from "@/components/ui/FormDialog";
import { FieldHint } from "@/components/ui/Hint";
import { Technical } from "@/components/ui/Technical";
import { useNodeApi } from "@/lib/hooks/useNode";
import type { GithubAccountSummary } from "@/lib/github-accounts";

/**
 * GitHub's "new token" page with the one scope the panel needs already ticked.
 *
 * `repo` covers reading private repositories and managing their webhooks,
 * which is what auto-deploy registers. The description names the token so it
 * can be found and revoked later.
 */
const NEW_TOKEN_URL = "https://github.com/settings/tokens/new?scopes=repo&description=RunPanel";

/**
 * Connect a GitHub account without leaving the page that needed it — the
 * first one, another one, or the same one again with a new token
 * (`POST /api/github/accounts`, which asks GitHub whose token it is).
 *
 * GitHub makes a token for whoever is signed in on github.com, so the steps
 * say so when an account is already connected: a second account means
 * switching account there first.
 */
export function GithubConnectDialog({
  isOpen,
  onOpenChange,
  onConnected,
  another = false,
  renew = null,
}: {
  isOpen: boolean;
  onOpenChange: (open: boolean) => void;
  onConnected: (account: GithubAccountSummary) => void;
  /** An account is already connected: this adds another one. */
  another?: boolean;
  /** The login whose token is being renewed. */
  renew?: string | null;
}) {
  const api = useNodeApi();
  const [token, setToken] = useState("");

  async function save() {
    const res = await fetch(api("/api/github/accounts"), {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ token: token.trim() }),
    });
    const body = await res.json().catch(() => ({}));
    if (!res.ok) {
      toast.error(body.error ?? "Collegamento non riuscito");
      return false;
    }
    const account = body.account as GithubAccountSummary;
    toast.success(body.replaced ? `Token di @${account.login} aggiornato` : `@${account.login} collegato`);
    setToken("");
    onConnected(account);
  }

  const title = renew ? `Nuovo token per @${renew}` : another ? "Aggiungi un account GitHub" : "Collega GitHub";

  return (
    <FormDialog
      isOpen={isOpen}
      onOpenChange={onOpenChange}
      title={title}
      description={
        renew
          ? "Il nuovo token prende il posto del vecchio: i progetti continuano a usare questo account."
          : "Serve per scegliere i repository da un elenco, usare quelli privati e aggiornare l'app a ogni push."
      }
      submitLabel={renew ? "Aggiorna" : "Collega"}
      isSubmitDisabled={!token.trim()}
      onSubmit={save}
    >
      <ol className="text-foreground space-y-2 text-sm">
        {(another || renew) && (
          <li className="flex gap-2">
            <span className="text-muted font-mono">0.</span>
            <span>
              {renew ? (
                <>
                  Su github.com entra come <strong>@{renew}</strong>.
                </>
              ) : (
                <>Su github.com entra con l&apos;altro account: GitHub crea il token per chi è collegato lì.</>
              )}
            </span>
          </li>
        )}
        <li className="flex gap-2">
          <span className="text-muted font-mono">1.</span>
          <span>
            Apri la{" "}
            <a href={NEW_TOKEN_URL} target="_blank" rel="noreferrer" className="text-accent inline-flex items-center gap-1 hover:underline">
              pagina dei token di GitHub
              <Icon icon="solar:arrow-right-up-linear" width={14} aria-hidden />
            </a>
            : il permesso giusto è già selezionato.
          </span>
        </li>
        <li className="flex gap-2">
          <span className="text-muted font-mono">2.</span>
          <span>Scegli una scadenza, premi «Generate token» e copia il codice che inizia con ghp_.</span>
        </li>
        <li className="flex gap-2">
          <span className="text-muted font-mono">3.</span>
          <span>Incollalo qui sotto: il pannello chiede a GitHub di chi è.</span>
        </li>
      </ol>

      <div>
        <TextField type="password" value={token} onChange={setToken} autoFocus>
          <Label>Token</Label>
          <Input placeholder="ghp_…" className="font-mono text-sm" autoComplete="off" />
        </TextField>
        <FieldHint>
          Viene salvato cifrato e usato solo per parlare con GitHub.
          <Technical> Token classico con lo scope repo; vale anche un fine-grained token con accesso in lettura ai contenuti e in scrittura ai webhook.</Technical>
        </FieldHint>
      </div>
    </FormDialog>
  );
}
