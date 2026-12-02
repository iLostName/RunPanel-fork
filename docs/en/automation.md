[← RunPanel](../../README.md) · [Italiano](../it/automation.md) · **English**

---

# Deploy automation

It is set in the project's **Impostazioni** (settings) tab, **Deploy automatico** section. The *Come parte il deploy* (how the deploy starts) field picks one of two ways:

- **Webhook**: GitHub notifies on every push and the deploy starts at once. The server must be reachable from the internet.
- **Controllo periodico** (polling): RunPanel asks GitHub at intervals and deploys when the commit changes. Outbound requests only: it works behind NAT, a VPN or Tailscale.

Picking one turns the other off, because two active transports would deploy the same commit twice. Both follow the project's branch; a project pinned to a commit ignores them (see [Going back to a commit](#going-back-to-a-commit)).

## Webhook

Every project has its own webhook URL and secret. Signatures are verified with HMAC-SHA256; every delivery, accepted or refused, goes into the history with the reason.

With a **GitHub account** connected (the project's, see [More than one GitHub account](deploy.md#more-than-one-github-account)), turning auto-deploy on **registers the webhook by itself** on the repository (`push` event, `application/json`). Turning it off disables it without deleting it. A webhook created by hand with the same URL is recognised and corrected, not duplicated. To manage webhooks the token needs the `repo` or `write:repo_hook` scope (classic token) or the *Webhooks: Read and write* permission (fine-grained token); an organisation's repository may need it authorised. Without a token, URL and secret are there to copy for a manual setup.

The section says what is wrong: missing token, unrecognised repository, an address GitHub cannot reach, a mismatched webhook, a refused last delivery. It shows the last 10 deliveries received and the last 10 seen by GitHub; history is kept for 30 days. **Invia ping** asks GitHub for a real delivery, which goes through DNS, firewall, TLS and signature. If the project is stuck in "deploying", every push answers "queued" and nothing happens: the **Sblocca** (unlock) button frees it.

The address the panel writes to GitHub is **Indirizzo pubblico** (public address) under **Impostazioni › Pannello** (owner only). Left empty it is taken from the request, which only works if you open the panel at the same address GitHub reaches it at. With [several servers](multi-server.md) the webhook goes to the server hosting the project: set the public address on each server, with that server selected, and note that a server with the node role must also be reachable from the internet to receive webhooks.

> **Reachable only over a VPN or Tailscale?** Webhooks will not arrive: GitHub delivers from the internet. A `100.64–100.127.x.x` address is refused outright; a MagicDNS `*.ts.net` name is flagged, because it only works when published with `tailscale funnel`. Use polling.

## Polling

It needs the GitHub token connected and a repository on `github.com`: without a token it does not run and the section shows it in red.

The interval is set under **Impostazioni › Pannello** (owner only), from 30 seconds to 30 minutes, 5 minutes by default. A branch that has not moved costs a `304 Not Modified` response, which GitHub does not count against the hourly limit. A deploy starts at most one interval plus about fifteen seconds after the push. Each project asks GitHub through its own account. With several servers each server polls its own projects at its own interval, and the accounts are the same on all of them.

The first round after turning it on **records** the current commit without deploying it: what arrives next is deployed. Each new commit gets one attempt: if its deploy fails, it is not retried until another commit arrives. Deploys started this way show in the history with the `poll` trigger. If the last check is older than three intervals, the section turns amber.

## Waiting for the CI

**Aspetta la CI** (wait for the CI), under *Come parte il deploy*, is off by default. On, an automatic deploy (webhook, polling) starts only when GitHub's checks on the commit are all green: GitHub Actions and other apps (check runs) and the commit statuses of an external CI. A manual deploy always starts at once.

- The push shows at once in the **Deploy** tab as **In attesa della CI** (waiting for the CI), with "3 controlli su 5 finiti · scade alle 14:32" (3 of 5 checks done, expires at 14:32), and the project header says so next to the status, which does not change: the app online stays as it was. **Deploy adesso** (deploy now) skips the wait, **Annulla** (cancel) ends it.
- **Green CI**: the same row becomes the deploy, of **exactly that commit**, even if the branch has moved on meanwhile. The log shows the wait first, then the build.
- **Red CI**: the row becomes **Saltato** (skipped), with the failed checks ("La CI non è passata (test, lint)"), the link to GitHub and a "Deploy non eseguito" notification. **Deploy comunque** (deploy anyway), on the last skipped push, deploys it all the same.
- **Time out** (*Tempo massimo*: 10, 30, 60 or 120 minutes, 30 by default): **Saltato**, with a notification.
- **No checks** on the commit after 2 minutes: the deploy starts, with a line in the log.
- A newer push supersedes the one waiting. A deploy that starts (even by hand) closes the project's waits; pinning the project to a commit or turning auto-deploy off closes them too, saying why.

What decides is reading GitHub's API, every 20 seconds per waiting push: it works with polling too, behind NAT, and after a panel restart the wait resumes where it was. With the webhook, GitHub also sends `check_suite` and `status` events, which only make the read come sooner; those that concern no wait are not recorded in the history. The statuses the panel writes itself (`runpanel/*`, the previews') never count. With GitHub's rate limit exhausted the wait pauses until the reset, and the time limit keeps running meanwhile.

