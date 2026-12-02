[← RunPanel](../../README.md) · [Italiano](../it/novita.md) · **English**

---

# What's new

For people already using the panel: where things moved and what was added. Nothing has to be redone: projects, databases, backups and users stay as they are, and the old page addresses still lead where they should.

## The menu

- **Salute** (health) holds Monitor, Diagnostica, Avvio automatico and Spazio disco (formerly under *Sistema*).
- **Team** holds Utenti and Registro attività (formerly under *Accesso*).
- **Impostazioni** (settings) holds Generale (the panel's preferences), Account, GitHub, AI e API, Aggiornamenti and Server collegati.
- **Domini** (domains) has its own entry.
- **Expert mode** (from the account menu or **Impostazioni › Account**) shows technical details and opens the "Avanzate" sections. Off, the panel talks about what the app does rather than ports and runtimes.
- Search (**Ctrl K**) opens pages, projects and databases and runs the most common actions.

## On a phone, like an app

- **It installs**: **Installa l'app** (install the app; in the account menu, or under **Altro** on a phone) puts it on the home screen and in the computer's app menu; it opens full screen, with the shortcuts Progetti, Backup and Nuovo progetto. On an iPhone it is three taps from Share, and the panel shows them. HTTPS is required: on an address without the padlock the panel explains how to get one. See [Installing the panel as an app](operations.md#installing-the-panel-as-an-app).
- **A bar along the bottom**: Panoramica, Progetti, Database, Backup and **Altro** (more), which opens a sheet with the rest of the menu, the server, notifications and the account. The top keeps the title, search and, on detail pages, the arrow back.
- **Sheets from the bottom**: confirmations and forms open as sheets rising from the edge, with their buttons under the thumb, and close by dragging them down (not once something has been typed). The "⋯" menus become a full-width list of actions.
- Tabs scroll sideways and keep the open one in view, fields no longer zoom the page on an iPhone, and toasts no longer end up under the bar.
- **Always live**: the app never shows stale data. With no network it says so, and after a panel update it offers **Aggiorna** (update) instead of reloading by itself.
- **Push notifications**: in **Account › Notifiche push** everyone turns them on on their own devices, chooses for each which events to receive and tries it with one tap. They arrive with the panel closed too, only for what the account may see, one per project, and open the right page; the app's icon shows the number of unread notifications. On iPhone, from the home-screen app. See [On your phone and computer](notifications.md#on-your-phone-and-computer).

## New project

Three steps, and the project is created only at the end: source (GitHub, or a ZIP dropped on the page), a review of what the panel recognised (for example *Next.js · porta 3000*), and going online with the first deploy followed live. A database the app needs is created and linked along with it; variables are pasted from a `.env`; an address is picked from the configured domains. If a step fails, nothing is left half-made. See [Deploying a project](deploy.md#creating-a-project).

## Ready-made apps

**Nuovo progetto › Da un modello** (from a template) opens a catalogue of one-click apps: n8n, WordPress, Uptime Kuma, Umami, Ghost, Vaultwarden, Gitea and MinIO. The panel asks only what is needed, generates the passwords (shown once, to copy), picks a free port, creates the database when the app wants one and runs the first deploy. Afterwards it is an ordinary Compose project. See [Deploying a project](deploy.md).

## The project page

- It opens on **Panoramica** (overview): the state in one sentence and the next thing to do, the last deploy, resources and charts, uptime, addresses, linked databases.
- Tabs **Traffico** (traffic, for projects with a port, see below), **Deploy** (with **Ripristina** on earlier versions and **Annulla** on the deploy in progress), **Log**, **Variabili**, **Appunti**, **File**, **Terminale**, **Impostazioni**.
- **Notes, new**: a list of things to fix and to add for every project, each with where it stands. An AI assistant connected over MCP reads it and does it in the code: in Claude Code, `/mcp__runpanel__appunti` in the project's folder is enough. Each note goes to **In corso** (in progress), then to **Fatto** (done) with what was changed, or to **Serve una risposta** (needs an answer) with a question. See [Notes](mcp.md#notes).
- Settings have a side menu (Generale, Sorgente, Build e avvio, Indirizzi, Manutenzione, Rete, Risorse, Automazioni, Backup, Avanzate, Permessi, Zona pericolosa) and a single save bar. The old "Aggiungi al progetto › App" path is gone: the source is changed from **Impostazioni › Sorgente**.
- A failed deploy states its cause and the fix in words; for Docker projects, when the new version does not answer, the previous one comes back online by itself. Native projects can turn it on, see below.
- **One folder per version, new and to be tried** (native projects from GitHub, on Linux): off by default, turned on per project with **Se non risponde, rimetti online la versione precedente** (Impostazioni › Build e avvio, marked **Nuovo**). From then on every deploy prepares the new version in `data/releases/<slug>/<id>` while the old one stays online, and if the new one does not answer the previous one comes back. SQLite databases, uploads and the other files the app writes stay in the project folder, shared between versions; the **File** tab, scheduled tasks and Restart follow the running version. The first deploy after turning it on prepares the folders and the return works from the second: trying it first on a less important project is a good idea. Updating the panel changes nothing for existing projects, and switching it off puts the deploy back in the project folder with nothing to move. See [Going back to the previous version](deploy.md#going-back-to-the-previous-version).
- **Deploys without downtime, new** (Docker projects with an address): off by default, turned on per project with **Deploy senza interruzioni** (Impostazioni › Build e avvio, marked **Nuovo**). The new version starts beside the one online, on an internal port of its own; once it passes the health check nginx moves to it with a configuration checked by `nginx -t`, and the old one stops after finishing its requests. If the new one does not answer, or nginx refuses the switch, the version online is never touched. The app is then reached through its addresses only, and for a few seconds two copies run on the same volumes. See [Deploys without downtime](deploy.md#deploys-without-downtime).
- From **Altro**: Duplica, Esporta configurazione, Vedi attività. An exported configuration is imported from the wizard in expert mode.
- **Variabili**: a table or a `.env` text view, paste a `.env` choosing whether to overwrite or skip existing keys, values hidden until shown, the error on the row that is wrong, linked databases' variables with where they come from, and **Salva e ridistribuisci** (save and redeploy).
- **Scheduled tasks** (Impostazioni › Automazioni): a command with a schedule, run in the project ("every night at 3, clear the cache"), with history, output and outcome of every run, "Esegui ora" (run now), a time limit and an alert when it fails. It never runs twice at once nor during a deploy.
- **Log**: search, errors only, pause, download. The panel keeps each app's log on disk, rotated, and it can be searched after a restart too.

## More than one GitHub account

The **GitHub** page connects several accounts (personal, work, an organisation's): the wizard lists the repositories of all of them, and each project goes through the one chosen in **Impostazioni › Sorgente**, or automatically through the one that owns the repository, or the default one. The token that was already there becomes the default account, with nothing to do. See [More than one GitHub account](deploy.md#more-than-one-github-account).

## Automatic deploys: green CI and monorepos

- **Wait for the CI, new** (**Impostazioni › Automazioni › Deploy automatico**, off by default): a push is deployed only when GitHub's checks on the commit are all green, and exactly that commit goes online. Meanwhile the Deploy tab shows it **In attesa della CI** (waiting for the CI), with **Deploy adesso** and **Annulla**; with a red CI or a timeout it becomes **Saltato** (skipped), with the failed checks and a "Deploy non eseguito" notification. **Deploy quando la CI è verde**, in the **Altro** menu, makes a manual deploy wait too. It needs a token that can read the CI: the section says whether it does. See [Waiting for the CI](automation.md#waiting-for-the-ci).
- **Monorepos, new**: **Cartella dell'app** (app folder; **Impostazioni › Build e avvio**, and in the wizard under **Personalizza**) builds and starts the app from a subfolder of the repository, for example `apps/web`, with every runtime. **Cartelle osservate** (watched folders, in **Deploy automatico**) starts the automatic deploy only when the push changes the app: the other pushes become **Saltato** rows with the reason. Empty, everything stays as before. See [Monorepo](deploy.md#monorepo-the-app-folder) and [Watched folders](automation.md#watched-folders).

## Staging and pull request previews

- **Staging** (**Altro › Crea staging**): a copy of production on another branch (`staging` or `develop`), created in one step with its own port, address and resources. It inherits production's variables under its own — never those reading production's databases — and follows production's permissions. The project page shows the environments as a switch at the top.
- **Promuovi in produzione**: deploys on production exactly the commit staging runs, after a confirmation with the commit, its author and date, and the variables the two do not share; through production's own deploy, rollback and zero-downtime switch.
- **Anteprime delle pull request** (**Impostazioni › Anteprime**, off by default): a preview per pull request opened against production's branch, at `pr-<n>.<domain>` or an instant address, removed when the pull request closes; at most 3 at once and stopped after 7 idle days by default. Pull requests from forks wait for an approval of each commit. Production cannot be deleted while it has environments, unless they go with it. See [Staging and pull request previews](environments.md).

## Shared variables

- **Variabili condivise** (in the menu, next to Database): named groups of encrypted variables — SMTP credentials, an API key — that several projects receive and that are changed in one place. A group's page lists the projects that use it and, after a change, offers **Ridistribuisci i progetti interessati** (redeploy the affected projects).
- A project attaches groups from the **Variabili** tab, in the order it wants. The project's own variables win over the groups, a later group over an earlier one, and an enabled database link still wins over everything, as before. **Cosa riceve l'app** (what the app receives) shows every variable once, with where it comes from, what it replaces and the conflicts between groups.
- **References**: a value can read another one — `${{ shared.smtp.HOST }}`, `${{ db.cache.url }}`, `${{ project.api.url }}` — resolved at every deploy and restart. One that does not resolve stops the deploy before anything is touched, naming the variable: an empty value never reaches the app.
- A new **Variabili condivise** permission reads, edits and attaches groups; a reference may only point at what whoever writes it could read. Groups belong to one server: a project uses those of the server it runs on. See [Shared variables](deploy.md#shared-variables).

## Variables history

- Every save that changes the variables of a project, of its previews or of a shared group leaves a version. **Cronologia** (history), in the Variables tab (and on a group's page, and in Settings › Anteprime), says who changed what and when; a change made by an assistant with a token carries the token's name.
- An open version shows the names added, removed and changed, with the values before and after hidden; **Mostra i valori** (show values) only for whoever may already see them.
- **Ripristina questa versione** (restore this version) shows what changes compared with now and becomes a new version, with the same checks as a save. It applies from the next deploy or restart.
- The last 50 versions are kept, encrypted. **Svuota la cronologia** (empty the history) also removes from there a secret you deleted from the variables.
- Nothing to do after the update: on the first change the panel also records the variables as they were. See [Variables history](deploy.md#variables-history).

## Missing variables and failed deploys

- **Missing variables, new**: when the repository has a `.env.example`, the deploy log says which of its variables the app does not receive, and the Variables tab lists them with **Aggiungi** (add) and **Ignora** (ignore); the tab's name carries the count, "Variabili · 2 mancanti". **Blocca il deploy se mancano** (stop the deploy when they are missing), off by default, stops the deploy before the build, with the app online untouched. A `runpanel.json` can add names with `variables.required` and spare others with `variables.optional`. Only names are ever read: the file's values are never stored or shown. The new project wizard offers the file's names empty, to fill in. See [Missing variables](deploy.md#missing-variables).
- **A note for every failed deploy, new**: a deploy that fails opens a note signed RunPanel in the Appunti tab, with the cause, the phase, the commit, the error and the last lines of the log with every variable's value taken out — what an AI assistant needs to fix it. New failures update the same note, the first deploy of the branch that works closes it. Causes fixed in the panel (a missing variable, the repository's access, the branch, memory) open a «Nota» so the assistant leaves the code alone. **Automatico** by default: only for projects that already have a note a person wrote; **Sempre** or **Mai** in the Appunti tab. See [When a deploy fails](mcp.md#when-a-deploy-fails).

## The database page

The same header as the project page and tabs Panoramica, Connessione, Console, **Dati** (data), Database interni, Backup, Impostazioni. **Dati** shows tables and rows (PostgreSQL, MySQL), keys (Redis) and documents (MongoDB), and runs queries: always read-only, with a row and a time limit, and every read goes to the activity log. On creation the panel proposes the name and a free port. The Nginx, Apache and Caddy cards, which did nothing, are gone.

## README badges and the «Deploy su RunPanel» link

Each project's **Impostazioni › Badge e link** (settings, badges and link) switches on two badges for its README: the last deploy (passing, failing, running) and the uptime of the last 30 days. They stay off until you switch them on, **Copia per il README** gives the Markdown ready to paste, and whoever has the address sees only the state or the percentage. The same section has the «Deploy su RunPanel» link, which opens the new project wizard filled in with a repository: it creates nothing by itself. See [Badges and link](operations.md#badges-and-the-deploy-su-runpanel-link).

## MariaDB and Valkey

**Database › Nuovo** has two more engines under **Altri motori** (other engines): **MariaDB**, compatible with MySQL, and **Valkey**, compatible with Redis and open source under the BSD licence. The app gets the same variable as always (`DATABASE_URL` or `REDIS_URL`), and Console, Dati, Database interni and Backup work as for MySQL and Redis. A Redis backup up to 7.2 can also be restored into a Valkey. If you go back to an older panel, the volumes of a MariaDB or a Valkey with no project show up as orphans in **Spazio disco** (disk space): do not delete them. See [MariaDB and Valkey](databases.md#mariadb-and-valkey).

## The trash

**Deleting a project or a database now moves it to the trash** (Cestino) for 7 days: it stops and leaves the lists and nginx, but code, data, volumes and backups stay, and **Ripristina** (restore) puts it back as it was with one click (settings, addresses still free, databases, the app started again if it was running). Right after a delete, **Annulla** (undo) shows up. After 7 days it is deleted for good by itself, and the day before a notification says so. **Elimina subito per sempre** (delete now, for good), with the name to type, does what deleting did before. The **Cestino** page opens from the «Cestino · 2» link at the bottom of Progetti and Database, from the search and from **Spazio disco**. Its name and port stay taken while it is in the trash; addresses are freed at once. See [The trash](operations.md#the-trash).

**For API and MCP users**: `DELETE /api/projects/{id}` and `DELETE /api/services/{id}` **no longer delete at once**: they move to the trash and answer with `trashed: true`, `trashId` and `purgeAfter` (when it goes for good). The delete of before needs `?permanent=1&confirm=<name>`, and only from a browser session: with a token, and so through MCP, it answers 403. A project in the trash answers 410 with `code: "in_trash"` to any other request. A script that deleted things to free space must now empty the trash from the panel, or wait the 7 days. See [MCP and API](mcp.md#limits).

## Addresses and HTTPS

An address is added from the project page: the panel shows the DNS record to create, checks it live and requests the certificate only once DNS is ready. Each address shows its certificate state; the domain can bring its `www` along. See [Domains](domains.md).

- **The panel on HTTPS**: from **Impostazioni › Generale** give it a name on your domain; the panel checks DNS and the certificate, tries the new address, and only then offers to use it as the public address. The usual port keeps working, and "Disattiva" puts everything back.
- **Instant address**: a project without a domain can get a name like `project.1-2-3-4.sslip.io` right away, HTTP only (the service is shared and does not allow dependable certificates): handy for a test, not for real use.
- **Maintenance page**: when the app does not answer, visitors see a polished page instead of nginx's "502 Bad Gateway" — on by default, sent as 503 for search engines, and it reloads by itself as soon as the site is back. **Impostazioni › Manutenzione** sets everything with a live preview: themes and colours (dark version included), background, typeface, illustration, logo, words in Italian, English or automatic, buttons, or an HTML page of your own. **Metti in manutenzione** closes the site to everyone even with the app running, with a note and an expected end, and a secret link to see it meanwhile. See [Maintenance page](domains.md#maintenance-page).

## Metrics and Monitor

History of CPU, memory, disk and network for the server, projects and databases, with 1-hour, 24-hour and 7-day charts; alerts when CPU or RAM stay above 90% for 5 minutes; a check every minute that apps answer, with uptime and incidents. The Monitor sorts, and shows Compose containers and the ones the panel does not manage.

**Deploys on the charts, new**: every chart of a project (resource use, response time, traffic) has a thin line for each deploy of the period, green when it worked, red when it failed, amber when it failed but the previous version stayed online, grey and dashed while it runs; a light band covers the build. A red dot at the top marks a crash, a grey one a scheduled restart. Hovering a chart, the point next to a deploy names it; a tap on the line, or Enter on the point, offers **Apri il deploy** (open the deploy), which leads to its row in the Deploy tab. Deploys close together become one mark, "3 deploy", and the summary under the chart says them in words: "2 deploy nel periodo, 1 fallito". The Monitor has those of every project you can see, with their names, and the **Deploy sui grafici** switch (deploys on the charts) hides them. Expert mode adds the commit, what started the deploy and how long the build took. See [The project page](deploy.md#the-project-page).

**Cron checks, new**: in **Salute › Cron** every periodic job that runs outside the panel (a crontab, a script, a backup on another machine) gets an address to call at every run, with three `curl` commands ready to paste. When the call does not arrive within the tolerance, a single *Un cron non si fa sentire* alert goes out, and another when it is back to normal; `/start`, `/fail` and the exit code also say whether the job started, is stuck or failed. The projects' scheduled tasks appear in the same list by themselves, and in their dialog **Avvisami anche se non parte** (tell me if it does not start, off by default) alerts when an occurrence is skipped too. A wrong address answers `not found` and writes nothing; after a panel restart the deadlines start again with a whole tolerance. See [Cron checks](automation.md#cron-checks).

**Traffic statistics, new**, off by default: they are turned on per server from **Domini › Statistiche del traffico**. Every project with a port gets the **Traffico** tab, next to Panoramica: visitors, page views, errors, the most viewed pages and the sites people come from, over the last 24 hours, 7 days or 30 days; in expert mode also response times, bots and each address's numbers. All from nginx's log: no cookies and no script in your sites, no IP in the database, visitors estimated and counted day by day. Whoever uses fail2ban turns on **Scrivi anche nel log di nginx** (also write to nginx's log). See [Traffic statistics](domains.md#traffic-statistics).

**Apps that sleep, new**, off by default: from **Impostazioni › Risorse › Mettila a dormire quando nessuno la usa** (put it to sleep when nobody uses it) a project stops after 5–240 minutes without visits (30 by default) and frees memory and CPU. The first visit wakes it: whoever opens the site sees your maintenance page saying «Sto svegliando l'app…» (waking the app up), which reloads by itself as soon as the app answers; an API waits a few seconds and is sent back to the same address. It never falls asleep with a connection open, during a deploy or a task, or without fresh data from the traffic statistics, which have to be on along with an address. The **Dormiente** (asleep) state shows in the header, the lists, the overview and the Monitor; uptime does not count it as down and the status page shows it as **Operativo** (operational). Previews can sleep after 15 minutes, and a failed wake sends the **Un'app dormiente non si è svegliata** notification (a sleeping app did not wake up). See [Apps that sleep](domains.md#apps-that-sleep).

**Public status page**, optional and off by default: an address to give the people using the apps, which opens without signing in and says whether the apps you choose answer, with uptime over the last 24 hours and 30 days and the recent outages. It shows only the title, the message and the names you write, projects of linked servers included; while off, its address answers "Pagina non trovata" (page not found). Set it up in **Impostazioni › Generale**. See [Operations](operations.md#public-status-page).

## Backups

- The one-click nightly backup includes project volumes and uses the default destination.
- The schedule is picked in words ("every day at 03:00", "every Monday"…), with the raw cron under "Avanzate", and the time zone from a list.
- S3 destinations come with ready-made providers (AWS, Cloudflare R2, Backblaze B2, Hetzner, Wasabi, MinIO), are tested before being saved, can be edited and deleted; S3 errors are explained in Italian.
- **Telegram as a destination**: archives go to a private channel the panel creates, or to your Saved Messages, through your own account — linked with the QR code from the app or with number, code and two-step password, using your own app's keys from my.telegram.org. Telegram Premium raises files from 2 to 4 GB, and the panel detects it at every backup; larger archives are split into parts and put back together by the restore. See [Backups](backups.md#telegram).
- **New destinations**: an SFTP server or NAS (Synology, QNAP, Hetzner Storage Box), with a key the panel generates and the server's fingerprint pinned on the first check; a WebDAV folder (Nextcloud, ownCloud, Koofr, pCloud, a NAS's WebDAV); Google Drive, OneDrive, Dropbox and the other services rclone speaks, when rclone is installed on the server. Every archive is uploaded under a provisional name and only gets its own once complete. See [Backups](backups.md#where-they-go).
- **Verifica integrità** (integrity check) on every archive, and a restore checks the archive before touching anything. An archive uploaded from your computer can be restored too.
- Each database's page shows its backups, with "Esegui backup ora" (back up now) and restore.
- **Several copies of every backup** (the 3-2-1 rule): a policy writes the same archive to several destinations, in order — the server's disk, a second disk and a bucket, say —, each with its own retention. When a copy does not arrive the backup stays valid, a warning is sent and the copy can be retried from the run's page; restore, download and integrity check use the first available copy, those on the server first. A local destination can now write to a folder of its own, like a second disk. Existing policies keep their one destination until you add more. See [Backups](backups.md#several-copies-of-every-backup-3-2-1).
- **Archive encryption** (Backup page): with a backup password every new archive leaves the server encrypted whole (`.zip.enc`), manual and safety backups included. The panel opens its own archives by itself, even after a password change; an archive from another server asks for its password when you upload it, and `scripts/decrypt-backup.mjs` decrypts one without the panel. Nothing changes until you set it. See [Backups](backups.md#encryption-with-a-password).
- **Another RunPanel server as a destination**: with two linked servers, each can keep the other's off-site copy, with no third-party account. The copies sit in the other server's data directory, apart from its own backups, and travel with the cluster's signed requests, checked for size and sha256 before they get their name. On every server, **Backup › Copie per altri server** (copies for other servers) shows what it keeps for the others and how much space it takes, with a limit per server and the download to rebuild a lost server. See [Backups](backups.md#another-runpanel-server).

## Notifications

Alerts by email, Telegram, Discord, Slack, ntfy or a signed webhook: each channel picks its events (or "only when something goes wrong") and has "Invia una prova" (send a test). In the panel, the bell at the top shows unread alerts and updates by itself; **Notifiche** lists them all. The old Telegram bot becomes the first channel. See [Notifications](notifications.md).

**Buttons on push notifications, new**: a project that stopped, an app that does not answer or runs high on CPU or memory carry **Riavvia** and **Apri**; a failed deploy **Rollback** and **Apri**; a push the CI held back **Deploy comunque**. **Riavvia** acts without opening the panel and the notification says how it went; **Rollback** opens the project with the question "Tornare a abc1234?" already open. Only whoever may use a button sees it; it works for an hour and once, and it needs the session of the device's account too. In Chrome and Edge; Safari and Firefox show no buttons. See [Acting from a notification](notifications.md#acting-from-a-notification).

**Weekly summary, new** (off by default): in a channel's dialog, **Riepilogo settimanale** (weekly summary) sends once a week, on the day and at the time you choose (Monday at 09:00 by default, in the panel's zone), how the week went: deploys and which ones failed, the apps' uptime with their outages, backups, the disk and how it grew, alarms, and crons, traffic and security when there are any. A line with nothing to say is left out, and a quiet week is a single line, plus the traffic when there is any; red, amber or green depending on how it went. **Vedi l'anteprima** (see the preview) shows it in the dialog, **Invia ora un'anteprima** (send a preview now) sends it at once. With the panel off at the time it goes when the panel is back, within 12 hours; never twice in the same week. A webhook receives it as `weekly.summary`, with the numbers in `data`. See [Weekly summary](notifications.md#weekly-summary).

**The Telegram bot answers, new** (off by default): with **Comandi e bottoni** on in the Telegram channel, the bot puts the same buttons under alerts and answers `/stato`, `/log`, `/deploy` and `/riavvia` in private, after a confirmation where it matters and always with the permissions of whoever writes. Each person links their own account from **Account › Telegram**, with a link or a QR code; to anyone not linked the bot only says "Non ti conosco". The panel listens with long polling, so no public address is needed; one channel per server, and a different bot for each server of a cluster. See [The Telegram bot](notifications.md#the-telegram-bot-commands-and-buttons).

## Account and security

- **Two-step sign-in** with an authenticator app and recovery codes, "remember this device", sessions listed and closable.
- **Sign in with GitHub**: the owner sets up a GitHub OAuth App once (**Impostazioni › Generale › Accesso con GitHub**, a step-by-step guide with the callback URL to copy and a **Verifica** button); each user then links their GitHub account from **Impostazioni › Account**, or accepts an invitation with GitHub. A GitHub account never creates a user, two-step verification is still asked for, and before it is turned off the panel names whoever signs in only with GitHub and would be locked out. See [Signing in with GitHub](users.md#signing-in-with-github).
- **`scripts/reset-owner.mjs`** resets the owner's password (and, if needed, two-step sign-in) from the server's terminal. See [Users and permissions](users.md).
- **Security check of the server, new**: **Salute › Sicurezza** looks every 6 hours at SSH (root and password), the firewall, open ports against the expected ones, security updates, a pending reboot, fail2ban, automatic updates, the panel in clear text, Docker exposed and the data folder's permissions, and says what to do about each: **Correggi** for the permissions, fail2ban and automatic updates (owner only, after a confirmation), commands to paste for SSH, the firewall, updates and reboots, or **Accetta il rischio** with a note. The commands never lock you out: the SSH and panel `allow`s come before the firewall's `enable`, SSH's password goes off only with a key found, and sshd is reloaded, not restarted. Without root the items that need it are "not verifiable", never green. Diagnostics gains a **Sicurezza** row, and the **Un problema grave di sicurezza del server** notification (off by default) says when something turns red. See [Security check](operations.md#security-check).
- **Activity log** filterable by user, resource and action, and exportable as CSV.
- **AI e API › API**: a reference of every API with `curl` examples.

## First run

The setup screen says where to find the setup token for how the panel runs (systemd, Docker, PM2, a terminal), and the login page warns when the connection is not HTTPS.
