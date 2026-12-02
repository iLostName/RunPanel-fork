import { IProcessDriver, ProcessInfo, StartOpts, OutputCallback } from "./types";
import { getRepoPath } from "../git-manager";
import { containerStats } from "../docker/stats";
import { markRunStart, sinceArgs } from "./run-log";
import { sumContainerUsage } from "@/lib/docker-snapshot";
import {
  composeAppDir,
  composeContext,
  recordComposeRoot,
  composeDown,
  composeFollow,
  composeLogs,
  composePs,
  composeRestart,
  composeStart,
  composeStop,
  composeUp,
} from "../docker/compose";

/**
 * Runs a project that ships its own compose file.
 *
 * `start` is `compose up`, not `compose start`: the stack has just been built
 * and its definition may have changed, so recreating from the file is the only
 * thing that reflects it. The `restart`/`stop` pair uses the compose verbs of
 * the same name, which act on the containers that already exist.
 */
function contextFor(slug: string) {
  // The folder the stack was started from: the checkout, or the app's folder
  // in it for a monorepo («Cartella dell'app»), as the last start recorded.
  const ctx = composeContext(slug, composeAppDir(slug, getRepoPath(slug)));
  if (!ctx) throw new Error(`No compose file found for ${slug}`);
  return ctx;
}

export const composeDriver: IProcessDriver = {
  async start(slug: string, _startCmd: string, opts: StartOpts): Promise<void> {
    // Started from where the build was: the artifact directory, which is the
    // checkout or the app's folder in it. Remembered for stop, status and logs.
    const checkout = getRepoPath(slug);
    const dir = opts.cwd && composeContext(slug, opts.cwd) ? opts.cwd : checkout;
    recordComposeRoot(slug, checkout, dir);
    const ctx = contextFor(slug);
    // The override declares the project network as external, so `up` refuses
    // to start until it exists. A deploy has created it already; a restart
    // after the network was garbage-collected has not.
    if (ctx.overrideFile) {
      const { ensureProjectNetwork } = await import("../docker-network");
      await ensureProjectNetwork(slug);
    }
    // `up` recreates only what changed, so the services it leaves alone keep
    // every line they printed under the previous deploy.
    markRunStart(slug);
    await composeUp(ctx, { env: opts.env, onLog: opts.onLog });
  },

  async stop(slug: string): Promise<void> {
    await composeStop(contextFor(slug));
  },

  async remove(slug: string): Promise<void> {
    // Containers, networks and the images compose built go; named volumes
    // stay, because they are the data. The images used to stay too, carrying
    // compose's labels rather than ours, so no clean ever found them.
    await composeDown(contextFor(slug), { removeImages: true });
    const { removeComposeOverride } = await import("../compose-network");
    removeComposeOverride(slug);
    recordComposeRoot(slug, getRepoPath(slug), getRepoPath(slug));
  },

  async restart(slug: string): Promise<void> {
    const ctx = contextFor(slug);
    markRunStart(slug);
    try {
      await composeRestart(ctx);
    } catch {
      // A stack that was fully down cannot be restarted, only started.
      await composeStart(ctx);
    }
  },

  async status(slug: string): Promise<ProcessInfo> {
    let services;
    try {
      services = await composePs(contextFor(slug));
    } catch {
      return { running: false };
    }

    if (services.length === 0) return { running: false };

    // A stack is up when every service is. Reporting "running" while one
    // container is dead would hide exactly the failure worth seeing. A paused
    // one is not dead: a backup freezes the writers of a volume for the length
    // of the copy, and the status sweep reading that as a crash would send a
    // "stopped by itself" notification for every nightly backup.
    const up = (s: { state: string }) => s.state === "running" || s.state === "paused";
    const running = services.every(up);

    // Resource usage is the sum across the stack, read from the stats stream.
    const names = services.flatMap((s) => (s.container ? [s.container] : []));

    return { running, partlyUp: services.some(up), ...sumContainerUsage(names, containerStats.peek) };
  },

  async logs(slug: string, count: number): Promise<string[]> {
    try {
      return await composeLogs(contextFor(slug), count, sinceArgs(slug));
    } catch {
      return [];
    }
  },

  onOutput(slug: string, callback: OutputCallback): () => void {
    try {
      return composeFollow(contextFor(slug), (line) => callback(line, "stdout"));
    } catch {
      return () => {};
    }
  },
};
