[← RunPanel](../../README.md) · [Italiano](../it/multi-server.md) · **English**

---

# More than one server

A RunPanel can manage other RunPanels. Each install stays complete and autonomous: projects, databases, backups and updates run there, with its own Docker and its own `data/` folder. What is shared is the panel: the accounts are the same everywhere, and every linked server can be seen and driven from any panel.

The set of linked servers is a **cluster**. Nothing has to be reachable from the internet: the servers talk over a private network with signed requests. That network must be encrypted (Tailscale and WireGuard already are) or the servers must sit behind HTTPS: the cluster secret travels when a server is linked and when it is rotated, and the GitHub token and the Telegram bot token travel with the accounts.

## Linking a server

1. On the existing panel: **Impostazioni › Server collegati › Collega un server** (link a server). The panel issues a token valid for one hour and one use, and shows its own address (from **Impostazioni › Generale › Indirizzo pubblico**, or the request). The first token also creates the cluster.
2. On the new server: install RunPanel as usual and open its port. On the first-run page choose **Collega a un RunPanel** (link to a RunPanel) instead of creating the owner, and enter the setup token (printed in the log, as always), the panel's address, the link token, a name and the address the panel reaches this server at.
3. Pick the role: **Pannello** (panel) if this server should serve the interface too, **Solo nodo** (node only) if it should only be managed.

The new server contacts the panel, receives the cluster secret and the accounts, and from then on the panel calls it. It shows up at once in **Impostazioni › Server collegati** with status, version and last contact.

The new server's address is the one the **panel** reaches it at, not your browser's: through an SSH tunnel or `localhost` the link succeeds but the server shows as unreachable (the form warns about it).

