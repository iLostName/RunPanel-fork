"use client";

import { useCallback, useEffect, useState } from "react";
import { Button, Input, Label, SearchField } from "@heroui/react";
import { Icon } from "@iconify/react";
import { toast } from "@/lib/toast";
import { PageHeader } from "@/components/ui/PageHeader";
import { Panel, PanelHeader } from "@/components/ui/Panel";
import { EmptyState } from "@/components/ui/EmptyState";
import { Badge } from "@/components/ui/Badge";
import { ConfirmDialog } from "@/components/ui/ConfirmDialog";
import { Hint } from "@/components/ui/Hint";
import { LoadError } from "@/components/ui/LoadError";
import { RowMenu } from "@/components/ui/ListRow";
import { SelectField } from "@/components/ui/SelectField";
import { SkeletonBlock } from "@/components/ui/Skeletons";
import { GithubConnectDialog } from "@/components/github/GithubConnectDialog";
import { formatRelative } from "@/lib/format";
import { useNodeApi } from "@/lib/hooks/useNode";
import type { GithubAccountSummary } from "@/lib/github-accounts";

/**
 * The connected GitHub accounts, and the repositories they can see.
 *
 * Several accounts: a personal one and a work one, or the account of an
 * organisation. Each project goes through one of them — the one chosen in its
 * settings, else the account whose login owns the repository, else the
 * default (services/github-accounts.ts) — so a repository of any of them can
 * be deployed, private or not.
 */

interface Account extends GithubAccountSummary {
  /** Projects on this server that chose it. */
  projects: number;
}

interface AccountsResponse {
  accounts: Account[];
  legacy: null | "invalid" | "unreachable";
}

interface Repo {
  id: number;
  name: string;
  full_name: string;
  html_url: string;
  description: string | null;
  language: string | null;
  default_branch: string;
  private: boolean;
  updated_at: string;
  account: { id: string; login: string };
}

function Avatar({ account }: { account: Pick<Account, "login" | "avatarUrl"> }) {
  return account.avatarUrl ? (
    // eslint-disable-next-line @next/next/no-img-element -- a 40px avatar from GitHub's own CDN: nothing for the optimiser to do
    <img
      src={`${account.avatarUrl}${account.avatarUrl.includes("?") ? "&" : "?"}s=80`}
      alt=""
      width={40}
      height={40}
      referrerPolicy="no-referrer"
      className="border-border size-10 shrink-0 rounded-full border"
    />
  ) : (
    <span className="bg-surface-secondary text-muted flex size-10 shrink-0 items-center justify-center rounded-full text-sm font-medium" aria-hidden>
      {account.login.slice(0, 1).toUpperCase()}
    </span>
  );
}

