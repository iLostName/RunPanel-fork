"use client";

import { useState } from "react";
import { Button } from "@heroui/react";
import { Icon } from "@iconify/react";
import { toast } from "@/lib/toast";
import { MSG } from "@/lib/copy";
import { PageHeader } from "@/components/ui/PageHeader";
import { ErrorDetail, LoadError } from "@/components/ui/LoadError";
import { Hint } from "@/components/ui/Hint";
import { SkeletonBlock } from "@/components/ui/Skeletons";
import { ServerFilter } from "@/components/cluster/ServerBits";
import { SecurityPanel } from "@/components/security/SecurityPanel";
import { refusalNote } from "@/lib/error-text";
import { useResource } from "@/lib/hooks/useResource";
import { usePollInterval } from "@/lib/hooks/usePollingInterval";
import { useMemberApi, useNode, useServerHref } from "@/lib/hooks/useNode";
import type { PerServer } from "@/lib/cluster-merge";
import type { SecurityView } from "@/services/host-security/report";

const TITLE = "Sicurezza";

/** What each server's last attempt was when «Ricontrolla» was pressed: the page asks fast until it changes. */
type Waiting = Record<string, string | null>;

/**
 * Salute › Sicurezza: how the machine is defended — SSH, firewall, open
 * ports, updates, Docker, the data folder — and what to do about it. The
 * checks run on the server in the background; this page only reads the last
 * one, and after «Ricontrolla» asks every two seconds until a new one is in.
 * In a cluster every server has its own block, each checked by itself.
 */
export default function SecurityPage() {
  const { isSolo, serverParam, selfId } = useNode();
  const memberApi = useMemberApi();
  const href = useServerHref();
  const poll = usePollInterval(30_000);
  const [waiting, setWaiting] = useState<Waiting | null>(null);
  const [posting, setPosting] = useState(false);

  const fast = waiting !== null;
  const solo = useResource<SecurityView>(isSolo ? "/api/security" : null, { intervalMs: fast ? 2_000 : poll });
  const cluster = useResource<{ servers: PerServer<SecurityView>[] }>(isSolo ? null : "/api/cluster/security", {
    intervalMs: fast ? 2_000 : poll,
  });
  const active = isSolo ? solo : cluster;

  const servers = (cluster.data?.servers ?? []).filter((s) => !serverParam || s.memberId === serverParam);
  const views: { key: string; data: SecurityView | null }[] = isSolo
    ? [{ key: "self", data: solo.data }]
    : servers.map((server) => ({ key: server.memberId, data: server.data }));

  // Done waiting once every server pressed has finished an attempt since.
  // Adjusted during render rather than in an effect, like ConfirmDialog does.
  if (waiting) {
    const settled = Object.entries(waiting).every(([key, before]) => {
      const view = views.find((candidate) => candidate.key === key)?.data;
      return !view || (!view.running && view.lastAttemptAt !== before);
    });
    if (settled) setWaiting(null);
  }

  const waitFor = (key: string, data: SecurityView | null) => setWaiting((current) => ({ ...(current ?? {}), [key]: data?.lastAttemptAt ?? null }));

  async function recheck() {
    const targets = views
      .filter((view) => view.data)
      .map((view) => ({ key: view.key, data: view.data, url: isSolo ? "/api/security/check" : memberApi(view.key, "/api/security/check") }));
    setPosting(true);
    try {
      for (const target of targets) {
        const res = await fetch(target.url, { method: "POST" }).catch(() => null);
        if (!res) {
          toast.error(MSG.unreachable);
          continue;
        }
        if (res.status === 202) waitFor(target.key, target.data);
        else toast.error(((await res.json().catch(() => ({}))) as { error?: string }).error ?? "Controllo non avviato");
      }
    } finally {
      setPosting(false);
    }
  }

  const description = isSolo
    ? "Come è difeso questo server: SSH, firewall, porte aperte, aggiornamenti, Docker."
    : "Come è difeso ogni server: SSH, firewall, porte aperte, aggiornamenti, Docker.";
  const actions = (
    <>
      <ServerFilter />
      <Button size="sm" variant="secondary" isPending={posting || fast} isDisabled={!active.data} onPress={() => void recheck()}>
        <Icon icon="solar:refresh-linear" width={16} aria-hidden />
        Ricontrolla
      </Button>
    </>
  );

  if (!active.data && active.error) {
    return (
      <>
        <PageHeader title={TITLE} description={description} />
        <LoadError what="il controllo di sicurezza" error={active.error} onRetry={() => void active.refresh()} />
      </>
    );
  }
  if (!active.data) {
    return (
      <>
        <PageHeader title={TITLE} description={description} />
        <div className="space-y-4">
          <SkeletonBlock className="h-24" />
          <SkeletonBlock className="h-96" />
        </div>
      </>
    );
  }

  if (isSolo) {
    return (
      <>
        <PageHeader title={TITLE} description={description} actions={actions} />
        {solo.data && (
          <SecurityPanel data={solo.data} apiFor={(path) => path} onChanged={() => solo.refresh()} onCheckStarted={() => waitFor("self", solo.data)} />
        )}
      </>
    );
  }

  return (
    <>
      <PageHeader title={TITLE} description={description} actions={actions} />
      <div className="space-y-10">
        {servers.map((server) => (
          <section key={server.memberId} aria-label={`Server ${server.memberName}`}>
            <h2 className="text-foreground mb-3 flex items-center gap-2 text-sm font-semibold">
              <Icon icon="solar:server-2-linear" width={16} className="text-muted" aria-hidden />
              {server.memberName}
              {server.memberId === selfId && <span className="text-muted font-normal">(questo)</span>}
            </h2>
            {server.data ? (
              <SecurityPanel
                data={server.data}
                apiFor={(path) => memberApi(server.memberId, path)}
                hrefFor={(h) => href(h, server.memberId)}
                onChanged={() => cluster.refresh()}
                onCheckStarted={() => waitFor(server.memberId, server.data)}
              />
            ) : (
              <Hint tone={server.reachable ? "info" : "warn"}>
                {server.reachable
                  ? `Il controllo di sicurezza di ${server.memberName} non è disponibile per il tuo account${refusalNote(server.error)}.`
                  : `${server.memberName} non raggiungibile.`}
                {!server.reachable && <ErrorDetail detail={server.error} />}
              </Hint>
            )}
          </section>
        ))}
      </div>
    </>
  );
}