The project's token has to read the CI: *Checks* and *Commit statuses* read permission (fine-grained token) or the `repo` scope (classic). Among the section's checks, **Il token legge la CI** verifies it; when it cannot, turning the wait on gives a warning, and every push ends **Saltato** with the reason after three refused reads — never a wait without end.

Expert mode only: **Solo questi controlli** (only these checks: one name per line; empty, all of them — for optional checks that often fail), **Anche per le anteprime** (previews too: a push to a pull request waits for its CI before the preview is updated; the `runpanel/preview` status stays "In attesa della CI") and, on each waiting row, the list of checks with their state.

From the project's **Altro** menu, **Deploy quando la CI è verde** (deploy when the CI is green) makes a manual deploy wait too: the head of the branch (or the commit the project is pinned to) waits for its checks like a push, and the outcome arrives as a notification. Staging copies the choice from production when it is created; **Promuovi** (promote) does not wait. From a terminal or a CI job: `runpanel deploy <project> --wait-ci --wait`, which exits 1 with the reason when the CI is red (see [Command line](mcp.md#command-line)).

## Watched folders

In a monorepo, **Cartelle osservate** (watched folders, also in **Deploy automatico**) starts the automatic deploy only when the push changes at least one file a rule matches. Empty: every push, as always. A manual deploy always starts.

