[← RunPanel](../../README.md) · [Italiano](../it/deploy.md) · **English**

---

# Deploying a project

A project lives on the server it was created on: with [several servers](multi-server.md), create it with that server selected. Changing the source, branch, repository or uploading files needs the **Accesso all'host** (host access) permission (see [Users and permissions](users.md)).

The interface is in Italian; labels are quoted as they appear, with a translation where it helps.

## Creating a project

**Nuovo progetto** (new project) takes three steps and creates the project only at the last one: an abandoned wizard leaves nothing behind.

1. **Sorgente** (source): a GitHub repository (from the list when GitHub is connected, or by pasting a public one's address) or a ZIP archive dropped on the page. GitHub can be connected from a dialog without leaving the wizard.
2. **Rivedi** (review): the panel reads the code without cloning it (GitHub's API, or the ZIP's index in the browser) and says what it found, for example *Next.js · porta 3000 · npm*. The name comes from the repository. The remaining questions are already answered: what the app does (a website or a background service, which turns the health check off), whether it needs a database (offered when the code uses one: it is created and linked), variables (by pasting a `.env`), an address on a domain already set up, and updates on every push. Runtime, port and commands are under **Personalizza** (customise). The proposed port is already free: for native apps, when the detected one is taken, the app receives the next one in `PORT`.
3. **Online**: creates the project, database, variables and address, then starts the first deploy and shows its phases and log. If a step before the deploy fails, whatever had been created is removed again. Automatic updates use the webhook when GitHub can reach the panel, polling otherwise.

An empty project, configured by hand, is created from the same wizard in expert mode.

A **«Deploy su RunPanel»** link in a README (`<panel>/deploy?repo=owner/name&branch=main&runtime=node`) opens the wizard with the repository and branch already filled in, through the sign-in when needed. It creates nothing: the wizard says which repository the link is for and waits for you to press Continua (continue). The link's runtime counts only when the panel cannot recognise the app by itself. The link is prepared in **Impostazioni › Badge e link**: see [Badges and link](operations.md#badges-and-the-deploy-su-runpanel-link).

## App catalogue

**Nuovo progetto › Da un modello** (from a template), or **Installa un'app pronta** in the search (Ctrl K), opens a catalogue of ready apps: n8n, WordPress (with MariaDB), Uptime Kuma, Umami (with PostgreSQL), Ghost (with MySQL), Vaultwarden, Gitea and MinIO, with search and categories. Installing one needs **Creare progetti** and **Accesso all'host** (create projects, host access), as any source does.

The install page asks only the app's own questions, all prefilled: the name, a free port, the time zone, an optional address on a configured domain (required for Vaultwarden, whose vault only opens over HTTPS). Passwords and keys are generated on the server and shown once, at the end, with a copy button; afterwards they are only in the project's variables. **Avanzate** (advanced) shows the port, the server name the app writes into its own links while it has no address, the compose file exactly as it will be written, the variables and the volumes.

One request does the rest, all or nothing. It checks Docker and Compose; refuses a name whose data an earlier install left behind (deleting a Compose project keeps its named volumes, and a new stack would silently reuse them); picks or checks the ports against the panel's own lists and against what is listening on the machine; then writes `compose.yaml` into the project's folder and saves the project, its variables (encrypted) and its address together. If any of it fails, what was created is removed. Then the first deploy starts, followed live, and the page lists what to do once the app is online: usually, open it and create the administrator account before anyone else can.

What gets installed is an ordinary Compose project. Every value the file substitutes is a project variable (`${NAME:-…}`), handed to Compose at each deploy and never written into the project's files; `PORT` is the project's port. The data lives in named volumes, which a new deploy finds as it left them and the project's backups include when volumes are selected. Change the file from **File**, the values from **Variabili**, then deploy again; if the app gets an address later, update `APP_URL` (and `APP_HOST`, where there is one) as well. MinIO runs `pgsty/minio`, the community's continuation of MinIO: the official image is no longer published.

## The project page

- **Panoramica** (overview, the default): the state in one sentence with the next thing to do (choose a source, run the first deploy, fix a failed deploy, start it again), the last deploy, resources, addresses, linked databases and what is missing for a dependable project.
- **Deploy**: the history, the deploy in progress followed live (with **Annulla**, cancel), and **Ripristina** (restore) on earlier successful versions of a GitHub repository. A failed deploy states its cause in words (wrong port, out of memory during the build, dependencies not installed, repository not readable…) with the original message under **Dettagli**.
- **Deploys on the charts**: the charts of resource use, response time and traffic have a line for each deploy of the period, in the colour of its outcome (green worked, red failed, amber failed with the previous version still online, grey and dashed in progress), with a light band over the build; a dot at the top marks a crash (red) or a scheduled restart (grey). A spike of CPU or memory reads next to the version that brought it. The chart's point next to a deploy names it; a tap on the line, or Enter on the point, offers **Apri il deploy** (open the deploy), which shows that row in the Deploy tab. The same on the Monitor, for every project you can see, with the **Deploy sui grafici** switch (deploys on the charts) to hide them.
- **Log**, **Errori** (the errors the app sends with the Sentry SDK: see [App errors](operations.md#app-errors)), **Variabili** (variables), **Appunti** (notes: things to fix and to add, for an AI assistant too — see [Notes](mcp.md#notes)), **File** (with a warning that the next deploy puts the files back as the source has them), **Terminale** (Docker only).
- **Impostazioni** (settings), with a side menu: Generale, Sorgente, Build e avvio, Indirizzi, Manutenzione, Rete, Risorse, Automazioni, Backup, Avanzate, Permessi, Zona pericolosa. One bar saves every section with edits, and the menu marks the ones with unsaved changes. Only what changed is sent.

## Sources

- **GitHub**: connect one or more accounts on the **GitHub** page and pick the repository from a list, with branches read from the API. Or paste an `https://` URL: when it is private, the panel finds the account that can see it. In a cluster the accounts are shared by every server. See [More than one GitHub account](#more-than-one-github-account).
- **ZIP upload**: for code that is not on GitHub. Limits: 100 MB archive, 1 GB unpacked, 50,000 entries. Traversal entries and links are refused, a single top-level folder is unwrapped, and the new files replace the old only once extraction succeeds. Uploads are refused during a deploy. Uploading does not start a deploy.

### More than one GitHub account

The **GitHub** page keeps every account you need: yours, a work one, an organisation's. Each is connected with its own token (**Aggiungi account**, add account): GitHub makes the token for whoever is signed in on github.com at that moment, so sign in with the second account there first. The panel asks GitHub whose token it is before saving it, and shows each account's name, avatar, scopes and how many projects use it. A new token for an account already connected replaces the old one (**Aggiorna il token**, renew the token): that is how one about to expire is renewed.

Each project goes through **one** account for clones, branches, commits, webhooks, polling and previews:

1. the one chosen in **Impostazioni › Sorgente › Account GitHub** (settings, source);
2. otherwise (**Automatico**, automatic) the one whose name owns the repository: `acme/shop` goes through the account `acme`;
3. otherwise the **default** account (the first connected, or the one picked with **Rendi predefinito**, make default).

A project created from the wizard's list remembers the account that listed its repository; one with an address pasted by hand gets the account that can read it. For a repository of an organisation several accounts belong to, choose the account by hand. Disconnecting an account puts its projects back on automatic. The token saved before there could be several accounts becomes the default account by itself the first time the GitHub page is opened; if GitHub no longer accepts it, the page offers to remove it.

## Runtimes and presets

| Runtime | What it does | Run by |
|---|---|---|
| `node` | Detects the package manager from the lockfile and uses the scripts | PM2 |
| `custom` | Only the commands you write, in any language | PM2 |
| `docker` | Builds the repository's Dockerfile | Docker |
| `compose` | Starts the stack described by the compose file | Docker |
| `static` | Serves a build folder; comes from the Vite preset or **Applica i comandi** | PM2 |

**Presets** are starting points for common repository shapes: Dockerfile, Next.js server, Vite/static SPA, Python (uvicorn/gunicorn), Go. Each brings a runtime and the commands it needs.

- At creation the default is **Rileva da solo** (detect it): the preset is recognised at every deploy, from the repository's files. Pick one by hand when the repository's shape is not visible from outside.
- In **Impostazioni › Build e avvio** (settings, build and start) pick a preset and press **Applica i comandi** (apply the commands): runtime and commands are filled with its own. Nothing is stored until you save.

Precedence, from the bottom: the preset, then the repository's `runpanel.json`, then the panel's settings.

## Monorepo: the app folder

If the app lives in a subfolder of the repository, write it in **Impostazioni › Build e avvio › Cartella dell'app** (app folder), for example `apps/web` (in the new project wizard it is under **Personalizza**, with **Rileva in questa cartella** — detect in this folder — for a GitHub repository). Empty means the root, as always.

- Install, build, start, the release command, the one-time commands and the `.env` file run from that folder; the rest of the repository stays on disk for the workspaces. A native project's scheduled tasks start there too.
- `runpanel.json` and the preset are read from the app folder.
- The package manager comes from the folder's lockfile or, when it has none, from the root's: a workspace manager almost always installs from the root by itself. Otherwise use the install command, for example `cd ../.. && pnpm install --frozen-lockfile`.
- **Docker**: with nothing else set the build context is the folder and the Dockerfile is `<folder>/Dockerfile`. When `docker.context` or `docker.dockerfile` are set by the panel (API or an imported configuration) they stay relative to the root and win: that is the monorepo that builds with the whole repository as its context.
- **Compose**: the compose file is looked for in the folder, which becomes the compose project directory.
- The deploy checks that the folder exists in the commit and stays inside the repository (a link leading out of it is refused too); when it is missing, the deploy fails before building and says so. After saving, a line under the field says whether the folder is in the version online.

To start the automatic deploy only when the app changes, see [Watched folders](automation.md#watched-folders).

## Where the files live

A project's code lives in `data/repos/<slug>`. For a native project, the settings can move the folder to another disk with everything in it, `node_modules` and builds included, so it restarts without rebuilding. A link stays at the old place, and the original copy stays until you delete it.

A native project connected to GitHub, on a Linux server, can run from one folder per version, once you turn it on: `data/releases/<slug>/<id>`, with the commit's files, its dependencies and its build. The files the app keeps (a SQLite database, uploads, a hand-written `.env.local`) stay in `data/repos/<slug>`, and every version reaches them through a link. See [Going back to the previous version](#going-back-to-the-previous-version).

## The deploy contract

What RunPanel needs to know to deploy a project. The fields are runtime-neutral and each runtime translates them its own way.

| Field | Docker | PM2 / native |
|---|---|---|
| `buildEnv`, `buildEnvPrefixes` | one `--build-arg` per entry | install and build environment (`buildEnv` values written in the panel are encrypted in the store; going back to an earlier panel version, they have to be written again) |
| `envFile` | written 0600 and mounted read-only | written 0600 in the repository (path relative to its root) |
| `commands.release` | throwaway container before start | command in the repository folder |
| `healthcheck` | probed by RunPanel after start | same |
| `rollback.enabled` / `rollback.native` | `enabled` (on by default) puts the previous image back online | both are needed: `native` (off by default, panel-only) turns on version folders |
| `zeroDowntime.enabled` / `drainSec` | off by default, panel-only: the new version starts beside the old one and nginx moves to it once it answers; the old one stops after `drainSec` (15 s, at most 300). See [Deploys without downtime](#deploys-without-downtime) | not applicable |
| `runtime.restartPolicy` | `--restart` | PM2 `autorestart` |
| `runtime.memory` / `cpus` / `shmSize` | container limits | `max_memory_restart` where applicable |
| `docker.network` / `hostname` / `capAdd` / `extraHosts` | `docker run` flags | not applicable |
| `build.timeoutSec` / `nodeOptions` | build time limit (default 900 s) and Node options | same |
| `repo.root` / `repo.watch` | panel-only: the [app folder](#monorepo-the-app-folder) (default context and Dockerfile) and the [watched folders](automation.md#watched-folders) | the folder install, build, start and release run from; the watched folders |
| `variables.required` / `variables.optional` | names only: the [variables the code expects](#missing-variables) on top of the `.env.example` ones (`required`), and those that never stop a deploy (`optional`) | same |

For **Compose**, commands, variables and the health check apply; restart policy, limits, network and `envFile` are up to the compose file. `capAdd` and `extraHosts` have no field in the interface.

### `runpanel.json`

A repository can declare how it wants to be deployed:

```json
{
  "version": 1,
  "commands": { "release": "npx prisma migrate deploy" },
  "envFile": { "enabled": true },
  "healthcheck": { "startPeriodSec": 45, "timeoutSec": 120 },
  "runtime": { "restartPolicy": "unless-stopped", "memory": "2g" },
  "variables": { "required": ["STRIPE_SECRET_KEY"], "optional": ["SENTRY_DSN"] }
}
```

Where both set a value the panel wins. An invalid file is ignored as a whole.

Some fields are **panel-only** and are dropped when they come from the repository, with a line in the deploy log: `docker.mounts`, `docker.capAdd`, `docker.network`, `docker.extraHosts`, `docker.context`, `docker.dockerfile`, `docker.target`, `envFile.path`, `healthcheck.path`, `healthcheck.port`, `rollback.native`, `zeroDowntime`, `repo.root` and `repo.watch`. They decide what the project reaches outside its container, where decrypted secrets are written, what the panel probes, which server folder a native app runs from, how the app is published on the host, what gets built and which pushes start a deploy: a repository must not choose them for itself. For the same reason [one-time commands](automation.md#one-time-commands) are kept out of the contract.

## Environment variables

Managed in the **Variabili** (variables) tab and encrypted at rest. They apply from the next deploy or restart, not on save: **Salva e ridistribuisci** (save and redeploy) saves and starts a deploy at once. They are passed to the process or container and, if `envFile` is on, also written to a file the app reads itself. Limits: 500 variables, 64 KB per value, each name once.

- **Tabella** (table) and **Testo .env** (`.env` text) edit the same list. The text is an ordinary `.env`: double quotes for a value with leading or trailing spaces, a `#` or several lines. Comments are not stored; a line that cannot be read is reported with its number, and saving waits until it is fixed.
- **Incolla .env** (paste) and **Importa file** (import) add a file's variables to the ones there are. For a name already there with another value you choose **Sovrascrivi** (overwrite) or **Salta** (skip), and before applying the panel says what it will do ("2 aggiunte, 1 sostituita, 1 uguale"). It removes nothing and saves nothing until you press Save.
- Values stay hidden until you show them, one row at a time. The panel sends them only to whoever may manage the project: everyone else sees the names only.
- Errors show on the row that is wrong, both those found before saving and those the server refuses.

RunPanel adds `NODE_ENV=production` and, for native runtimes, `PORT` (3000 if not set). Variables from a [linked service](databases.md) take precedence over those with the same name: the tab lists them read-only under **Dai database collegati** (from the linked databases), with the database each comes from, and flags your variable that would be replaced.

### Missing variables

When the repository has a `.env.example` (or `.env.sample`, `.env.template`, looked for in the [app folder](#monorepo-the-app-folder) first, then at the root), the panel compares the names it lists with the variables the app really receives: its own, shared groups, inherited ones, linked databases, `PORT` and `NODE_ENV`, build arguments and, for native runtimes, the server's environment. Commented lines do not count; the comment above a name becomes its help. The contract can add names with `variables.required` and take names out of the block with `variables.optional`, from `runpanel.json` too.

- **In the deploy log**, once the code is on disk, the `--- Variabili attese ---` section: "`.env.example`: 12 variabili, 10 presenti. Mancano STRIPE_SECRET_KEY, SMTP_URL: aggiungile nella scheda Variabili." The deploy goes on.
- **In the Variabili tab**, the box "Il codice si aspetta 2 variabili che l'app non riceve" (the code expects 2 variables the app does not receive), read from the version online: **Aggiungi** (add) opens the row in the list with the name already written, **Aggiungi tutte** opens them all, **Ignora** (ignore) says the app does without. Ignored ones sit at the bottom, with **Ripristina** (restore). Once saved, the warning goes away without a deploy. The tab's name carries the count: "Variabili · 2 mancanti".
- **Blocca il deploy se mancano** (stop the deploy when they are missing), under the box, is off. On, the deploy stops before building or stopping anything, with the error "Mancano 2 variabili richieste da .env.example — STRIPE_SECRET_KEY, SMTP_URL" and a button to the Variabili tab: the app online stays as it is.
- A variable with an empty value is a warning, never a block. An inherited one that is [held back](environments.md) because it reads a production database counts as missing, with its reason.
- The panel reads names only: the values in `.env.example` are never stored, logged or returned. At most 64 KB and 500 names.
- In the new project wizard, when the repository has a `.env.example`, the **Variabili d'ambiente** step offers those names empty, with the file's comment, to fill in.
- In expert mode the box says which file it read, the folder, the commit, and where each variable the app receives comes from (project, group, inherited, database, RunPanel, server, build).

Without an example file and without `variables` in the contract, nothing changes. Over the API: `GET /api/projects/<id>/env/expected`, names only; the block and the ignored names with `PATCH /api/projects/<id>` and `envCheck: { block, ignore }`.

### Variables history

Every save that changes something leaves a version. **Cronologia** (history), at the top of the Variables tab, says who changed what and when: "anna@example.com · 3 ore fa · 2 aggiunte, 1 tolta, 3 cambiate" (3 hours ago, 2 added, 1 removed, 3 changed). A change that came in with an API token carries the token's name, for example "Claude Code (anna@example.com)". It holds for every way variables are written: the tab, the API and MCP, duplicating a project, creating a staging copy, the catalogue and restoring a backup. A save that changes nothing makes no version.

- An open version shows the names added, removed and changed, with the value before and after, hidden. **Mostra i valori** (show values) is there only for whoever may already see them: whoever manages the project.
- **Ripristina questa versione** (restore this version) first shows what changes compared with now. The variables go back to how they were after that change, from the next deploy or restart. The restore is a new version and goes through the same checks as a save: a reference you could not write by hand is refused, and a project that runs on the host needs **Accesso all'host** (host access).
- On the first change, if the project already had variables, the panel first records how they were (**Stato iniziale**, initial state): you can go back to before that change too.
- The last 50 versions are kept, fewer if together they weigh more than 10 MB. They are encrypted with a key of the panel used for nothing else.
- A value you removed stays in the old versions. **Svuota la cronologia** (empty the history) deletes them all: it is for a secret that must not stay anywhere. The variables stay as they are.
- Restores and emptying the history go into the activity log, with the version number and the names, never the values.
- In expert mode every version shows its number, the reason (edit, restore, copy, catalogue, backup, initial state) and, for a restore, the version it started from.

The same history exists for **Variabili delle anteprime** (the previews' variables, Settings › Anteprime) and for every shared group, where reading it, seeing its values and restoring need the **Variabili condivise** permission. Attaching or detaching a group from a project makes no version: the activity log records it.

Over the API: `GET`/`DELETE /api/projects/<id>/env/history`, `GET /api/projects/<id>/env/history/<version>` (with `?reveal=true` and `?against=current`) and `POST …/<version>/restore`; the same under `/api/projects/<id>/previews/env/history` and `/api/env-groups/<id>/history`.

### Shared variables

**Variabili condivise** (shared variables, in the menu next to Database) are named groups of encrypted variables that several projects receive: SMTP credentials, a Stripe key, a common domain. A group is changed in one place and every project that uses it picks the change up at its next deploy or restart; after a change the group's page offers **Ridistribuisci i progetti interessati** (redeploy the affected projects), which deploys those that are running and leaves stopped ones alone. The page also lists which projects use the group, directly or through a reference.

A project attaches any number of groups from the **Variabili** tab, in an order it chooses. When the same name is set in more than one place, the app receives, highest first:

1. the value of an enabled [database link](databases.md) (as before: turning the link off, or giving it another variable name, lets the others through);
2. the project's own variable;
3. the groups, a later group winning over an earlier one.

The links stay on top because projects already rely on them replacing a stale `DATABASE_URL` of their own: putting the project's value above them would hand those apps the old value at their next deploy without a word. **Cosa riceve l'app** (what the app receives) at the bottom of the tab lists every variable once, with where it comes from, what it replaces and when two groups disagree; the row of a variable that replaces a group's says so too.

Groups belong to a server, like its projects: a project uses the groups of the server it runs on, and on a linked server they are created with that server selected. They are not replicated.

### References

A value can read another value instead of repeating it:

| Reference | What it reads |
|---|---|
| `${{ shared.GROUP.NAME }}` | the variable `NAME` of the group `GROUP`, without attaching the whole group |
| `${{ db.NAME.field }}` | a database with no project |
| `${{ db.PROJECT.NAME.field }}` | the database `NAME` linked to the project `PROJECT` (its slug) |
| `${{ project.SLUG.field }}` | how to reach another project of the same server |

Database fields: `url`, `host`, `port`, `user`, `password`, `database`. Project fields: `url`, `host`, `port`. Host and port are the ones the app sees, as for the injected `DATABASE_URL`: from a container a database is reached by name on its inner port, from the host on `localhost` and the published port; another project is reached on its published port, at `localhost` from the host and `host.docker.internal` from a container (a Compose stack has to declare it in `extra_hosts`). `$${{` writes `${{` as it is. A reference names exactly one thing: a database linked to a project is always written with the project, so unlinking or deleting one can never quietly turn a reference into somebody else's database.

References are expanded at every deploy and restart, and for scheduled tasks that run on the host (those in a container run with what the app was started with). One that does not resolve — a missing group, variable, database or project, an empty value, a loop of references — **stops the deploy before anything is touched**, with a sentence naming the variable ("La variabile SMTP_URL usa ${{ shared.smtp.HOST }}, ma il gruppo «smtp» non esiste su questo server"); a restart refuses in the same words, and a scheduled task is skipped with them. An empty value is never handed over in its place. The tab lists those problems before the deploy finds them, and **Cosa riceve l'app** shows each value already expanded, masked until shown.

Saving a new reference checks it at once: it must resolve, and point only at what you could read yourself.

### Who may use what

Whoever manages a project can make its app print what it receives, so handing a project a value is reading it:

- **Attaching a group** needs the **Variabili condivise** permission, which is also what reading, creating and changing groups needs, and the right to read every database and project its values point at. Taking a group off a project, or moving it, needs only the project.
- **A new reference** needs the Variabili condivise permission for `shared`, the database's credentials (manage on it, or on the project it is linked to) for `db`, and seeing the project for `project`. A reference somebody else wrote can be kept as it is by whoever saves the variables; one to something you cannot see is refused in the same words as one to something that does not exist.
- **Showing a value** in **Cosa riceve l'app** follows the same rule, per variable: the project's own need the right to see its values, a group's the permission, a database's its credentials, and one built from references the right to read each of them.
- A group that reaches a project running on the host (a native runtime, Compose, host networking) can only be changed with **Accesso all'host**, as that project's own variables: a `NODE_OPTIONS` is code.
- A group, or one of its variables, that a reference still names cannot be deleted or renamed: the panel names who uses it. Deleting a group only attached detaches it from its projects, which the confirmation lists.

Over the API: `GET /api/projects/<id>/env/effective`, `GET`/`PUT /api/projects/<id>/env-groups`, and `/api/env-groups` for the groups (see **AI e API**).

Variables prefixed `NEXT_PUBLIC_`, `VITE_`, `PUBLIC_` or `REACT_APP_` also reach the **build** (badge **usata nella build**), because frontends inline them into the bundle: anyone opening the site can read them, so no secrets there. Native runtimes' builds see every variable anyway; Docker gets these as `--build-arg`. The prefix list (`buildEnvPrefixes`) and extra keys (`buildEnv`) are set in the contract.

## Staging and previews

A project from GitHub can have a **Staging** environment (**Altro › Crea staging**) and a preview per open pull request (**Impostazioni › Anteprime**): sibling projects with their own branch, port, address and resources, which inherit production's variables but never its databases, follow production's permissions and change production only through **Promuovi in produzione**. The project page shows them as a switch at the top. See [Staging and pull request previews](environments.md).

## Logs

The **Log** tab shows the build of the running or latest deploy, with its outcome, and the app's output.

- **In diretta** (live): the last 2000 lines of the current run. You can search them (matches are highlighted), filter output from errors, pause and clear. These act on the view only: nothing is deleted.
- **Storico** (history): the output RunPanel saved, including from before restarts and new deploys, which the runtimes do not keep on their own (PM2 empties its files at every start, Docker deletes the log with the container). Searching here runs on the server, over everything saved.
- **Scarica** (download) gives the whole history as a text file, with time and stream (`stdout`/`stderr`) on every line.

The history lives in the data directory, under `logs/apps/<project id>/`: at most 5 files of 4 MB per project, the oldest deleted when a new one starts. PM2's files are read every 10 seconds (the time stored is when the line was read), containers every 30 seconds with Docker's own time; before a restart or a deploy from the panel the output is read one last time. In a container's live view output and errors arrive together; the history keeps them apart. For Compose stacks the history is approximate: no separation, and lines lose their indentation. A PM2 file past 16 MB is emptied once it has been saved. A deleted project's history goes within a few minutes.

Over the API: `GET /api/projects/<id>/logs/app` (the last lines, with `lines`, `q` and `stream`) and `GET /api/projects/<id>/logs/app/download`, under the same right as the logs.

## What a deploy does

1. **Queue**: one deploy at a time per project. Requests arriving meanwhile become **one** following deploy; that waiting deploy lives in memory and is lost if the panel restarts.
2. **Source**: clone or pull of the branch, or the commit the project is pinned to. The checkout is reset to the commit (`reset --hard` and `clean`): changes made in the file manager to non-ignored files are lost.
3. **Contract**: preset, `runpanel.json`, panel settings.
4. **Build**: install and build according to the runtime, with live output. A native project with version folders turned on builds in the new version's folder, while the old one stays online.
5. **Release command**: run once, at most 10 minutes. If it fails the new version does not start and the old one stays up: this is where migrations go.
6. **Start**: the old version is stopped only now (on Windows native runtimes, before the build), then PM2 or Docker start the new one with the contract's policy and limits. With [deploys without downtime](#deploys-without-downtime) nothing is stopped: the new version starts beside the old one.
7. **Health check**: RunPanel probes the app every 2 seconds, after a 3-second wait and for at most 30 (`startPeriodSec`, `timeoutSec`). Any HTTP response passes unless the contract sets `expectStatus`; a container without a port only has to stay up.

If the health check fails, the deploy is marked failed with the process's last 40 lines in the log. With **Se non risponde, rimetti online la versione precedente** on (**Impostazioni › Build e avvio**) the previous version comes back online, where it can: see below. Otherwise the project goes into error, and to go back there is [Going back to a commit](automation.md#going-back-to-a-commit). A failed release command never touches the running version: it stops before that.

### Going back to the previous version

- **Docker**: on by default. The previous image is still on disk (the panel keeps two per project), and comes back online with the contract it ran with.
- **Native (node, static, custom) connected to GitHub, on Linux**: off by default, turned on project by project (the switch is marked **Nuovo**). From then on every deploy prepares the new version in a folder of its own, `data/releases/<slug>/<id>`, and the previous one stays ready. If the new one does not answer, the previous one comes back online as it was, and the new one stays as a failed deploy to fix. The first deploy after turning it on prepares the folders and the return works from the second: trying it first on a less important project is a good idea. In the contract these are two fields, `rollback.enabled` and `rollback.native`, both on; the second can only be changed from the panel, never from the repository's `runpanel.json`.
- **Compose**, and native projects on **Windows** or uploaded as a **ZIP**: they build in the project folder and have no version to put back. A ZIP project cannot tell the code's files from the ones the app writes; Windows has no way to swap the folder in one step.

How it works for native projects:

- **What each version has**: the commit's files, copied from the project folder, a `.git` of its own (for a build that asks git for the commit), its dependencies and its build: `node_modules`, `.next`, `dist`, `build`, `venv` and the other folders a backup also treats as reproducible. The `.env` the panel writes is its own, rewritten at every start.
- **What is shared**: everything git ignores that is not a build folder — the SQLite database, uploads, the app's logs, a `.env.local` — stays in the project folder, and every version reaches it through a link. A folder that holds only a placeholder in the repository (`public/uploads/.gitkeep`, Laravel's `storage/`) is shared whole. The release command runs in the new version and sees the same data: a migration goes to the real database.
- **New files**: if the app creates a file or folder the project folder did not have yet, it stays in the running version until the next deploy, which hands it to the project folder as soon as the old version stops. Only what the app wrote after starting counts: a file the build left stays with its version. If the project folder already had a copy, that copy is moved to `data/releases/<slug>/.displaced/`, never deleted. Meanwhile the backup of the local copy takes these files from the running version, and a restore puts them back there.
- **The switch**: the old version stops, its new files go to the project folder, `current` points at the new one (a rename, which on Linux never leaves the pointer half-written) and the new one starts.
- **What follows the running version**: Restart, the restart after a crash or at boot, the **File** tab (edits last until the next deploy, as before), scheduled tasks, one-time commands and the release command. The code is the version's commit, not the project folder's, which after a failed deploy may already be on the new commit.
- **Disk space**: two versions stay, the running one and the previous one. The others are deleted at the end of every deploy, except one holding files the app wrote that have not reached the project folder yet: it stays, and the deploy log names it. `node_modules` is copied from the previous version when the lockfile is identical (a copy, not a link: a build that rewrites a file in `node_modules`, like `prisma generate`, does not touch the version a rollback goes back to), and the install runs anyway; on btrfs or XFS the copy takes no extra space. Next's cache (`.next/cache`) is copied too. After the first successful deploy, the old `node_modules` and build in the project folder are deleted.
- **The first deploy after turning it on** has no previous version to put back: the old one ran in the project folder, which the deploy has already moved to the new commit. From the second deploy on, it does. Until a deploy, Restart does what it always did. Updating the panel turns nothing on: a project stays as it was until you turn it on.
- **Switched off again**: the deploy builds in the project folder as before, with nothing to put back: the data never left it. The last version's new files go to the project folder, and the version folders are deleted after the first successful deploy. It is also the way out for a project that does not build well in a separate folder.

Limits: a build file outside the known folders that the project folder already has — a `public/bundle.js` git ignores, left by an in-place deploy — is shared between versions: the new build rewrites it there, and going back does not restore it. Deleting it once from the project folder is enough: from the next deploy on, each version has its own. An app that deletes and recreates a shared folder gets one of its own inside the version, which reaches the project folder at the next deploy. A project folder moved to another disk works, but the versions stay in the panel's data directory.

### Deploys without downtime

A Docker project served through the panel's nginx can be deployed without going offline: **Impostazioni › Build e avvio › Deploy senza interruzioni** (marked **Nuovo**), off by default and turned on project by project. It applies from the next deploy.

**Where it works.** Docker runtime, a port, the health check on (with no port of its own other than the app's), **project** or **bridge** network, at least one address nginx serves ([Domains](domains.md)), nginx ready on the server, no IP restriction on the port and no **una sola copia** (single instance) in Risorse. Elsewhere the switch is not offered and the panel says why. A project that stops qualifying after it was turned on — its address removed, nginx down, the health check off — gets an ordinary deploy, with the reason in the log.

**What a deploy does.**

1. Build, release command and the "before start" one-time commands run while the old version keeps serving. The release command therefore runs with the previous version **still online**: a migration has to suit it too (add a column now, drop or rename it in a later deploy).
2. The new container starts as `runpanel-<slug>_next`, published on `127.0.0.1` only, on a port the panel picks for each deploy between **21000 and 21999** — one no project, database or the panel holds and that nothing on the server listens on.
3. The health check asks the new container on that port. The "after a successful deploy" one-time commands run once it answers, before nginx moves.
4. The switch: the project's nginx blocks are rewritten with only the `proxy_pass` port changed, checked with `nginx -t` and reloaded — through the systemd path units, sudo or directly, as for every change of [Domains](domains.md#deploys-without-downtime). In the same step the deploy is recorded as done.
5. The new container takes the name `runpanel-<slug>`, which logs, terminal, files, scheduled tasks and restarts use; the old one becomes `runpanel-<slug>_old`, stays up for the **drain** (15 seconds by default, from 0 to 300 under **Avanzate**) to finish the requests it is serving, is stopped with 10 seconds' grace and removed. Connections still open after that, like a WebSocket, are closed and the browser reconnects to the new version. Until the drain ends the project's lock is held: a restart or another deploy waits for it.

**When something goes wrong** the version online is never touched:

- the new version never answers: it is removed and the deploy is marked failed with "la versione precedente è rimasta online" — there is nothing to put back, so the automatic return does not run;
- `nginx -t` refuses the switch, or the reload fails: the previous configuration and upstream stay, the new container is removed;
- the project is stopped during the deploy: the new container is removed and the app is stopped, as for any deploy;
- the panel restarts in the middle: at boot, before nginx is applied again, every project is brought back to one container under `runpanel-<slug>` — the one of the last successful deploy, so a deploy cut short before the switch keeps the old version and one cut short after it keeps the new one — and nginx is pointed at its port.

**The port.** The project's port stays the app's own: the one it listens on inside its container (`PORT`), the one the panel shows, and the one other containers on the project network use with its name. On the server it is no longer opened: the container is published on its loopback port and the address is the way in, so the firewall needs nothing but 80 and 443. nginx, the health check, the uptime check and the readiness check at boot use the loopback port; with expert mode on, the settings show it. A native process on the server that reached the app on `localhost:<port>` has to use its address instead.

**Re-build da zero** goes the same way, without stopping the app. **Restarts** — by hand, scheduled, after a crash, after a bind change — recreate the container on the same loopback port, with a brief gap: only deploys go without downtime. Restricting the port with IP rules takes the project back to the ordinary publishing. Turned off, the next deploy is an ordinary one: the app is published on its port again and nginx goes back to it.

**Not covered**: projects without an address, reached on their port directly; anything that needs a fixed host port (the host network); an app that keeps a file or a volume to itself — a SQLite database with an exclusive lock, a lock file — which stops the new version from starting while the old one runs (the deploy fails without touching the version online, but it is better left off). For a few seconds two copies of the app run against the same volumes and bind mounts: both must be able to write there at once.

Stopping a project during a deploy cancels the deploy: the running command is interrupted, the deploy ends as failed, the app stays down and a queued deploy is dropped too. Restarts, checkout moves, bind applies and volume restores never overlap: a deploy requested meanwhile starts as soon as they finish.

**Re-build da zero** (rebuild from scratch, in the **Altro** menu) stops the app, deletes the runtime's build files and redoes everything from the code already there, with no `git pull`:

- node: `.next`, `node_modules`, `dist`, `build`, `.turbo`;
- static: `dist`, `build`;
- custom: `venv`, `__pycache__`, `dist`, `build`;
- Docker and Compose: nothing to delete.

A project uploaded as a ZIP keeps `dist` and `build`. It is not available on a project pinned to a commit.

With version folders, Re-build da zero neither stops the app nor deletes anything: it prepares a new version from the code of the running one (edits made from the **File** tab included) without reusing `node_modules` or the build cache, then switches like a deploy. If the new one does not answer, the previous one comes back.
