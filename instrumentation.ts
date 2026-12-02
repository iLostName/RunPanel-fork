/**
 * Next calls `register()` once per server process, before the first request.
 *
 * Validating the environment here means a misconfigured deployment fails loudly
 * at boot with a list of what is wrong, instead of returning a 500 on whichever
 * request first happens to touch the database.
 */
export async function register() {
  if (process.env.NEXT_RUNTIME !== "nodejs") return;

  const { getEnv } = await import("./lib/env");
  const env = getEnv();

  console.log(
    `[RunPanel] Booting — data dir ${env.dataDir}, store ${env.db.driver}`
  );

  // Before anything opens the store: a restore leaves the new database next to
  // the old one and a marker saying so, because a file this process has open
  // cannot be swapped underneath it. This is the only instant when nothing
  // holds it.
  const { applyPendingStoreRestore } = await import("./services/backup/store-swap");
  applyPendingStoreRestore();

  // An update that ended by killing this process cannot have reported its own
  // outcome. Reaching this line is the proof that it worked — the only way to
  // get here is a process that loaded the build the update swapped in — so this
  // is where the run is closed out. Before the store for the same reason as the
  // restore above: it is a plain file, and it has to be readable even when the
  // database is what the update broke.
  const { settlePanelUpdate, scheduleDistCleanup, scheduleStoreCleanup } = await import(
    "./services/panel-update/state"
  );
  const settled = settlePanelUpdate(env.dataDir);
  if (settled?.phase === "done" && settled.bootedAt) {
    console.log(
      `[RunPanel] Aggiornamento completato: ${settled.fromSha?.slice(0, 7)} → ${settled.toSha?.slice(0, 7)}`
    );
    if (settled.distBackup) scheduleDistCleanup(settled.distBackup);
    if (settled.storeBackup) scheduleStoreCleanup(settled.storeBackup);
  } else if (settled?.phase === "failed" && settled.error) {
    console.warn(`[RunPanel] Aggiornamento non completato: ${settled.error}`);
  }

  // Opening the store here also applies migrations and crash recovery up front,
  // so the first real request does not pay for it.
  const { getDb } = await import("./lib/db");
  await getDb();

  // Build arguments stored before they were sealed. Needs the panel's key, which
  // a migration does not have; idempotent, so every boot is fine.
  // And env files a crash left behind: they hold a project's variables in the clear.
  const { removeStaleEnvFiles } = await import("./services/docker/env-file");
  removeStaleEnvFiles();
  // And the folders an SFTP session keeps its private key in until ssh has
  // authenticated: a crash in between leaves one behind.
  const { removeStaleSshFolders } = await import("./services/backup/destinations/ssh-transport");
  const { config: panelConfig } = await import("./lib/config");
  removeStaleSshFolders(panelConfig.tmpDir);
  // And the pieces of another server's copies that were arriving when this
  // process stopped: their running sha256 went with it, so none can finish.
  const { sweepPeerUploads } = await import("./services/backup/peer-hosting");
  const swept = sweepPeerUploads();
  if (swept > 0) console.log(`[backup] Rimossi ${swept} caricamenti incompleti di copie di altri server`);

  const { sealStoredBuildEnv } = await import("./services/build-env");
  await sealStoredBuildEnv().catch((err) => {
    console.error("[build-env] Sealing failed:", err instanceof Error ? err.message : err);
  });

  // A bind list that was being applied when this process stopped. Before the
  // schedulers and not behind their flag: it is correctness, not a chore. It
  // never resumes an application — see the function for why — but it does
  // rebuild a container that was removed and never recreated, which is the one
  // state no operator can get out of from the panel.
  const { reconcileMountApplies } = await import("./services/service-mounts");
  await reconcileMountApplies().catch((err) => {
    console.error("[mounts] Recovery failed:", err instanceof Error ? err.message : err);
  });

  // The same two journals on projects, which have no container to rebuild here:
  // left open they would refuse every new apply or move for ever.
  const { reconcileProjectApplies } = await import("./services/project-mounts");
  const { reconcileRepoMoves } = await import("./services/project-repo");
  await Promise.all([reconcileProjectApplies(), reconcileRepoMoves()]).catch((err) => {
    console.error("[projects] Recovery failed:", err instanceof Error ? err.message : err);
  });

  // A copy of production's data into an environment that this process was
  // making when it stopped: marked failed, its files removed — one of them is
  // production's data in clear — and a destination it was writing emptied, so
  // it never holds half a copy. Not behind the flag: the files are on this
  // disk whatever the instance.
  const { reconcileDataCopies } = await import("./services/data-copy/run");
  await reconcileDataCopies().catch((err) => {
    console.error("[data-copy] Recovery failed:", err instanceof Error ? err.message : err);
  });
  // A move to another server of the cluster this process was in the middle
  // of: paused, never resumed by itself — a person decides — and inside its
  // maintenance window taken back after ten minutes nobody decided in. Not
  // behind the flag: a move left `running` would hold its project for ever.
  const { reconcileMoves } = await import("./services/project-move");
  await reconcileMoves()
    .then(({ paused, interrupted }) => {
      if (paused + interrupted > 0) console.log(`[move] ${paused} traslochi in pausa, ${interrupted} lavori interrotti dal riavvio`);
    })
    .catch((err) => {
      console.error("[move] Recovery failed:", err instanceof Error ? err.message : err);
    });

  // Runs of scheduled tasks that were in flight when this process stopped. Not
  // behind the flag: a row left `running` would refuse every later run of its
  // task, and "Esegui ora" works in a throwaway instance too.
  const { recoverInterruptedRuns } = await import("./services/tasks/store");
  const interruptedTasks = await recoverInterruptedRuns().catch((err) => {
    console.error("[tasks] Recovery failed:", err instanceof Error ? err.message : err);
    return 0;
  });
  if (interruptedTasks > 0) {
    console.log(`[tasks] ${interruptedTasks} esecuzione/i interrotta/e dal riavvio del pannello`);
  }

  // Containers a backup paused while copying their volume, when this process
  // died before it could resume them. Same reasoning as the line above: Docker
  // never unpauses anything by itself, so nothing else would ever come back
  // for an application frozen that way.
  const { resumeAbandonedPauses } = await import("./services/backup/pause-journal");
  const resumed = await resumeAbandonedPauses().catch(() => 0);
  if (resumed > 0) {
    console.log(`[backup] Ripresi ${resumed} container rimasti in pausa da un backup interrotto`);
  }

  // An unclaimed panel is a panel anyone can claim, and the first person to do
  // so gets a shell on this host. Print the token the setup form has to quote,
  // so claiming it requires reading this log rather than merely arriving first.
  const { isFirstRun } = await import("./lib/auth");
  if (await isFirstRun()) {
    const { getSetupToken } = await import("./lib/setup-token");
    console.log(
      `[RunPanel] Not set up yet. Enter this token on the setup screen:\n\n` +
        `    ${getSetupToken()}\n\n` +
        `    (a restart issues a new one; RUNPANEL_SETUP_TOKEN pins it)`
    );
  }

  // The data directory can outlive a container rebuild, and a missing auth file
  // shows up as an unexplained "pull access denied" rather than as an error.
  const { syncRegistryConfig } = await import("./services/docker/registry");
  const registries = await syncRegistryConfig();
  if (registries > 0) {
    console.log(`[RunPanel] Registry credentials restored for ${registries} registr${registries === 1 ? "y" : "ies"}`);
  }

  // The local destination has to exist before anything can be backed up to it.
  // Created here rather than in the migration: a migration that encrypted
  // anything would need a working key to apply, and the one moment you most
  // need a schema to apply is the moment something is wrong.
  const { ensureDefaultDestination } = await import("./services/backup/destinations");
  await ensureDefaultDestination();

  if (env.disableSchedulers) {
    console.log("[RunPanel] Timer di fondo disattivati (RUNPANEL_DISABLE_SCHEDULERS)");
    // The traffic suite's stand-in for nginx: a directory of logs it writes,
    // read like the real ones. Never set outside the suite, and fenced off
    // in a production build (lib/traffic.ts).
    const { trafficTestDir } = await import("./services/traffic/settings");
    if (trafficTestDir()) {
      const { startTrafficCollector } = await import("./services/traffic/collector");
      startTrafficCollector();
    }
    // The Telegram suite's stand-in for Telegram, fenced the same way
    // (lib/telegram-commands.ts): the bot listens to it, and to nothing else.
    const { telegramPollForced } = await import("./lib/telegram-commands");
    if (telegramPollForced(process.env)) {
      const { startTelegramBot } = await import("./services/telegram-bot");
      startTelegramBot();
    }
    return;
  }

  // A restricted port is held open by this process and by nothing else, so
  // until this runs it is closed. Behind the same flag as the timers, and for
  // the same reason: it binds real host ports, which a throwaway instance next
  // to a real one must not do. The failure direction is a shut port, never an
  // open one.
  const { reconcileGates } = await import("./services/access");
  await reconcileGates();

  // Deploys without downtime a restart cut short: back to exactly one app
  // container per project, and the store's live port set to the one it is
  // on. Before nginx, which the next step points wherever the store says.
  // Behind the flag: it renames and removes containers.
  const { reconcileZeroDowntime } = await import("./services/zero-downtime");
  await reconcileZeroDowntime().catch((err) => {
    console.error("[zero-downtime] Reconcile failed:", err instanceof Error ? err.message : err);
  });

  // Domains: nginx brought back to what the store says — a restored backup or
  // a moved data directory may disagree with it — and a certificate request a
  // restart cut short marked as such. Behind the flag for the gates' reason: it
  // rewrites the host's nginx, which a throwaway instance must never do.
  const { reconcileProxy, startProxyRenewal } = await import("./services/proxy");
  await reconcileProxy().catch((err) => {
    console.error("[proxy] Reconcile failed:", err instanceof Error ? err.message : err);
  });
  startProxyRenewal();

  // The traffic statistics: the logs nginx writes for each name, read every
  // fifteen seconds once they are turned on in Domains. Off, a look at an
  // empty directory.
  const { startTrafficCollector } = await import("./services/traffic/collector");
  startTrafficCollector();

  // Housekeeping on a timer, in addition to the per-project sweep after each
  // deploy: a project deleted while Docker was unreachable leaves resources
  // nothing else would ever come back for.
  const { startGcScheduler } = await import("./services/docker/gc");
  startGcScheduler();

  // Scheduled backups. Its first tick is also where a schedule missed while the
  // panel was down gets noticed.
  const { startBackupScheduler } = await import("./services/backup/scheduler");
  startBackupScheduler();

  // Scheduled restarts, per project and per service. Same shape as the backup
  // scheduler; a schedule missed while the panel was down is not caught up.
  const { startRestartScheduler } = await import("./services/restart-scheduler");
  startRestartScheduler();

  // Scheduled tasks, per project: same shape again. A run missed while the
  // panel was down happens once, late, within its grace, and is recorded as
  // skipped beyond it — never once per missed occurrence.
  const { startTaskScheduler } = await import("./services/tasks/scheduler");
  startTaskScheduler();

  // The cron jobs watched from outside: every thirty seconds, a check whose
  // ping is overdue past its grace goes down, once. The pings themselves are
  // a route and need no timer; a deadline that fell while the panel was off
  // gets a whole grace from the first tick (services/heartbeats/watch.ts).
  const { startHeartbeatWatch } = await import("./services/heartbeats/watch");
  startHeartbeatWatch();

  // The security check of the server (Salute › Sicurezza): a look every six
  // hours, the first five minutes after boot. It only reads — the fixes are
  // the owner's, one click at a time — and says once a day per check when
  // something turns red.
  const { startSecurityChecks } = await import("./services/host-security/report");
  startSecurityChecks();

  // Auto-deploy for the projects that ask GitHub instead of waiting to be told.
  // Nothing to reconcile at boot: the poller reads the branch on its first tick
  // and compares, so a push made while the panel was down is picked up then.
  const { startDeployPoller } = await import("./services/deploy-poll");
  startDeployPoller();

  // Pushes waiting for a green CI before their deploy (services/ci-gate.ts).
  // Its first tick is also what picks up a wait a restart interrupted, and a
  // push whose CI was green but whose deploy had not started yet.
  const { startCiWaiter } = await import("./services/ci-gate");
  startCiWaiter();

  // Previews of pull requests idle past their project's days are stopped,
  // once an hour: they share this server with everything else.
  const { startPreviewSweeper } = await import("./services/previews");
  startPreviewSweeper();

  // Apps that sleep: once a minute, the ones on whose names nobody came for
  // their minutes are stopped. Never without fresh traffic data, an open
  // connection or the wake in nginx: see lib/sleep.ts.
  const { startSleepSweeper } = await import("./services/sleep/sweeper");
  startSleepSweeper();

  // The same question asked about the panel itself. It only ever *asks*: an
  // update is applied when somebody presses the button, never on a timer, since
  // nobody asks for the thing they are looking at to restart underneath them.
  const { startPanelUpdatePoller } = await import("./services/panel-update/check");
  startPanelUpdatePoller();

  // The other members of the cluster, if there are any: reachability and the
  // replicated directory. Does nothing in solo mode.
  const { startClusterSync } = await import("./services/cluster/sync");
  startClusterSync();

  // Docker reachability and free disk space, which are the two conditions
  // nothing else here watches over time — every other notification is a side
  // effect of something the panel was already doing.
  const { startNotifyWatch } = await import("./services/notify/watch");
  startNotifyWatch();

  // The weekly summary of the channels that asked for one: a look a minute
  // for a summary due, sent up to 12 hours late (a panel that was off at the
  // time) and skipped to the next week beyond. No channel has it on until
  // somebody turns it on (services/notify/weekly.ts).
  const { startWeeklySummary } = await import("./services/notify/weekly");
  startWeeklySummary();

  // The Telegram bot that answers commands and buttons, for the one channel
  // with «Comandi e bottoni» on: a question kept open with Telegram, never a
  // webhook. Off, which is every channel until someone turns it on, it asks
  // Telegram nothing (services/telegram-bot/).
  const { startTelegramBot } = await import("./services/telegram-bot");
  startTelegramBot();

  // The Monitor's history and its CPU and memory alarms: a look at the host and
  // at whatever runs on it every thirty seconds, condensed and purged by itself.
  // Then the uptime check, one request a minute to every app with a health check
  // and a port. Behind the flag like the rest: a throwaway instance must not
  // fill its store with the real host's numbers, nor knock on its apps.
  const { startMetricsCollector } = await import("./services/metrics/collector");
  startMetricsCollector();
  const { startUptimeChecker } = await import("./services/uptime/checker");
  startUptimeChecker();

  /*
    "I am back."

    Delayed and never awaited, because it reaches the network and boot is not
    the place to wait on Telegram. It is also the only signal that catches a
    panel in a crash-loop: systemd restarts it every five seconds and nothing
    else would ever say so, since the panel that would have complained is the
    one that keeps dying.
  */
  const restartNotice = setTimeout(() => {
    void (async () => {
      try {
        const { notify } = await import("./services/notify");
        const { panelRelease } = await import("./services/panel-update/release");
        const release = await panelRelease();
        await notify({
          key: "panel.restarted",
          // The label rather than the bare semver: "v0.1.0" has been true since
          // the first commit, so on a phone it says nothing about which build
          // just came back.
          version: release.label.replace(/^v/, ""),
          sha: release.sha,
          afterUpdate: settled?.phase === "done" && Boolean(settled.bootedAt),
        });
      } catch {
        /* a notification is never a reason to make a boot noisy */
      }
    })();
  }, 15_000);
  restartNotice.unref?.();

  // Bring back whatever is marked to start at boot — after a delay, and without
  // being awaited: Docker is still restarting its own containers at this point,
  // and blocking here would delay the first request by a minute or more.
  const { startAutostartReconciler } = await import("./services/autostart/reconcile");
  startAutostartReconciler();

  // The status column records the last command the panel issued, so anything
  // that stops without going through the panel — a reboot, a crash, the panel
  // itself going down and taking its children with it — leaves a row claiming
  // to be running. This is what comes back to check.
  const { startStatusReconciler } = await import("./services/status-reconcile");
  startStatusReconciler();

  // What each app prints, kept on disk across restarts and deploys, which the
  // runtimes' own logs do not survive. See `services/app-logs.ts`.
  const { startAppLogCollector } = await import("./services/app-logs");
  startAppLogCollector();
}