One rule per line, from the repository's root: `apps/web/**`, `packages/ui/**`, `!**/*.md`. `**` is any number of folders, `*` part of a name, `?` one character; a folder or a file written without stars is itself and everything in it; `!` in front excludes. The last rule that matches decides, as in a `.gitignore`. **Usa la cartella dell'app** adds the [app folder](deploy.md#monorepo-the-app-folder). In expert mode, **Prova un percorso** (try a path) says whether a file would start the deploy and through which rule.

- The changed files are compared with the **version online**. From the webhook they come from the push itself, when it starts from the version online, is not forced and has fewer than 2048 commits; otherwise, and always with polling, from GitHub's comparison (300 files at most, a renamed file counts with both names).
- **When in doubt, it deploys**, with the reason in the log: no version online, a forced push on a different history, 300 files or more, 2048 commits or more, a GitHub error.
- A skipped push is a **Saltato** row in the Deploy tab, with the reason ("Il push non tocca apps/web/** (14 file cambiati, es. apps/admin/src/x.ts)") and in its log the rules, the commit, how many files and the first 10; several skipped pushes in a row read as one row, "5 push saltati". In the webhook history the delivery reads as ignored, "no watched path changed". No notification is sent, and rows older than 7 days are deleted by themselves, except the last one.
- It comes before the CI wait: a push that does not touch the app waits for no CI.
- Previews: a pull request that touches none of the rules makes no preview (the whole pull request counts, from the commit it starts from); those already open stay.

If the app uses shared packages outside its folder, add them to the rules, and the root lockfile too when the dependencies live there. The rules and the app folder are panel-only: a `runpanel.json` cannot change them.

## Going back to a commit

The button next to **Deploy** opens the repository history: pick branch and commit, then **Distribuisci** (deploy). Use it when the latest commit broke the app.

The choice **sticks**: every deploy rebuilds that commit, the header says so and auto-deploy is suspended. Deliveries arriving meanwhile stay in the history as ignored. **Torna all'ultimo commit** (back to the latest commit), in the **Altro** menu, releases the pin and deploys the head of the branch. Changing the branch in the settings releases it too.

Picking another branch in the history changes the project's branch, which it follows from then on. The commit list comes from the GitHub API and needs the token; without it, or for a commit older than the last hundred, paste the full 40-character SHA.

**Database migrations do not roll back.** A version that expects an older schema may not start; the panel reminds you before going ahead.

## One-time commands

Contract commands run on every deploy. One-time commands run once, at the step you pick, then leave the queue: a migration to run now, a `git submodule update`, a permissions fix. They are written under **Impostazioni › Comandi una tantum** and need the **Accesso all'host** permission. While the queue is not empty, the number of waiting commands shows next to the project's name.

| Step | When | Docker | Compose | Native |
|---|---|---|---|---|
| Prima del deploy (before the deploy) | Before anything is touched; the old app is running | host | host | host |
| Dopo il git (after git) | New commit on disk, variables loaded | host | host | host |
| Prima dell'install (before install) | Right before dependencies | — | — | host |
| Dopo l'install (after install) | Dependencies installed, no build yet | — | — | host |
| Dopo il build (after build) | Build succeeded, before the release command | container | host | host |
| Prima dell'avvio (before start) | Old process stopped, new one not started | container | host | host |
| Dopo l'avvio (after start) | Process started, health check not passed yet | container | host | host |
| A deploy riuscito (on success) | Health check passed | container | host | host |

With Docker and Compose, install and build are one step, so the two steps around install do not exist; on a static project they run one after the other right before the build. Under Docker the steps after the build use a throwaway container from the image just built, with the same network, mounts and environment as the release command. With Compose they always run on the host: to enter a service, write `docker compose run --rm api sh -c '…'`. If you change runtime and a queued command no longer has a valid step, it stays queued and flagged, and the deploy log says why it did not run.

**If a command fails, the deploy fails** and the command stays queued for the next deploy, with attempts and error visible. With *Continua anche se fallisce* (continue on failure) the deploy goes on and the command is consumed, recorded as failed. A successful command goes into the history (step, duration, commit), which is cleared by hand or by itself after 90 days. A failure in *A deploy riuscito* marks the deploy failed even if the app is alive and healthy.

Limits: 10 minutes per command, 50 commands queued, 4000 characters per command. The queue is taken at the start of a deploy: a command added during a deploy is for the next one, and the queue cannot be edited while a deploy holds it.

They are kept out of the [deploy contract](deploy.md#the-deploy-contract) because the contract is merged with the repository's `runpanel.json`: there they would be host commands chosen by anyone who can push. Do not put passwords in them: the command ends up in the log.

Execution is **at least once**: if the panel restarts while a command runs, the command goes back to the queue and runs again, and the interrupted run is flagged.

## Scheduled tasks

A command the project runs by itself, at set times: clear a cache every night at 03:00, send a report every Monday, prune old uploads every hour. They are under **Impostazioni › Automazioni**, below the scheduled restart: **Nuova attività** asks for a name, the command and when. Saving never runs it; **Esegui ora** does, whether the task is switched on or not.

- **Where it runs.** Docker: inside the app's container (`docker exec`), with the container's own variables, files and network. Compose: inside the service of the stack you pick. Native runtimes (node, static, custom): on the server, in the folder of the running version (see [version folders](deploy.md#going-back-to-the-previous-version)) or, for a project that builds in place, in the project's folder, with the project's variables and the addresses of its linked databases — what a restart gives the app. One command per line, run in order in the same shell; the first that fails stops the rest. Lines starting with `#` are comments. A container that refuses the command — paused by a backup, restarting — makes the run a skip, not a failure.
- **When.** The same picker as backups: every few hours, every day, some days of the week, once a month, or a five-field cron expression under *Avanzate*. *Solo su richiesta* keeps a command at hand for **Esegui ora** only. Times are read in the panel's time zone, or in the task's own if it picks one; daylight saving is handled: a time that does not exist that night runs at the jump, one that happens twice runs once.
- **An app that sleeps.** When the project runs in a container (Docker or Compose) and is [asleep](domains.md#apps-that-sleep), the task wakes it before it starts and says so at the top of the run's output; if it does not wake, the run is skipped with the reason. While a task runs the app does not fall asleep. Native runtimes run on the host and need no waking.
- **Never twice, never during a deploy.** An occurrence that comes while the previous run is still going is skipped. So is one that comes while the project is being deployed, restarted, stopped or restored, and any of those starting while a task runs stops the task first, within a second. A task does not hold the project: you can still stop or restart the app while it runs, and the uptime check keeps watching it. At most four scheduled runs go at once across the panel; the others wait for the next half-minute.
- **Time limit.** 15 minutes by default, from 10 seconds to 24 hours. Past it the run is stopped together with every process it started, inside the container too, and counts as failed.
- **Panel off at the scheduled time.** One record of what was missed, and the newest occurrence that is still within its grace — half the gap to the next one, at most an hour — runs once, late. Never one run per missed occurrence: an hourly task back at 10:00:30 after a night off runs 10:00 and records 07:00–09:00 as missed.
- **Panel restarting during a run.** An update or a stop of the panel stops the runs first; one cut off anyway (a crash) is recorded as *Interrotta* (interrupted). Its process may still be going, so the task does not start again until that run's limit plus a minute has passed: by then it is surely over, because on the host it runs under `timeout` (on Linux) and in a container under a watchdog that ends it a minute past its limit even with no panel around.
- **History.** Every occurrence, skipped ones included with the reason: start, duration, trigger, exit code and output, followed live while it runs. The first 8,000 and the last 56,000 characters of the output are kept, and the page says how much was left out. The last 50 runs of each task are kept; identical skips in a row are one entry with a count.
- **Notifications.** *Un'attività pianificata non riesce* (group *Attività pianificate*, on by default): a scheduled run that fails or hits its limit, a reminder at most every 12 hours while it keeps failing, and a message when it works again. A failed **Esegui ora** is not announced: you are looking at it. Skipped or missed runs normally send nothing; with **Avvisami anche se non parte** (tell me if it does not start) switched on in the task's dialog — off by default — *Un cron non si fa sentire* goes out at the first scheduled occurrence that is skipped, and again at the first that starts (see [Cron checks](#cron-checks)).
- **Permissions.** Reading the list and the history needs read access to the project; **Esegui ora** and **Ferma** need operate; creating, editing, switching on or off and deleting need manage, plus the **Accesso all'host** permission when the project reaches the host — a native runtime, Compose, or a container with host networking, capabilities or bind mounts — as for one-time commands. If the project later moves between a container and the host, or a plain container starts reaching the host while its tasks were written by someone without that permission, the tasks are skipped until someone allowed opens them and saves them again.

Like one-time commands, tasks are kept out of the [deploy contract](deploy.md#the-deploy-contract), so a pushed `runpanel.json` cannot schedule anything. Do not put passwords in a command: it stays in the history, and so does what it prints. Over the API they are `/api/projects/{id}/tasks` (see [MCP](mcp.md)). Inside a container the command runs under a small wrapper that reports its process id first, and is stopped by a second `docker exec` that ends the whole tree; on the host it is its own process group. A process that detaches into a session of its own (`setsid`, a daemon) escapes both.

## Cron checks

A periodic job that runs outside the panel — the server's crontab, a script in an app, a backup on another machine — can stop running without anybody noticing. **Salute › Cron** gives it an address to call every time it runs: when the call does not arrive in time, the panel tells you.

- **Nuovo controllo** (new check) asks for a name, the project (optional: a check with no project is managed by the owner alone), when it runs — *a intervalli* (every 5 minutes, every day) or *a orari fissi* (at set times, with the same picker as tasks and its time zone) — and the tolerance, 5 minutes by default: how late the call may be before the alert.
- **After saving** the panel shows the address and three commands ready to paste:

  ```sh
  # at the end of the job
  curl -fsS -m 10 --retry 3 -o /dev/null https://panel.example.com/api/webhooks/hb/<secret>
  # the start and a failure as well
  curl -fsS -m 10 --retry 3 -o /dev/null https://panel.example.com/api/webhooks/hb/<secret>/start; your-command && curl … || curl …/fail
  # or the exit code
  your-command; curl -fsS -m 10 --retry 3 -o /dev/null https://panel.example.com/api/webhooks/hb/<secret>/$?
  ```

  In a crontab, for instance: `0 3 * * * /opt/backup.sh && curl -fsS -m 10 --retry 3 -o /dev/null https://…/api/webhooks/hb/<secret>`. After the address go `/start` (it began), `/fail` (it failed), a code from 0 to 255 (0 worked, the others failed) or `/log` (only some text, the state unchanged). GET, POST and HEAD are accepted; with POST the body, up to 10 KB, is kept in the history. After `/start` comes `;` and not `&&`: when the panel does not answer, the job runs anyway. When the panel's address cannot be reached from outside, the page says so: a cron on another server does not get here. Expert mode also shows the `http://127.0.0.1:<port>/…` address for a cron on the same server.
- **States.** *In attesa* (waiting: never called, and it cannot go down before its first call), *OK*, *In corso* (running: a `/start` arrived), *In ritardo* (late: past its time, within the tolerance), *Giù* (down), *In pausa* (paused). A `/start` whose end does not arrive within the tolerance is down: it started and never finished. A `/fail` goes down at once.
- **The alert.** *Un cron non si fa sentire* (group *Attività pianificate*, on by default): one per outage, and a "back to normal" at the first successful call after it. Without checks it sends nothing. The panel looks every 30 seconds; when it was off or restarting, the deadlines that fell meanwhile start again with a whole tolerance: the calls made while it was off are not the job's fault.
- **Detail.** **Indirizzo e chiamate** (address and calls) shows the last 100 calls with time, kind, duration and exit code; the caller's IP and program in expert mode only, the text sent with POST only to whoever may read the project's logs. **Metti in pausa** (pause) keeps the calls without alerting; **Nuovo indirizzo** (new address) makes another and the old one stops answering at once; **Elimina** removes the check and its history.
- **The projects' scheduled tasks** appear by themselves, under **Attività dei progetti**, read-only: their state comes from their runs. On the project page, in **Impostazioni › Automazioni**, the project's checks sit under its tasks, with **Aggiungi** (add).
- **Permissions.** Whoever holds the **Monitor** permission sees every check of the server; anyone else the checks of the projects they can see. Creating, editing, pausing, renewing the address and deleting need manage on the project; for a check with no project, the owner. The address is shown only to whoever may manage the check.
- **Security.** The address holds a random 128-bit secret whose only power is marking that check. A wrong secret answers `not found` and writes nothing; past 60 calls a minute per check, or 30 wrong secrets a minute from the same address, it answers 429. The address ends up in the access logs of the nginx in front of the panel: if it leaked, **Nuovo indirizzo**. A script that prints secrets sends them in the calls' text: only whoever reads the project's logs sees it, and never the notifications.
- **Projects and servers.** A check outlives its project: with the project in the [trash](operations.md#the-trash) it stays alive, marked «nel cestino», and does not go down because of it; once the project is deleted for good it stays, with no project, and its address keeps answering. In a cluster every check lives on the server that created it, and the address points there; the page shows the checks of every server, each under its name. Over the API they are `/api/heartbeats` (see [MCP](mcp.md)).