Only an install on its first run, with an empty `data/`, can join. A project already on a server moves to another with **Sposta su un altro server…** (move to another server): see [Moving a project](#moving-a-project-to-another-server).

## Roles

- **Panel**: serves the interface, accepts the cluster's accounts and manages every server, including linking and revoking others.
- **Node**: no direct access. Whoever opens its port sees "Questo server è gestito da …" (managed by) with links to the panels.

The role is changed from **Impostazioni › Server collegati** and applies everywhere. A panel that becomes a node closes its open sessions.

## Every server in the panel

A page's server is part of its address (`?server=…`): a link to a project on "or" always opens on "or", whoever opens it. The selector top right (in the menu, on a phone) changes that parameter.

- **Lists of every server.** **Panoramica** (overview), **Progetti**, **Servizi**, **Backup**, **Monitor**, **Diagnostica**, **Sicurezza**, **Aggiornamenti** and **Cestino** (trash) show every server at once, each row with its server's name; the "Tutti i server" filter narrows them to one. A server that does not answer shows as unreachable and never blocks the list.
- **Overview.** One card per server with CPU, memory, disk, Docker, version, running projects and warnings (disk nearly full, different version, things to fix, update available). Below, the folders, shared by every server, then what each server keeps outside them. The same cards are on **Impostazioni › Server collegati**.
- **Folders.** A folder belongs to every server: it holds projects and services of any server, each with its server's name. It is created, renamed and deleted from any panel; a project's server remembers where it is filed, so the choice stays when the panel changes or restarts. When a server does not answer, its projects stay in their folder as **Non raggiungibile** (unreachable), with the last data this panel saw for this account: they cannot be opened or moved until the server is back. Deleting a folder puts its content back outside on every server; a server that is off does so when it returns.
- **Actions.** Starting a service, running a backup, downloading an archive, applying a diagnostics fix or updating a server always go to the row's server.
- **Creating.** New project, new database and new backup policy ask which server.
- **Single-server pages.** A project or service page, Autostart, Docker cleanup, Settings and the Activity log are about one server at a time: its name shows in the breadcrumb. A link to a project on another server takes you there by itself.
- The **command palette** (Ctrl+K) searches projects and services on every server, **notifications** sent to a channel start with the name of the server that sent them, and the update banner says which server has one.

Permissions are the account's on the other server too: whoever may read a project reads it wherever it lives.

Each server has its own [trash](operations.md#the-trash) and its own clean-up: a deleted project waits in the trash of its server, and is restored or deleted for good there, through this panel too. A delete for good forwarded to another server goes through only when it starts from a browser: a server on an older release of the panel does not say so, and the other refuses it until it is updated.

These stay with the panel you are using, whatever server is selected: **Accessi › Utenti**, your own account and sessions, the accent colour and the page refresh rate.

## What is shared

Users, permissions, grants and folders are replicated to every server and edited from any panel. Every change is pushed to the others at once, nodes included, and a check every minute repairs whatever did not arrive (a server that was off, for instance). If two servers edit the same account or the same folder, the more recent change wins; deleting a folder always wins, even over a later rename. A deleted account or folder leaves a trace for 30 days, so a stale copy cannot bring it back.

The GitHub accounts are shared too: every server clones with the same credentials, and encrypts them with its own key. An account connected or disconnected on one server is so on all of them; a server on an older release of the panel receives only the default account's token, as before. Notification channels are not: each server has its own, configured with that server selected (a Telegram bot configured before channels existed was copied into each server's list on upgrade).

Each server keeps its own: sessions (you sign in on each panel separately), invitation links (they open on the panel that issued them), the activity log, backups and destinations, registries, the [shared variable](deploy.md#shared-variables) groups (a project uses those of its own server, and its references resolve there), public address, polling interval, update settings, its notification channels and the bell's notifications, the devices with [push notifications](notifications.md#on-your-phone-and-computer) (each panel sends its own), the [Telegram bot with commands](notifications.md#the-telegram-bot-commands-and-buttons) and the accounts linked to it (a different bot for each server), and the [public status page](operations.md#public-status-page), which can still show projects of every server.

## Backups from one server to another

A linked server can keep the off-site copy of another one's backups: on the server to protect, add the **Server RunPanel collegato** destination (linked RunPanel server) and pick the other one. Two servers keeping each other's copies is what it is made for, with no third-party account. The copies travel with the same signed requests as the rest of the cluster, in signed pieces of 8 MB, and the receiving server keeps them in `data/peer-backups`, one folder per source server, apart from its own backups. On every server, **Backup › Copie per altri server** (copies for other servers) shows what it keeps for the others and how much space it takes; there the owner sets a limit for each server, or refuses its copies, and from there downloads an archive to rebuild a server that was lost. A server that is off or on an older version only fails its own copy, with the reason. See [Another RunPanel server](backups.md#another-runpanel-server).

## Moving a project to another server

On the project's page, **Altro › Sposta su un altro server…** (More › Move to another server) takes it to another server of the cluster with its code, databases, volumes, variables and their history, addresses, notes, badges, and its sleep and error settings. The site stays in maintenance for a few minutes. The project arrives with **the same id**, so the same permissions and the same folder; the one it leaves goes to the [trash](operations.md#the-trash) for 7 days, as the point to come back to. It takes the permission to delete the project, and on the receiving server the one to create projects (plus **Accesso all'host** for a native project, one from a ZIP, or one with a domain to add there).

1. **Dove** (where): the other servers of the cluster.
2. **Controllo** (check): what is fine, what asks to be confirmed, what blocks. For example the room («Su «or» servono 3,4 GB: liberi 120 GB»), a port or internal name already taken there (the project takes others), a variable group missing there (blocking: create it first), a database read by a project that stays here, a host folder mounted (not copied), a cron check that stays here, a domain on Cloudflare here with no token for it there (the certificate only comes after the DNS change; behind the orange cloud it blocks until you add the token in **Domini** on the receiving server), how the DNS will change and how long the maintenance will last, measured with an 8 MB test piece.
3. **Conferma** (confirm): the project's name to type and, if you like, a backup policy of the receiving server to put it in.

The project's page then shows the steps (Preparo «or» · Manutenzione accesa · Copia dei dati · Ripristino · Deploy · Controllo · DNS · Fine) and the minutes of maintenance. In order:

- **Prepare**: on the receiving server, the project with the same id, its variables (sealed again with that server's key), its databases started empty, its volumes empty, its addresses not served yet, its tasks off. The site is still up.
- **Maintenance**: here the maintenance page for everyone («Stiamo spostando il sito», the secret link included), the app stopped, autostart, auto-deploy, scheduled restart and tasks suspended. The maintenance time counts from here.
- **Copy**: a backup of the project and its databases, encrypted with a password used only for this, travels in signed 8 MB pieces and stays here as the point to come back to: it shows in **Backup** as «Trasloco su «or»» (move to or), pinned while the project it left is in the trash. Once that trash entry is deleted or restored, or the move undone, it is no longer pinned but not deleted either: like a backup made by hand, it stays until you delete it from there.
- **Restore** and **Deploy**: the receiving server checks the archive, restores data, volumes and code into the new objects, and deploys the same commit that ran here, without waiting for the CI. A stopped app stays stopped, with no deploy; an app asleep starts there and goes back to sleep by itself.
- **Check**: the receiving server's nginx must answer for every name before any visitor is sent there. sslip.io addresses are made again with the receiving server's IP.
- **DNS**: for a domain on your Cloudflare account the panel changes the A (and AAAA) record itself, with a one-minute TTL and the proxy as it was. Otherwise it gives you the exact record: «Cambia il record A di shop.esempio.it da 203.0.113.7 a 198.51.100.9», and when the name goes through a wildcard it tells you to add a record of its own. The DNS check refreshes by itself; **Ho cambiato il DNS** (I changed the DNS) stops waiting. Meanwhile whoever still has the old address sees the maintenance page.
- **Finish**: on the receiving server autostart, auto-deploy, scheduled restart, tasks and maintenance come back as they were, the GitHub webhook points there (without a public address the panel polls the commits instead), and the project joins the chosen policy. Here the project goes to the trash with «spostato su «or»» (moved to or).

**Annulla e riaccendi** (cancel and restart here) is there until the DNS has changed. Before the receiving server serves the names, what it prepared is deleted for real there (copies) and the site comes back here as it was: maintenance off, settings back, app started again. After that, the Cloudflare record goes back as it was (without Cloudflare the panel says which one to put back), and the copy on the receiving server stops and goes to its trash: what was written there after the switch stays there.

A step that fails is retried; if it still fails, before the switch the move undoes itself, after it the move stops and waits for you. A restart of the panel **pauses** the move, with a notification: **Riprendi** (resume) goes on from its step. If it was inside the maintenance window and nobody decides within 10 minutes, it goes back by itself: the site is down.

While it moves, the project can be read but not commanded: every change answers «Il progetto si sta spostando» (the project is moving), here and on the receiving server, where it shows as «In arrivo da «pa»» (arriving from pa). One move at a time per server; none starts during a backup or a restore, and scheduled backups wait while the site is in maintenance.

What stays here, in the trash with the project: the deploy history and its logs, the metrics, the uptime, the traffic, the errors collected and the activity log. Cron checks stay on this server with no project, so they keep alerting: the Cron page ties them to another project, or a new one is made on the receiving server, with its own address. Each server keeps its own, to be chosen or created on the receiving one: backup destinations and policies, registries, variable groups (by name), notification channels, domains and Cloudflare tokens. The README badge gets a new address, which the project's page gives again, and the errors' DSN changes number only if that one is taken there (`SENTRY_DSN` is updated at the first start).

Restoring the copy left here from the trash asks one more confirmation: «Negozio gira già su «or»: ripristinarlo qui lo fa girare in due posti» (it already runs on or: restoring it here runs it in two places). A link to the project's page on this server leads to the new one. Deleting the copy for good leaves the permissions alone: they hold for the same id on the other server too.

For now projects with staging or previews do not move, and there is no bridge between the two servers while the DNS changes: lower the records' TTL the day before.

## Diagnosis

**Diagnostica**, next to each server in **Impostazioni › Server collegati**, asks it who it is and compares: reachable, same secret (the signature is accepted), same cluster, version, clock and accounts in step. A different version is also highlighted in the list. The clock turns red past two and a half minutes of difference; past five, requests are refused because signatures expire.

A node has no panel of its own: its updates are handled from the panel's **Impostazioni › Aggiornamenti**, which lists every server. Each one shows its version, the commits waiting, **Controlla**, **Aggiorna** and how often it checks by itself (every 1, 6 or 24 hours); the server runs that check on its own and announces it on Telegram under its name. **Controlla tutti** and **Aggiorna tutti** act on every server at once, the panel last. **Dettagli** opens that server's commits and live log. A server that updates restarts by itself and is unreachable for a few seconds; the check never applies anything on its own.

## Revocation and the secret

**Revoca** (revoke) unlinks a server: it is told (if it answers), removed everywhere and becomes independent again, with its copy of the accounts and its projects. A revoked panel keeps its sessions; a node does not.

The revoked server still knows the secret, so revoking offers to **regenerate the secret** (there is also a separate **Rigenera il segreto** button). The remaining servers receive the new one in a request signed with the old, with a second attempt for those that do not answer. The old one stays valid for ten minutes: in that time a server left out can be given the secret with **Reinvia il segreto** (resend the secret, next to the server, or in its diagnosis when the signature is refused). After ten minutes there is no secret in common any more: revoke it and reinstall it with an empty `data/`.

## Security

- Every call between servers carries an HMAC-SHA256 over method, path, body, user and time, keyed with the cluster secret. It is valid for five minutes and **once**: a captured request cannot be replayed or pointed at another route.
- The secret is encrypted at rest on every server and never appears in logs. It travels only when linking and rotating: that is why the network between servers must be encrypted.
- A node does not answer without a signature: its port only shows the "managed by" page.
- Joining the cluster is limited to 10 attempts per 15 minutes, and the token works once.

## Limits

- A user's "invited" state is not replicated: on another panel it shows as "invitation expired" until they set a password.
- Folders created before this version stay separate even when two servers have the same name: both show, and to join them move the content into one and delete the other. The same happens when two panels create or rename a folder to the same name before they have synced. Two folders with one name are told apart by the first characters of their id, added to the name.
- Creating a folder takes access to **everything**: a folder belongs to the whole panel, and access to it reaches whatever anyone files in it.
- An account with access to single projects only sees a folder for what it holds: a project of another server goes in only with access to the folder.
- A server on an older version does not receive the others' folders: its projects only move into its own until it is updated.
