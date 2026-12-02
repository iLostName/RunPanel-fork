"use client";

import { Icon } from "@iconify/react";
import { PageHeader } from "@/components/ui/PageHeader";
import { ErrorDetail, LoadError } from "@/components/ui/LoadError";
import { Hint } from "@/components/ui/Hint";
import { SkeletonBlock } from "@/components/ui/Skeletons";
import { ServerFilter } from "@/components/cluster/ServerBits";
import { TrashPanel } from "@/components/trash/TrashPanel";
import type { TrashListResponse } from "@/components/trash/trash-client";
import { refusalNote } from "@/lib/error-text";
import { useResource } from "@/lib/hooks/useResource";
import { usePollInterval } from "@/lib/hooks/usePollingInterval";
import { useMemberApi, useNode } from "@/lib/hooks/useNode";
import { useMe } from "@/lib/hooks/useMe";
import type { PerServer } from "@/lib/cluster-merge";

const TITLE = "Cestino";
const DESCRIPTION = "Progetti e database eliminati: restano 7 giorni, poi si eliminano per sempre";

/**
 * The trash (lib/trash.ts). In a cluster every server has its own, under its
 * name, like the Cron page: an entry is restored or deleted on the server it
 * is on, through `/api/nodes/<id>/…`. A server that does not answer says so.
 */
export default function TrashPage() {
  const { isSolo, serverParam, selfId } = useNode();
  const memberApi = useMemberApi();
  const me = useMe();
  const poll = usePollInterval(10_000);

  const solo = useResource<TrashListResponse>(isSolo ? "/api/trash" : null, { intervalMs: poll });
  const cluster = useResource<{ servers: PerServer<TrashListResponse>[] }>(isSolo ? null : "/api/cluster/trash", { intervalMs: poll });
  const active = isSolo ? solo : cluster;

  if (!active.data && active.error) {
    return (
      <>
        <PageHeader title={TITLE} description={DESCRIPTION} />
        <LoadError what="il cestino" error={active.error} onRetry={() => void active.refresh()} />
      </>
    );
  }
  if (!active.data) {
    return (
      <>
        <PageHeader title={TITLE} description={DESCRIPTION} />
        <SkeletonBlock className="h-56" />
      </>
    );
  }

  if (isSolo) {
    return (
      <>
        <PageHeader title={TITLE} description={DESCRIPTION} />
        {solo.data && (
          <TrashPanel
            data={solo.data}
            apiFor={(path) => path}
            canPurge={solo.data.canPurge}
            canEmpty={solo.data.canEmpty}
            onChanged={() => void solo.refresh()}
          />
        )}
      </>
    );
  }

  const servers = (cluster.data?.servers ?? []).filter((s) => !serverParam || s.memberId === serverParam);
  // Another server answers the fan-out as a call between panels; this page
  // is a browser, which is what this server's own answer says.
  const browser = cluster.data?.servers.find((s) => s.self)?.data?.canPurge ?? true;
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
              <TrashPanel
                data={server.data}
                apiFor={(path) => memberApi(server.memberId, path)}
                canPurge={browser}
                canEmpty={me.isOwner}
                onChanged={() => void cluster.refresh()}
              />
            ) : (
              <Hint tone={server.reachable ? "info" : "warn"}>
                {server.reachable
                  ? `Il cestino di ${server.memberName} non è disponibile per il tuo account${refusalNote(server.error)}.`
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
