[← RunPanel](../../README.md) · [Italiano](../it/operations.md) · **English**

---

# Operations

Everything below concerns the server selected in the bar: with [several servers](multi-server.md) each has its own autostart, cleanup and update.

## Autostart

**Salute › Avvio automatico** (health, autostart) says what the machine already does at boot and generates what is missing:

- a **systemd unit** with absolute paths, after and requiring `docker.service`. If the panel runs as root it installs it, otherwise it shows a block to paste;
- where there is no systemd, a supervised **`@reboot` script**, which the panel adds to the user's crontab itself. Its output goes to `logs/autostart.log`.

The panel never runs `systemctl start`, which would put a second panel on the same port. The unit has `KillMode=process`, so `systemctl stop runpanel` does not stop PM2 or the native apps it supervises; Docker containers are not involved.

The page also checks what a reboot really needs: Docker enabled at boot (**Abilita** button) and PM2's process list saved (**pm2 save** button) when PM2 runs at least one app. Without them, after a reboot the panel comes back and the apps do not.

After a reboot, what was on and what stopped by itself comes back. A project or service stopped by hand stays stopped, and an [app that sleeps](domains.md#apps-that-sleep) stays asleep: the first visit wakes it.

Every project and service has a switch, an order, a delay and whether to wait for it to be ready before moving on, at most one minute: a service when its engine answers, a project when it passes the health check of its last deploy (or, with the health check off, when the process is up). By default services come back and are waited for, projects do not; services always start before projects. At boot the panel waits 20 seconds for Docker to restart what it knows about, then starts only what is still down, 2 seconds apart, never triggering a build. **Simula** (simulate) shows what it would do, **Esegui ora** (run now) does it.

Status in the lists is rechecked every half minute and after the reconcile: a project can turn **Fermo** (stopped) without anyone stopping it just then, meaning it was already down. The check never starts or stops anything, and needs two agreeing readings before marking stopped something that was up.

## Scheduled restart

The **Riavvio programmato** section is in the project's settings and on the service page. Pick a ready interval (every night at 04:00, every Sunday, every 6 hours, every hour) or a five-field cron expression, with a preview of the next three restarts.

Times are in the **panel's timezone** (**Impostazioni › Pannello**, the same as backups); until you set it, UTC, and the page says so. Changing it recomputes pending restarts at once.

At the scheduled time:

- **Running**: restarted. A project comes back from its last successful deploy, with the linked services' variables.
- **Stopped by you**: left stopped.
- **Crashed on its own**: **one attempt** to bring it back, retried only if it comes up and falls again.
- **Deploy in progress** or **last deploy failed**: skipped.
- **Dormiente** (asleep): skipped, without waking it. The first visit wakes it.

The page shows the last occurrence and what it did. If the panel was off at the scheduled time, the restart happens once as soon as it is back, even if several were missed. With notifications on, every restart performed or failed sends a message; skips do not.

## Freeing space

**Salute › Spazio disco** (Docker cleanup) shows how much Docker uses and what can be reclaimed. **Pulisci ora** (clean now) removes only what can be recreated, never volumes or data:

- old versions of project images, beyond those kept for rollback (2 per project by default);
- unnamed images no container uses, build leftovers including compose's;
- RunPanel's orphan containers, images and networks, including compose images of a deleted project;
- build cache: all of it, or only what is older than a week. All of it frees more, but every project's next build starts from scratch.

An option, off by default, removes **every image no container uses**, including those RunPanel did not create (old databases, base images, other Docker projects). They are pulled again when needed, but an image built by hand and never pushed would be lost: that is why it asks to confirm. Versions kept for rollback stay.

The space freed is measured on Docker's usage before and after. Orphan volumes are removed only from the **Risorse orfane** (orphan resources) panel, because they hold data.

Every 6 hours the panel does the safe part by itself: image retention, its own unnamed images, and build cache older than a week. Deleting a Compose project also removes the images compose built, and every container the panel starts has its log capped at three 10 MB files (from the next deploy or recreation; for Compose your file decides).

What is in the [trash](#the-trash) still takes room: the page says so at the top («Nel cestino: 3.2 GB») and links to the trash, where it is emptied.

## The trash

Deleting a project or a database no longer takes it off the server at once: it goes to the **trash** (Cestino) for 7 days. It stops and leaves the lists and nginx, but code, data, volumes, images and backups stay, and until the date shown **Ripristina** (restore) puts it back as it was with one click. After 7 days the clean-up, which runs every 6 hours with Docker's, deletes it for good.

- **Where**: the **Cestino** page (`/trash`), with a «Cestino · 2» link at the bottom of Progetti and Database when it holds something, from the search (**Ctrl K**) and from **Salute › Spazio disco**. Each entry shows name, kind, who deleted it and when, the room it takes and the day it goes for good. In expert mode also what is kept, part by part: containers, volumes and images with their size, code, ports and slugs held.
- **Going in**: the app stops as with **Ferma** (a native app leaves PM2, so it does not come back when the server restarts); autostart, auto-deploy, the scheduled restart, scheduled tasks and a planned maintenance are switched off; the port's gate closes; the files holding the variables in clear are removed (a start writes them again); an open uptime incident closes as «paused». Pull request previews are deleted for real, as before, and come back with the next push; the staging copy goes to the trash with production, in the same entry.
- **Kept taken**: port, slug and the technical name of databases. A new project or database with the same name gets «C'è un progetto con questo nome nel cestino: ripristinalo o eliminalo per sempre». **Addresses** are freed at once instead, because whoever rebuilds a project nearly always wants the same name; certificates stay on disk until the delete for good.
- **While it waits** nothing restarts, deploys, checks or backs it up: backup schedules skip it saying «nel cestino», a GitHub push is ignored, its badges answer as switched off, a sleeping app does not wake, the Telegram bot does not see it. Cron checks stay alive (the cron runs outside the panel) but do not go down because of it. A direct link opens «Negozio è nel cestino dal 2 dicembre. Si elimina per sempre il 9 dicembre» with **Ripristina**.
- **Ripristina** puts back the settings, the addresses still free (with their domain still there), the databases (first), links again those you had detached if nobody took them, and starts the app again from its last deploy if it was running: no build. The outcome says what did not come back, for example «shop.esempio.it ora è di «Shop nuovo»: «Negozio» torna senza quell'indirizzo», a shared variable group deleted meanwhile or a folder that is gone.
- **Elimina per sempre** (delete for good, from an entry of the trash, or **Elimina subito per sempre** in the danger zone) does exactly what deleting did before the trash, with the name to type. **Svuota il cestino** (empty the trash) is the owner's, and asks for «svuota». Both work **only from the panel in a browser**: with an API token or through MCP they answer 403.
- **Notifications**: the day before an entry goes for good, «Domani si elimina per sempre» (event **Il cestino sta per eliminare qualcosa**, on by default), and once if the clean-up fails to delete it. The disk-space alert also says how much the trash takes.
- **Several servers**: each server has its own trash and its own clean-up; the page shows them all, each under its name, and one that is off shows as unreachable. See [Several servers](multi-server.md).
- **Moved to another server**: a project moved with [Sposta su un altro server](multi-server.md#moving-a-project-to-another-server) stays here in the trash with «Spostato su «or» il 2 dicembre» (moved to or on 2 December). Restoring it asks one more confirmation, since it already runs there; deleting it for good leaves the permissions alone, which hold for the same project on the other server too.
- **Permissions**: seeing, restoring and deleting an entry for good needs manage on the project or database; whoever cannot see it gets a 404, as for something that does not exist.

## Security check

**Salute › Sicurezza** (security) says how the server is defended and what to fix. The panel looks by itself every 6 hours, the first time 5 minutes after it starts; **Ricontrolla** (check again) looks again, at most once a minute. Opening the page runs no command: it shows the last check. It is for whoever holds the **Diagnostica** permission, and Diagnostics gains a **Sicurezza** row saying how many points there are to fix.

What it checks:

- SSH login as root and with a password;
- the firewall (ufw, firewalld, nftables);
- ports open to the outside, against the expected ones: SSH, the panel, 80 and 443 (a web server, the panel's nginx or another), the projects, databases behind access rules. A database open to everyone is red, even one the panel created: Docker opens the port even when the firewall closes it, and the fix is **Chi può collegarsi** (who can connect) on the database's page;
- pending security updates, and a reboot an update asked for;
- fail2ban and automatic updates;
- the panel in clear text: a public address in `http://`, the panel's port open on a public IP, the page itself opened over http from outside;
- Docker exposed: listening on TCP, its socket writable by everyone, projects mounting `/var/run/docker.sock`;
- the permissions of the data folder.

Every item gives its verdict and why it matters, then one of three things:

- **Correggi** (fix), for the owner only, after a confirmation that says what will happen: data folder at 0700 and the panel's files at 0600 (without root too), fail2ban switched on, automatic updates switched on (these two need root; never an automatic reboot). The activity log records it.
- **Commands to paste**, for the owner, under **Avanzate**. SSH, the firewall, updates, reboots and Docker on TCP are never fixed with a click:
  - SSH: the file `/etc/ssh/sshd_config.d/00-runpanel.conf`, read before the `50-cloud-init.conf` many Ubuntu images carry (the first value wins), then `sshd -t` and `systemctl reload ssh` (`sshd` on RHEL), never `restart`. They are offered only when the panel finds an SSH key for root or for a sudo user, and root keeps logging in with a key (`prohibit-password`). Log in with the key from a second terminal first, and keep the open one;
  - firewall: first an `allow` for every SSH port, the panel, 80 and 443 and the projects' ports, then `enable`, always last. When the panel does not know which port SSH listens on, it gives no commands;
  - a reboot is a command, never a button: **Avvio automatico** says what will come back;
  - the panel's direct port is the way back in when the HTTPS name does not answer: the panel never closes it, but offers a firewall rule that keeps it for your address only.
- **Accetta il rischio** (accept the risk), for the owner only, with a note: the item moves to **Accettati**, stops counting and sends no alerts. **Non accettare più** puts it back among the points to fix.

Anyone but the owner sees the verdicts, not the commands or the buttons. In expert mode the evidence (file and line of the SSH settings, lines of `ss`, counts) and the commands are already open.

Without root the panel reads only what anyone may read: items that need root are **not verifiable**, grey and never green, and fixes become commands to paste. In a container the checks would look at the container, not the server, and every item is grey. It recognises Debian, Ubuntu, RHEL and its derivatives, and Fedora; elsewhere updates and reboots are not verifiable.

When a check turns red, the **Un problema grave di sicurezza del server** notification goes out, off by default, at most once a day per check ([Notifications](notifications.md)). With [several servers](multi-server.md) each server checks itself, and the page shows one block per server.

## Updating the panel

RunPanel runs from a git clone of its repository. The version shown is `v0.1.0+125`, where the number is the mainline commit count (on a shallow clone, the SHA). At intervals (1, 6 or 24 hours, chosen on the page) it runs `git fetch` and compares; for a private repository it uses the panel's GitHub token. **It never applies anything by itself**: when the branch moves a strip appears at the top of the pages with the **Aggiorna** (update) button, and **Impostazioni › Aggiornamenti** lists the commits. With several servers, strip and page follow the selected server: to update a node, select it.

After **Aggiorna**, the panel:

1. fetches the commits and, if you turned it on, checks the signature;
2. copies the SQLite store with `VACUUM INTO` (a Postgres store is not copied);
3. aligns the checkout with `git reset --hard` and `git clean -fd`: uncommitted local changes are lost, while ignored files (`data/`, `node_modules/`, `.next`) and `.env*` stay, and the log lists what is removed;
4. installs dependencies and builds the new version into `.next-update`, without touching the running one;
5. swaps the folders with two renames (the old one goes to `.next-old`) and exits with code 75: systemd (`Restart=always`) or the `@reboot` script brings it back.

A minute after a successful restart, `.next-old` and the store copy are deleted. If something fails before the swap, checkout and dependencies go back as they were and the panel keeps running the previous version.

The update is refused if the panel is not a git clone with an https or ssh `origin` remote, if HEAD is detached, if it runs in development mode, in a container or on Windows, with less than 2 GB free, or while a deploy, backup or restore runs (checked again after the build). Without a supervisor the button becomes **Prepara** (prepare): the new version is built, but the swap and the restart remain two commands to run by hand.

**Commit signatures.** Optional and off by default: the Updates page can require commits signed by allowed GPG or SSH keys (**Firmatari ammessi**, for SSH).

If the panel did not come back, the commands to restore the previous version are in `<dataDir>/panel-update.json` and in the supervisor's log (systemd's journal, or `logs/autostart.log` with the script).

## Installing the panel as an app

The panel installs on a phone and on a computer as an app: it opens from its own icon, full screen and without the browser's bar. On a phone the main sections are in the bar along the bottom, and the rest (server, notifications, account) is under **Altro** (more).

- **Android, and Chrome or Edge on a computer**: **Installa l'app** (install the app) in the account menu (under **Altro** on a phone), or the install icon in the address bar. On a phone the overview also suggests it once, with a card at the bottom.
- **iPhone and iPad**: in Safari tap **Share**, then **Add to Home Screen**. **Installa l'app** shows the steps.
- **HTTPS is required.** No browser installs an app from an address without the padlock (`localhost` is the exception). Opened at `http://<ip>:3000`, **Installa l'app** explains why and leads to **Impostazioni › Generale › Metti il pannello su HTTPS** (put the panel on HTTPS).

A long press on the icon (Android) or a right click (computer) offers the shortcuts **Progetti**, **Backup** and **Nuovo progetto**.

**Notifications on the device.** In **Account › Notifiche push** every account turns them on for the phone or computer it opened the panel from: they arrive with the app closed too, only for what the account may see, and tapping one opens its page. The app's icon shows the number of unread notifications, the bell's own. On iPhone and iPad they reach only the app added to the home screen (iOS 16.4 or later), and they need HTTPS and the browser's permission: the section says what is missing. See [Notifications](notifications.md#on-your-phone-and-computer).

The app always shows live data: pages and API calls come from the server every time, and only the panel's own files, which are renamed with every version, and the icons are kept, so that it opens quickly. With no network, or with the server not answering (for example while it restarts after an update), a page says so and reloads by itself as soon as the server is back. When the panel is updated, the open app shows **Nuova versione del pannello** (new version of the panel) with **Aggiorna**: it reloads only when you press it, so a half-filled form is never lost. Links to other sites open in the browser.

## Notifications

The bell in the top bar collects everything that happens on the server, for every account and only about what it may see. Sending the same events outside the panel — email, Telegram, Discord, Slack, ntfy or a signed webhook — is set up in **Impostazioni › Generale › Notifiche**: what is notified, the channels, the webhook signature and how bursts are kept from becoming noise are in [Notifications](notifications.md).

## Public status page

Every minute the panel asks each app with a port and its health check on whether it answers: two missed answers in a row open an outage, and the project's Overview shows uptime and incidents. The **public status page** shows the same to the people using the apps, without giving them access to the panel. It is optional and stays off until you turn it on.

It is set up in **Impostazioni › Generale › Pagina di stato pubblica** (settings, general, public status page), by the owner only, like the panel's other preferences. Unlike the rest of this page, it belongs to the panel you have open, not to the server selected in the bar.

- **Indirizzo** (address): `<panel address>/status/<path>`. The proposed path is random, twelve letters and digits, so only people given the link find the page. You can pick a memorable one, such as `stato`, but then anyone can reach it by guessing. **Nuovo indirizzo** (new address) generates another one: the old one stops working when you save. The page answers wherever the panel does, its HTTPS address included, and the link to copy uses the panel's public address when one is set.
- **Titolo** and **messaggio** (title and message): the message is optional and shown at the top of the page as typed, for instance to announce maintenance.
- **Progetti** (projects): which ones appear, in what order and under what name. The proposed name is the project's name in the panel: you confirm or change it, and from then on it stays what you wrote, even if the project is renamed. Next to a project the check does not ask (health check off, no port, app stopped) the panel says what the page will show. An [app that sleeps](domains.md#apps-that-sleep) shows as **Operativo** (operational): the first visit wakes it.
- **Motori di ricerca** (search engines): off by default; the page asks not to be indexed.

The page says in one sentence how things are and, for each project, its state (**Operativo** — up, **Non risponde** — not answering, **In aggiornamento** — being updated, during a deploy or a restart, **Nessun dato** — no data, when there are no recent checks), uptime over the last 24 hours and 30 days, one bar per day, and the outages of the last 30 days with start, end and length. Times are in the panel's time zone, which the page names. It never shows the projects' internal names, ports, paths, addresses, servers or the technical reason for an outage: only the title, the message and the names you wrote. It works on a phone, light and dark, and without JavaScript.

Off, or at a wrong path, it answers **Pagina non trovata** (page not found), exactly like an address that does not exist: guessing does not reveal that the page is there. If you are the owner and signed in, the link of a page that is off opens a preview, marked as such, that only you see. The figures are recomputed at most every 30 seconds however many people visit, and an open page refreshes itself every minute. Turning the page on or off and changing it is recorded in the activity log. The link can also be copied from the check's card in the Overview of each project of this server that is on the page.

With [several servers](multi-server.md) the page can also show projects of linked servers: each one checks its own apps, and the panel asks each of them, with a signed request and at most every 30 seconds, for only the public state of the chosen projects. If a server does not answer, its projects show as **Nessun dato**; a deleted project disappears from the page. For projects of other servers the link does not appear on their card: copy it from the settings.

## Badges and the «Deploy su RunPanel» link

Two badges for a repository's README: how the **last deploy** went (`deploy | passing`, `failing`, `running` or `none`) and the **uptime** of the last 30 days (`uptime 30d | 99.95%`, `n/a` without data). The uptime's colour follows the status page's thresholds: green from 99.95%, yellow from 99%, red below. They stay off until you switch them on, project by project, in **Impostazioni › Badge e link** (settings, badges and link); changing them needs the permission to change the project's settings. Whoever can only see the project sees whether they are on, not their addresses.

- **Copia per il README** (copy for the README) copies the Markdown of the badges that are on. Whoever has the address sees only the state or the percentage: not the project's name, nor the server, nor the commit.
- A deploy waiting for its CI or skipped does not count: the badge shows the last real deploy. An [app asleep](domains.md#apps-that-sleep) does not lower the uptime.
- In expert mode: the badges' language (Italian or English, the README reader's), the uptime over 24 hours or 30 days, the addresses, the Markdown and the HTML, and **Rigenera l'indirizzo** (new address), which stops the badges already published at once. When the project is on the public status page, the uptime badge leads there.
- A badge that is off, a wrong address and a deleted project answer the same way: a grey «non disponibile» (not available) badge. GitHub keeps a badge in its cache for a few minutes.
- When the panel's address is private (localhost, a local network) GitHub cannot reach it and the badge does not show: set the panel's public address in **Impostazioni › Generale**.
- With [several servers](multi-server.md) a badge's address always goes through the panel you copied it from, which asks the project's server for its value with a signed request: a linked server does not have to be reachable from outside. When that server does not answer the badge is grey.

In the same section, under **Link «Deploy su RunPanel»**, there is a README button that opens this panel's new project wizard with repository, branch and runtime already filled in (starting from the project's own, and editable). Whoever opens it needs an account on the panel, and the link creates nothing: it opens the wizard to check, see [Creating a project](deploy.md#creating-a-project). In a public README it makes the panel's address known.

Switching the badges on or off and renewing their address go to the activity log; the badges' requests do not, and write nothing.

The project's configuration backup carries the badges' settings, never their address. A restore that switches them back on, on a project that had them all off, makes a new address; when a badge is already on, the address stays the same.

## App errors

Apps send their errors to the panel with the Sentry SDK they already use (Node, Python, the browser and the other official SDKs), and the panel groups them in the project's **Errori** (errors) tab, between Log and Variabili. No outside service: the errors stay on this server. Collecting is off until whoever manages the project presses **Attiva la raccolta** (switch on collecting), and until then only they see the tab.

- **Passa SENTRY_DSN all'app** (hand SENTRY_DSN to the app), off by default: from the next deploy or restart the app receives `SENTRY_DSN`, `SENTRY_RELEASE` (the commit, or the deploy's id for a project from a ZIP) and `SENTRY_ENVIRONMENT` (`production`, `staging` or `preview-<number>`). The Node and Python SDKs read them by themselves: `Sentry.init()` is enough. A `SENTRY_DSN` written in the variables of the project or of a group always wins, and the tab says so. For the browser you pick the build variable (`NEXT_PUBLIC_SENTRY_DSN`, `VITE_SENTRY_DSN`, `PUBLIC_SENTRY_DSN`), proposed from the framework: it needs the panel's public address over HTTPS (**Impostazioni › Generale**).
- Until something arrives, the tab shows the code to paste for Node, Python and the browser, and **Manda un errore di prova** (send a test error), which takes the same way as the SDKs.
- Errors that are the same are one row: same type and same places in the app's code, without line numbers and without the hashes of bundles, or the `fingerprint` the app chooses. Each row says where it happens (`checkout() · src/cart.ts`), how many events in all and in the last 24 hours, with a bar per hour, when it first and last appeared, and the release. Filters **Da guardare** (to look at), **Risolti** (resolved), **Ignorati** (ignored), **Tutti** (all), the environment and a text search.
- The detail shows the message, the chained exceptions, the stack with the app's own places and the lines of code when the SDK sends them, what happened just before (the last 50 breadcrumbs), the request, the user (id and name only), the tags and «Comparso con il deploy abc1234» (appeared with deploy abc1234). You can step through the events kept.
- **Risolvi** (resolve), **Risolvi al prossimo deploy** (resolve at the next deploy: it comes back as a regression only after a deploy that worked), **Ignora** (ignore: counted, never notified) and **Riapri** (reopen) are open to whoever may start and stop the project. **Crea un appunto** (create a note) opens a «fix» note in the [notes](mcp.md#notes), signed by whoever creates it and ready for the AI assistant; **Elimina** (delete) removes the error.
- A new error and a resolved one that comes back (**Regressione**, regression) send a notification, for production only and only for real errors, not warnings. A burst of different errors is one message every 15 minutes, saying how many more arrived.
- Staging and previews show their production's errors, filtered on their own environment.

Before anything is stored, the panel removes cookies, the request's body, the headers that authenticate, IP addresses and emails, the stack's local variables, the values of keys named like password, token, secret, key or card, credentials in addresses, tokens, private keys, card numbers and the values of the project's variables. **Scarica JSON** (download JSON), the note and the MCP read the event already cleaned too.

In expert mode, or by opening **Avanzate**: the whole DSN and its key, the address the app uses (**Automatico** uses the public address when it is HTTPS, otherwise the panel's port on this machine, which a container reaches as `host.docker.internal`), the origins a browser may send from besides the project's names, how long errors are kept (7, 30 or 90 days), **Nuova chiave** (new key), which stops the old one at once, and **Svuota** (empty).

**Tunnel sul nome dell'app** (tunnel on the app's name), off by default, also in **Avanzate**: every name of the project gets the address `/_runpanel/errors` in nginx, which hands the errors to the panel on this machine without cookies or password. In the app you add `tunnel: "/_runpanel/errors"` to `Sentry.init`: the browser sends its errors to the very site it is showing, so no CORS, fewer ad-blockers in the way, and the panel may stay private, with no public HTTPS address. These requests do not count in the traffic statistics and do not wake an app that sleeps.

Limits: 100 events a minute per project, 600 for the whole panel, 1 MB per event; past them the SDK gets a 429 and slows down by itself, and the tab says how many were dropped. Kept: 50 events per error besides the first, 50 MB of events per project and 500 errors per environment; when full, the oldest resolved and ignored go first. Performance data, sessions, replays, profiles and logs are not kept, and the SDK stops sending them. There are no source maps yet: a browser error shows minified code.

The settings go to the activity log and to the project's configuration backup, never the key nor the errors collected. With [several servers](multi-server.md) each server receives the errors of its own projects.