export default function GitHubPage() {
  const api = useNodeApi();
  const [data, setData] = useState<AccountsResponse | null>(null);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [attempt, setAttempt] = useState(0);

  const [connect, setConnect] = useState<{ open: boolean; renew: string | null }>({ open: false, renew: null });
  const [removing, setRemoving] = useState<Account | null>(null);
  const [forgetLegacy, setForgetLegacy] = useState(false);

  const [repos, setRepos] = useState<Repo[]>([]);
  const [repoErrors, setRepoErrors] = useState<{ account: string | null; error: string }[]>([]);
  const [loadingRepos, setLoadingRepos] = useState(false);
  const [search, setSearch] = useState("");
  const [accountFilter, setAccountFilter] = useState("");

  const loadRepos = useCallback(async () => {
    setLoadingRepos(true);
    try {
      const res = await fetch(api("/api/github/repos"));
      const body = await res.json().catch(() => ({}));
      setRepos(Array.isArray(body.repos) ? body.repos : []);
      setRepoErrors(Array.isArray(body.errors) ? body.errors : []);
      if (!res.ok && body.error) toast.error(body.error);
    } catch {
      toast.error("Impossibile leggere i repository");
    } finally {
      setLoadingRepos(false);
    }
  }, [api]);

  // Read again after every change: the default, the counts and the legacy
  // token all move together, and the server is the one that knows.
  const reload = () => setAttempt((n) => n + 1);

  useEffect(() => {
    const controller = new AbortController();
    fetch(api("/api/github/accounts"), { signal: controller.signal })
      .then(async (res) => {
        const body = await res.json().catch(() => ({}));
        if (!res.ok) throw new Error(body.error || `Errore ${res.status}`);
        return body as AccountsResponse;
      })
      .then((body) => {
        setLoadError(null);
        setData(body);
        if (body.accounts.length > 0 || body.legacy) void loadRepos();
        else setRepos([]);
      })
      .catch((err: unknown) => {
        if (controller.signal.aborted) return;
        setLoadError(err instanceof Error ? err.message : "Lettura non riuscita");
      });
    return () => controller.abort();
  }, [api, loadRepos, attempt]);

  async function makeDefault(account: Account) {
    const res = await fetch(api(`/api/github/accounts/${encodeURIComponent(account.id)}`), {
      method: "PATCH",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ default: true }),
    });
    const body = await res.json().catch(() => ({}));
    if (!res.ok) {
      toast.error(body.error ?? "Non riuscito");
      return;
    }
    toast.success(`@${account.login} è l'account predefinito`);
    reload();
  }

  async function remove(account: Account) {
    const res = await fetch(api(`/api/github/accounts/${encodeURIComponent(account.id)}`), { method: "DELETE" });
    const body = await res.json().catch(() => ({}));
    if (!res.ok) {
      toast.error(body.error ?? "Scollegamento non riuscito");
      return false;
    }
    toast.success(`@${account.login} scollegato`);
    reload();
  }

  async function dropLegacy() {
    const res = await fetch(api("/api/github/accounts/legacy"), { method: "DELETE" });
    if (!res.ok) {
      const body = await res.json().catch(() => ({}));
      toast.error(body.error ?? "Non riuscito");
      return false;
    }
    toast.success("Vecchio token rimosso");
    reload();
  }

  const accounts = data?.accounts ?? [];
  const many = accounts.length > 1;
  const needle = search.trim().toLowerCase();
  const filtered = repos.filter(
    (r) =>
      (!needle || r.name.toLowerCase().includes(needle) || r.full_name.toLowerCase().includes(needle)) &&
      (!accountFilter || r.account.id === accountFilter)
  );

  return (
    <>
      <PageHeader
        title="GitHub"
        description="Gli account con cui il pannello legge i repository, anche privati"
        actions={
          accounts.length > 0 ? (
            <Button variant="secondary" size="sm" onPress={() => setConnect({ open: true, renew: null })}>
              <Icon icon="solar:user-plus-linear" width={16} aria-hidden />
              Aggiungi account
            </Button>
          ) : undefined
        }
      />

      <div className="max-w-3xl space-y-4">
        {loadError ? (
          <LoadError what="gli account GitHub" error={loadError} onRetry={() => setAttempt((n) => n + 1)} />
        ) : !data ? (
          <SkeletonBlock className="h-32" />
        ) : (
          <>
            {data.legacy && (
              <Hint tone="warn" title={data.legacy === "invalid" ? "Il token salvato in precedenza non funziona più" : "Non riesco a verificare il token salvato in precedenza"}>
                <p>
                  {data.legacy === "invalid"
                    ? "GitHub non lo accetta: forse è scaduto o è stato revocato. I progetti che lo usavano non riescono più a leggere i repository privati. Collega di nuovo l'account con un token nuovo."
                    : "GitHub non ha risposto. Finché non torna, i progetti continuano a usarlo come prima."}
                </p>
                {data.legacy === "invalid" && (
                  <Button variant="secondary" size="sm" className="mt-3" onPress={() => setForgetLegacy(true)}>
                    Rimuovi il vecchio token
                  </Button>
                )}
              </Hint>
            )}

            {accounts.length === 0 && !data.legacy ? (
              <Panel>
                <EmptyState
                  icon="solar:code-linear"
                  title="Nessun account GitHub collegato"
                  description="Collegane uno per scegliere i repository da un elenco, usare quelli privati e aggiornare le app a ogni push. Puoi collegarne più di uno: personale, di lavoro, di un'organizzazione."
                  action={
                    <Button variant="primary" onPress={() => setConnect({ open: true, renew: null })}>
                      <Icon icon="solar:link-round-linear" width={16} aria-hidden />
                      Collega GitHub
                    </Button>
                  }
                />
              </Panel>
            ) : (
              accounts.length > 0 && (
                <Panel padding="flush">
                  <div className="p-4 pb-2 sm:p-5 sm:pb-2">
                    <PanelHeader
                      title={many ? `${accounts.length} account collegati` : "Account collegato"}
                      description={
                        many
                          ? "Ogni progetto usa quello scelto nelle sue impostazioni; in automatico, quello che possiede il repository, altrimenti il predefinito."
                          : "I token sono cifrati a riposo e non lasciano mai il pannello."
                      }
                    />
                  </div>
                  <ul className="divide-border divide-y">
                    {accounts.map((account) => (
                      <li key={account.id} className="flex items-center gap-3 px-4 py-3 sm:px-5">
                        <Avatar account={account} />
                        <div className="min-w-0 flex-1">
                          <div className="flex flex-wrap items-center gap-1.5">
                            <a
                              href={`https://github.com/${account.login}`}
                              target="_blank"
                              rel="noreferrer"
                              className="text-foreground truncate text-sm font-medium hover:underline"
                            >
                              @{account.login}
                            </a>
                            {account.isDefault && many && <Badge tone="accent">Predefinito</Badge>}
                            {account.scopes === null ? (
                              <Badge>fine-grained</Badge>
                            ) : account.scopes.includes("repo") ? (
                              <Badge mono>repo</Badge>
                            ) : null}
                          </div>
                          <p className="text-muted truncate text-xs">
                            {[account.name, account.projects > 0 ? `${account.projects} ${account.projects === 1 ? "progetto lo usa" : "progetti lo usano"}` : null, `aggiunto ${formatRelative(account.createdAt)}`]
                              .filter(Boolean)
                              .join(" · ")}
                          </p>
                          {account.warnings.map((w) => (
                            <p key={w} className="text-warning mt-0.5 text-xs">
                              {w}
                            </p>
                          ))}
                        </div>
                        <RowMenu
                          label={`Azioni per @${account.login}`}
                          actions={[
                            ...(many && !account.isDefault
                              ? [{ id: "default", label: "Rendi predefinito", icon: "solar:star-linear", onAction: () => void makeDefault(account) }]
                              : []),
                            { id: "renew", label: "Aggiorna il token", icon: "solar:refresh-linear", onAction: () => setConnect({ open: true, renew: account.login }) },
                            { id: "remove", label: "Scollega", icon: "solar:link-broken-linear", danger: true, onAction: () => setRemoving(account) },
                          ]}
                        />
                      </li>
                    ))}
                  </ul>
                </Panel>
              )
            )}

            {(accounts.length > 0 || data.legacy) && (
              <Panel padding="flush">
                <div className="flex flex-wrap items-center gap-3 p-4 sm:p-5">
                  <div className="min-w-0 flex-1">
                    <SearchField value={search} onChange={setSearch} aria-label="Cerca fra i repository">
                      <Label className="sr-only">Cerca</Label>
                      <Input placeholder="Cerca un repository" className="text-sm" />
                    </SearchField>
                  </div>
                  {many && (
                    <SelectField
                      ariaLabel="Account GitHub"
                      value={accountFilter}
                      onChange={setAccountFilter}
                      options={[{ value: "", label: "Tutti gli account" }, ...accounts.map((a) => ({ value: a.id, label: `@${a.login}` }))]}
                      className="w-auto min-w-[160px]"
                    />
                  )}
                  <Button
                    variant="ghost"
                    size="sm"
                    isIconOnly
                    aria-label="Ricarica l'elenco"
                    isDisabled={loadingRepos}
                    onPress={() => void loadRepos()}
                  >
                    <Icon icon="solar:refresh-linear" width={16} aria-hidden />
                  </Button>
                </div>

                {repoErrors.length > 0 && (
                  <p className="text-warning px-4 pb-2 text-xs sm:px-5" role="status">
                    {repoErrors.map((e) => (e.account ? `@${e.account}: ${e.error}` : e.error)).join(" · ")}
                  </p>
                )}

                {loadingRepos ? (
                  <div className="space-y-2">
                    <SkeletonBlock className="h-12" />
                    <SkeletonBlock className="h-12" />
                    <SkeletonBlock className="h-12" />
                  </div>
                ) : filtered.length === 0 ? (
                  <EmptyState
                    icon="solar:code-linear"
                    title={needle || accountFilter ? "Nessuna corrispondenza" : "Nessun repository"}
                    description={
                      needle || accountFilter
                        ? "Nessun repository corrisponde alla ricerca."
                        : "I token non vedono nessun repository. Serve lo scope repo."
                    }
                  />
                ) : (
                  <ul className="divide-border divide-y">
                    {filtered.map((repo) => (
                      <li key={repo.id} className="flex items-center justify-between gap-3 px-4 py-2.5 sm:px-5">
                        <div className="min-w-0">
                          <div className="flex items-center gap-2">
                            <span className="text-foreground truncate text-sm">{repo.full_name}</span>
                            {repo.private && (
                              <span className="bg-surface-secondary text-muted text-meta rounded px-1.5 py-0.5">privato</span>
                            )}
                            {repo.language && <span className="text-muted text-meta max-sm:hidden">{repo.language}</span>}
                          </div>
                          {repo.description && <p className="text-muted mt-0.5 truncate text-xs">{repo.description}</p>}
                        </div>
                        <div className="text-muted text-meta shrink-0 text-right">
                          {many && repo.account.login ? <p className="font-mono">@{repo.account.login}</p> : <p className="font-mono">{repo.default_branch}</p>}
                          <p>{formatRelative(repo.updated_at)}</p>
                        </div>
                      </li>
                    ))}
                  </ul>
                )}
              </Panel>
            )}
          </>
        )}
      </div>

      <GithubConnectDialog
        isOpen={connect.open}
        onOpenChange={(open) => setConnect((c) => ({ ...c, open }))}
        another={accounts.length > 0}
        renew={connect.renew}
        onConnected={() => {
          setConnect({ open: false, renew: null });
          reload();
        }}
      />

      <ConfirmDialog
        isOpen={removing !== null}
        onOpenChange={(open) => !open && setRemoving(null)}
        title={removing ? `Scollegare @${removing.login}?` : "Scollegare l'account?"}
        description={
          removing
            ? `Il token viene cancellato dal pannello.${removing.projects > 0 ? ` ${removing.projects === 1 ? "Il progetto che lo usava passa" : `I ${removing.projects} progetti che lo usavano passano`} in automatico: se nessun altro account vede il repository, i deploy dei repository privati falliranno.` : ""}${removing.isDefault && many ? " Un altro account diventa il predefinito." : ""}`
            : undefined
        }
        confirmLabel="Scollega"
        destructive
        onConfirm={() => (removing ? remove(removing) : undefined)}
      />

      <ConfirmDialog
        isOpen={forgetLegacy}
        onOpenChange={setForgetLegacy}
        title="Rimuovere il vecchio token?"
        description="GitHub non lo accetta più, quindi non serve a nessun progetto. Viene cancellato dal pannello."
        confirmLabel="Rimuovi"
        destructive
        onConfirm={dropLegacy}
      />
    </>
  );
}
