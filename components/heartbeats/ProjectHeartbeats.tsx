"use client";

import { LoadError } from "@/components/ui/LoadError";
import { SkeletonBlock } from "@/components/ui/Skeletons";
import { useResource } from "@/lib/hooks/useResource";
import { useNodeApi, useServerHref } from "@/lib/hooks/useNode";
import type { HeartbeatsResponse } from "@/services/heartbeats/views";
import { HeartbeatsPanel } from "./HeartbeatsPanel";

/**
 * A project's checks of the cron jobs, under its scheduled tasks: the jobs
 * about this project that run outside the panel, and «Aggiungi». The same
 * list as Salute › Cron, narrowed to the project, on the project's server.
 */
export function ProjectHeartbeats({ projectId }: { projectId: string }) {
  const api = useNodeApi();
  const href = useServerHref();
  const { data, error, loading, refresh } = useResource<HeartbeatsResponse>(
    api(`/api/heartbeats?projectId=${encodeURIComponent(projectId)}`),
    { intervalMs: 30_000 }
  );

  if (!data && loading) return <SkeletonBlock className="h-32" />;
  if (!data) return <LoadError what="i controlli dei cron" error={error ?? "Nessuna risposta"} onRetry={() => void refresh()} />;
  return <HeartbeatsPanel data={data} apiFor={api} onChanged={() => refresh()} projectId={projectId} hrefFor={(h) => href(h)} />;
}
