"use client";

import { useState } from "react";
import { useExpertMode } from "@/components/Providers";
import { Hint } from "@/components/ui/Hint";
import { Panel, PanelHeader } from "@/components/ui/Panel";
import { SettingToggle } from "@/components/ui/SettingToggle";
import { MSG } from "@/lib/copy";
import { formatBytes, formatRelative } from "@/lib/format";
import { useNodeApi } from "@/lib/hooks/useNode";
import { toast } from "@/lib/toast";

/** What `/api/domains/traffic` answers. */
export interface DomainsTraffic {
  settings: { enabled: boolean; copyToNginxLog: boolean; problem: string | null };
  supported: boolean;
  reason: string | null;
  logsDir: string;
  reader: { running: boolean; intervalMs: number; lastTickAt: number | null; lastError: string | null };
  files: { hostname: string; readAt: number | null; lagBytes: number; error: string | null }[];
}

const iso = (ms: number) => new Date(ms).toISOString();

/**
 * The traffic statistics' switch, for the whole server: off by default, and
 * on, every address writes a log of its own that the panel reads. The copy
 * into nginx's own log, and where the reader is, are the expert's.
 */
export function TrafficSection({ data, onChanged }: { data: DomainsTraffic; onChanged: () => Promise<void> }) {
  const api = useNodeApi();
  const { expert } = useExpertMode();
  const [busy, setBusy] = useState(false);

  async function save(next: { enabled: boolean; copyToNginxLog?: boolean }) {
    setBusy(true);
    try {
      const res = await fetch(api("/api/domains/traffic"), {
        method: "PUT",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(next),
      });
      const body = await res.json().catch(() => ({}));
      if (!res.ok) toast.error(body.details?.[0]?.message ?? body.error ?? MSG.saveFailed);
      else if (body.settings?.problem) toast.error(body.settings.problem);
      else if (body.applied && !body.applied.ok) toast.error(body.applied.message);
      else if (body.notApplied) toast.success(`Salvato. nginx lo riceve appena è pronto: ${body.notApplied}`);
      else toast.success(next.enabled ? "Statistiche attivate e applicate a nginx" : "Statistiche disattivate");
    } catch {
      toast.error(MSG.unreachable);
    } finally {
      setBusy(false);
      await onChanged();
    }
  }

  const { settings } = data;
  return (
    <Panel className="space-y-4">
      <PanelHeader
        title="Statistiche del traffico"
        description="I numeri vengono dal log di nginx: niente cookie e niente script nei tuoi siti. Gli indirizzi IP non vengono salvati."
      />
      {settings.problem && <Hint tone="warn">{settings.problem}</Hint>}
      <SettingToggle
        label="Conta le visite dei tuoi indirizzi"
        description={
          settings.enabled
            ? "Ogni progetto con un indirizzo le mostra nella scheda Traffico."
            : "Spento: nessun indirizzo viene contato."
        }
        isSelected={settings.enabled}
        onChange={(enabled) => void save({ enabled })}
        isDisabled={busy}
      />
      {!data.supported && data.reason && <p className="text-muted text-xs">Su questo server per ora non si applicano: {data.reason}</p>}
      {expert && (
        <SettingToggle
          label="Scrivi anche nel log di nginx (/var/log/nginx/access.log)"
          description="Per fail2ban e gli altri strumenti che lo leggono: con le statistiche accese, ogni indirizzo scrive solo nel suo log."
          isSelected={settings.copyToNginxLog}
          onChange={(copyToNginxLog) => void save({ enabled: settings.enabled, copyToNginxLog })}
          isDisabled={busy}
        />
      )}
      {expert && (settings.enabled || data.files.length > 0) && (
        <div className="border-separator space-y-2 border-t pt-3">
          <p className="text-muted text-xs">
            Log in <span className="font-mono">{data.logsDir}</span>, letti{" "}
            {data.reader.intervalMs <= 1000 ? "ogni secondo" : `ogni ${Math.round(data.reader.intervalMs / 1000)} secondi`}
            {data.reader.lastTickAt ? `, l'ultima volta ${formatRelative(iso(data.reader.lastTickAt))}` : ""}.
          </p>
          {data.reader.lastError && <p className="text-warning text-xs">{data.reader.lastError}</p>}
          {data.files.length > 0 && (
            <ul className="space-y-1">
              {data.files.map((file) => (
                <li key={file.hostname} className="text-xs">
                  <span className="text-foreground font-mono">{file.hostname}</span>
                  <span className="text-muted">
                    {" "}
                    · {file.readAt ? `letto ${formatRelative(iso(file.readAt))}` : "mai letto"} · {formatBytes(file.lagBytes)} da leggere
                  </span>
                  {file.error && <span className="text-warning block">{file.error}</span>}
                </li>
              ))}
            </ul>
          )}
        </div>
      )}
    </Panel>
  );
}
