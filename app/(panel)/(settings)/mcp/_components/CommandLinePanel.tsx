"use client";

import { useState, useSyncExternalStore } from "react";
import { CommandBlock } from "@/components/ui/CommandBlock";
import { Code, FieldHint, Hint } from "@/components/ui/Hint";
import { Panel, PanelHeader } from "@/components/ui/Panel";
import { Segmented } from "@/components/ui/Segmented";
import { Technical } from "@/components/ui/Technical";
import { useResource } from "@/lib/hooks/useResource";
import { isBlockedRepoHost } from "@/lib/validation";

/**
 * «Riga di comando»: `runpanel`, downloaded from this panel and put on the
 * PATH with one line, then `runpanel login`.
 *
 * Everyone sees the install and the login. Expert mode adds what someone
 * checking or automating wants: the file's SHA-256, the two variables CI
 * runs with instead of a login, and a GitHub Actions step.
 */

type System = "unix" | "windows";
type Runtime = "node" | "bun";

/** `GET /api/cli`: only what this panel shows. */
interface CliInfo {
  build: string;
  file: { sha256: string; bytes: number } | null;
}

const noSubscription = () => () => {};

/** Read in the browser; empty on the server, so the first render matches. */
function useOrigin(): string {
  return useSyncExternalStore(noSubscription, () => window.location.origin, () => "");
}

/** The system this browser runs on, as the first choice; macOS and Linux on the server. */
function useDetectedSystem(): System {
  return useSyncExternalStore(
    noSubscription,
    () => (/windows/i.test(navigator.userAgent) ? "windows" : "unix"),
    () => "unix"
  );
}

/** The one line that downloads runpanel and installs it, as each shell writes it. */
export function installCommand(origin: string, system: System, runtime: Runtime): string {
  const url = `${origin}/cli/runpanel.mjs`;
  return system === "windows"
    ? `curl.exe -fsSL ${url} -o runpanel.mjs; ${runtime} runpanel.mjs install`
    : `curl -fsSL ${url} -o runpanel.mjs && ${runtime} runpanel.mjs install`;
}

/** Plain http to an address the internet reaches: the file and the token would travel in clear. */
function exposedInClear(origin: string): boolean {
  try {
    const url = new URL(origin);
    return url.protocol === "http:" && !isBlockedRepoHost(url.hostname);
  } catch {
    return false;
  }
}

export function CommandLinePanel() {
  const origin = useOrigin();
  const detected = useDetectedSystem();
  const [chosen, setChosen] = useState<System | null>(null);
  const [runtime, setRuntime] = useState<Runtime>("node");
  const { data } = useResource<CliInfo>("/api/cli");
  const system = chosen ?? detected;
  const base = origin || "https://pannello.esempio.it";

  const actions = [
    "- name: Deploy su RunPanel",
    "  env:",
    `    RUNPANEL_URL: ${base}`,
    "    RUNPANEL_TOKEN: ${{ secrets.RUNPANEL_TOKEN }}",
    "  run: |",
    '    curl -fsSL "$RUNPANEL_URL/cli/runpanel.mjs" -o runpanel.mjs',
    "    node runpanel.mjs deploy <progetto> --wait",
  ].join("\n");

  return (
    <Panel className="space-y-4">
      <PanelHeader title="Riga di comando" description="Deploy, log e variabili dal terminale, con il comando runpanel" />
      <div className="flex flex-wrap gap-x-6 gap-y-3">
        <Segmented
          label="Sistema"
          value={system}
          onChange={setChosen}
          options={[
            { value: "unix", label: "macOS e Linux" },
            { value: "windows", label: "Windows" },
          ]}
        />
        <Segmented
          label="Con"
          value={runtime}
          onChange={setRuntime}
          options={[
            { value: "node", label: "Node" },
            { value: "bun", label: "Bun" },
          ]}
        />
      </div>
      <CommandBlock commands={[installCommand(base, system, runtime), `runpanel login ${base}`]} label="Comandi copiati" />
      <FieldHint>
        Il primo comando scarica runpanel da questo pannello e lo mette nel PATH; il secondo chiede un token, senza
        mostrarlo. Meglio un token per computer: se ne perdi uno, revochi solo quello.
      </FieldHint>
      {exposedInClear(origin) && (
        <Hint tone="warn" title="Il pannello risponde in HTTP">
          Il file e il token viaggerebbero in chiaro su Internet. Dai al pannello un indirizzo HTTPS (Impostazioni ›
          Generale) prima di usare la riga di comando fuori da una rete privata.
        </Hint>
      )}
      <Technical>
        <div className="space-y-3">
          {data?.file && (
            <p className="text-muted text-xs leading-relaxed">
              Impronta SHA-256 del file: <span className="text-foreground font-mono break-all">{data.file.sha256}</span>.
              Per confrontarla: <Code>sha256sum runpanel.mjs</Code> (su macOS <Code>shasum -a 256 runpanel.mjs</Code>, su
              Windows <Code>Get-FileHash runpanel.mjs</Code>).
            </p>
          )}
          <p className="text-muted text-xs leading-relaxed">
            In CI niente login: <Code>RUNPANEL_URL</Code> e <Code>RUNPANEL_TOKEN</Code> al posto della configurazione, con un
            token creato per la CI. Un passo di GitHub Actions, con il token nei segreti del repository:
          </p>
          <CommandBlock commands={[actions]} label="Passo copiato" />
        </div>
      </Technical>
    </Panel>
  );
}
