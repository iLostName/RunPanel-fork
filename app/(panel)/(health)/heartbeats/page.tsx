"use client";

import { Icon } from "@iconify/react";
import { PageHeader } from "@/components/ui/PageHeader";
import { ErrorDetail, LoadError } from "@/components/ui/LoadError";
import { Hint } from "@/components/ui/Hint";
import { SkeletonBlock } from "@/components/ui/Skeletons";
import { ServerFilter } from "@/components/cluster/ServerBits";
import { HeartbeatsPanel } from "@/components/heartbeats/HeartbeatsPanel";
import { refusalNote } from "@/lib/error-text";
import { useResource } from "@/lib/hooks/useResource";
import { usePollInterval } from "@/lib/hooks/usePollingInterval";
import { useMemberApi, useNode, useServerHref } from "@/lib/hooks/useNode";
import type { PerServer } from "@/lib/cluster-merge";
import type { HeartbeatsResponse } from "@/services/heartbeats/views";

const TITLE = "Controllo dei cron";
const DESCRIPTION = "Ti avvisa quando un lavoro periodico non si fa sentire";

/**
 * Salute › Cron: the checks of the cron jobs, and the projects' scheduled
 * tasks beside them. In a cluster every server has its own, under its name:
 * a check lives on the server that made it, and its address points there.
 */
export default function HeartbeatsPage() {
  const { isSolo, serverParam, selfId } = useNode();
  const memberApi = useMemberApi();
  const href = useServerHref();
  const poll = usePollInterval(30_000);

  const solo = useResource<HeartbeatsResponse>(isSolo ? "/api/heartbeats" : null, { intervalMs: poll });
  const cluster = useResource<{ servers: PerServer<HeartbeatsResponse>[] }>(isSolo ? null : "/api/cluster/heartbeats", {
    intervalMs: poll,
  });
  const active = isSolo ? solo : cluster;

  if (!active.data && active.error) {
    return (
      <>
        <PageHeader title={TITLE} description={DESCRIPTION} />
        <LoadError what="i controlli dei cron" error={active.error} onRetry={() => void active.refresh()} />
      </>
    );
  }
  if (!active.data) {
    return (
      <>
        <PageHeader title={TITLE} description={DESCRIPTION} />
        <div className="space-y-4">
          <SkeletonBlock className="h-40" />
          <SkeletonBlock className="h-56" />
        </div>
      </>
    );
  }

  if (isSolo) {
    return (
      <>
        <PageHeader title={TITLE} description={DESCRIPTION} />
        {solo.data && <HeartbeatsPanel data={solo.data} apiFor={(path) => path} onChanged={() => solo.refresh()} />}
      </>
    );
  }

  const servers = (cluster.data?.servers ?? []).filter((s) => !serverParam || s.memberId === serverParam);
  return (
    <>
      <PageHeader title={TITLE} description={DESCRIPTION} actions={<ServerFilter />} />
      <div className="space-y-10">
        {servers.map((server) => (
          <section key={server.memberId} aria-label={`Server ${server.memberName}`}>
            <h2 className="text-foreground mb-3 flex items-center gap-2 text-sm font-semibold">
              <Icon icon="solar:server-2-linear" width={16} className="text-muted" aria-hidden />
              {server.memberName}
              {server.memberId === selfId && <span className="text-muted font-normal">(questo)</span>}
            </h2>
            {server.data ? (
              <HeartbeatsPanel
                data={server.data}
                apiFor={(path) => memberApi(server.memberId, path)}
                onChanged={() => cluster.refresh()}
                hrefFor={(h) => href(h, server.memberId)}
              />
            ) : (
              <Hint tone={server.reachable ? "info" : "warn"}>
                {server.reachable
                  ? `I controlli dei cron di ${server.memberName} non sono disponibili per il tuo account${refusalNote(server.error)}.`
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
