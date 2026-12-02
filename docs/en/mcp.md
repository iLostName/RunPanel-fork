[← RunPanel](../../README.md) · [Italiano](../it/mcp.md) · **English**

---

# AI and MCP

RunPanel serves [MCP](https://modelcontextprotocol.io) at `/api/mcp`: Claude (or any MCP client) can read the panel's state, deploy, restart, change variables and generally use every API endpoint, with the permissions of whoever created the token. The same tokens also work for the REST API from a script and for the [command line](#command-line), `runpanel`.

## Turning it on

1. **Settings › AI e API**: the owner turns on **Permetti l'accesso via token**. Off (the default), no token works, neither over MCP nor over the API.
2. On the same page, create a token: a name, its **permissions** and an **expiry** (30 days, 90 days, 1 year or never).
3. The token is shown **once**, with the command ready for Claude Code:

```bash
claude mcp add --transport http runpanel https://panel.example.com/api/mcp \
  --header "Authorization: Bearer rpk_…"
```

For other clients there is also the `.mcp.json` configuration (`type: "http"`, `url`, `headers`).

## Permissions

- **Full control**: everything your account can do from the browser, nothing more. A user with access to two projects gives Claude those two projects.
- **Read-only**: state, logs, settings. Every write is refused by the proxy before it reaches a route, and over MCP the write tools are not even listed.

Each user manages their own tokens. A token cannot list, create or revoke tokens: that only happens in the panel with a session, so a stolen token cannot mint itself a successor. The one exception is revoking itself (`runpanel logout`), which only takes access away. Creating, revoking and the switch are recorded in the activity log, and so are variable values read in clear with a token: **Valori delle variabili letti con un token** (variable values read with a token), with the token's name.

A token stops working at once when it is revoked or expires, when its account is disabled, or when the owner turns the switch off.

## The tools

| Tool | What it does |
|---|---|
| `list_servers` | The servers of the cluster, with status and warnings |
| `list_projects`, `get_project` | Projects and their detail |
| `get_project_logs`, `get_deployment` | App output, deploy history and build logs |
| `get_project_env` | Environment variables (masked unless you may see them) |
| `list_services`, `get_service` | Databases and caches |
| `deploy_project` | Deploy or rebuild, also of a given commit, or once the CI is green (`waitForCi`) |
| `control_project`, `control_service` | Start, stop, restart |
| `set_project_env` | Add, change or remove single variables, keeping the rest; the change stays in the [history](deploy.md#variables-history) with the token's name |
| `list_notes`, `update_note`, `add_note` | The projects' [notes](#notes): read them, say where each stands, add new ones |
| `list_errors`, `get_error` | The [app errors](operations.md#app-errors), already cleaned: the list by project, name or repository, and one error with its stack and breadcrumbs. A state is changed with `api_request` |
| `list_endpoints` | The catalog of the whole API: method, path, query and body |
| `api_get`, `api_request` | Any endpoint, to read or to write |

With `list_endpoints` + `api_get` / `api_request` Claude reaches the whole panel: backups, domains, users, updates, Docker, notifications. Every tool takes `server` to act on another server of the [cluster](multi-server.md).

## Notes

Every project has an **Appunti** (notes) tab: things to fix (**Da sistemare**), to add (**Da aggiungere**) or to keep in mind (**Nota**), written the way you would tell whoever has to do them — from a phone too, while trying the site. The first line is the title; **Urgente** (urgent) puts a note on top. Whoever manages the project writes them; whoever only sees it reads them. Staging and previews show production's.

An assistant connected over MCP reads them and does them in the code. In Claude Code, opened in the project's folder:

```text
/mcp__runpanel__appunti
```

That is the MCP server's `appunti` prompt: it tells the assistant to find the project from the repository's address (`git remote get-url origin`), to take the notes in order (first the ones left half done, then the ones to do, urgent first) and, for each, to mark it **In corso** (in progress), do it and close it as **Fatto** (done) with a reply saying what changed. A note that cannot be done as written goes to **Serve una risposta** (needs an answer) with the question: answer by editing its text and it is back to do. The assistant does not commit, push or deploy unless you ask. You can pass the project's name (`/mcp__runpanel__appunti Shop`), or ask in words: "read the notes of Shop on RunPanel and do them".

The tab refreshes by itself while the assistant works, and a reply carries the name of the token that wrote it (for example *Claude Code (anna@example.com)*). With a read-only token the assistant can read the notes but not update them, and reports in the chat instead. Notes are instructions for whoever works on the code: writing one needs the right to manage the project, and the assistant asks before anything destructive or outside the project. They are part of the project's backups.

Over the API: `GET /api/projects/{id}/notes`, `GET /api/notes?repo=owner/name` (every project, or the one of a repository), and `POST`, `PATCH`, `DELETE` on a single note.

### When a deploy fails

A failed deploy opens a **Da sistemare** (to fix) note signed **RunPanel**, with what it takes to fix it: a title with the cause ("Il deploy non riesce: Installazione delle dipendenze non riuscita"), environment and branch, commit and message, the phase, the error, the last 30 lines of the log, the panel's suggestion, the link to the deploys and the count ("3 tentativi falliti dal 2 dic alle 10:12"). It is **Urgente** (urgent) when production had been online before and the app is down after the failure: a project whose very first deploy fails is not, since nothing that worked went down.

- While it is open, every new failure updates the same note; one in **Serve una risposta** is back to do. Production and staging each have their own.
- The first deploy of the branch that works closes it as **Fatto**, with the reply "Risolto: il deploy di def5678 è riuscito il 2 dic alle 11:03." A rebuild, or a project held at a commit, does not close it.
- Causes fixed in the panel rather than in the code — a variable that does not resolve or is missing, a repository the panel cannot read, a branch that does not exist, the start command, memory, no code or no app folder — open a **Nota** instead, saying "Da sistemare nel pannello, non nel codice": the assistant does not touch the code for them.
- No note for a cancelled deploy, for previews, or for pushes that never became a deploy (red CI, no watched folder touched).
- Before the error, the commit and the log go into the note, the panel takes out every value of the project's variables at least 8 characters long, the linked databases' passwords and private keys. The whole log stays with the deploy: the assistant reads it with `get_deployment` and the note's `deploymentId`.

The choice is in the Appunti tab, **Apri un appunto quando un deploy fallisce** (open a note when a deploy fails): **Automatico** (the default: on once the project has a note a person wrote), **Sempre** (always) or **Mai** (never). At most 500 notes per project: past that, the panel opens no more. RunPanel's notes are not in the activity log, like everything the panel does by itself; expert mode shows the deploy's id. Over the API: `deployNotes: "auto" | "on" | "off"` in `PATCH /api/projects/{id}`, and every note carries `origin: "deploy"` and `deploymentId`.

## Command line

`runpanel` brings the panel to the terminal and to CI: deploys followed live, logs, variables. It is a single file with no dependencies, served by the panel itself, for Node 18 or later and for Bun, on Windows, macOS and Linux.

### Installing it

In **Settings › AI e API**, the **Riga di comando** (command line) box gives the command for your system, with the panel's address already in it:

```bash
# macOS and Linux
curl -fsSL https://panel.example.com/cli/runpanel.mjs -o runpanel.mjs && node runpanel.mjs install
```

```powershell
# Windows (PowerShell)
curl.exe -fsSL https://panel.example.com/cli/runpanel.mjs -o runpanel.mjs; node runpanel.mjs install
```

With Bun, `bun` instead of `node`. `install` copies the file to `~/.local/share/runpanel/` and puts the command in `~/.local/bin/runpanel`; on Windows in `%LOCALAPPDATA%\RunPanel\`, with `bin\runpanel.cmd`, and it asks before adding `bin` to your user's PATH. The command runs with the same runtime that installed it. Then:

```bash
runpanel login https://panel.example.com
```

asks for the token without showing it, tries it and saves it: «Token salvato per https://panel.example.com (mario@example.com, controllo completo).» The token is created on the same page; one per computer is best, so losing one means revoking only that one. Without a terminal: `echo "$TOKEN" | runpanel login https://… --token-stdin`.

### The commands

| Command | What it does |
|---|---|
| `runpanel projects` | The projects of every server, with server, state, address and last deploy |
| `runpanel status [project]` | Without a project, the servers; with one, its state, process, last deploy and, when it failed, the cause |
| `runpanel deploy <project>` | Starts a deploy. `--wait` prints the log live and exits 0 when it works, 1 when it fails («✗ Deploy fallito: cause — advice»); Ctrl+C stops watching, the deploy goes on. `--wait-ci` waits for the commit's CI to be green («In attesa della CI…»: a red CI exits 1 with the reason), `--commit <sha>` deploys that commit, `--rebuild` rebuilds from scratch |
| `runpanel logs <project>` | The app's last lines (`-n 200`); `-f` follows the new ones without duplicates, `--stderr` errors only, `--grep text` filters, `--deploy` shows the last deploy's log (with `-f`, until it ends) |
| `runpanel env pull <project> [file]` | Writes `.env` (or `file`) with the values as they are stored, `${{ … }}` references included; `--resolved` writes what the app receives. Only you can read the file, and the command warns when git does not ignore it |
| `runpanel env push <project> [file]` | Shows the variables added, changed and removed, never the values, and asks to confirm (`--yes` without asking, `--dry-run` only to look). Without `--prune`, those the file lacks stay |
| `runpanel open <project>` | Opens the project in the panel, or with `--app` the app's site |
| `runpanel logout` | Revokes the token on the panel and removes it from the computer; `--keep-token` only removes it from the computer |
| `runpanel upgrade` | Takes the new version from the panel, tries it and swaps it in |

A project is named by its name, slug or id, and looked up on every server: `--server <name|id>` is needed only when the same name belongs to more than one («Più progetti si chiamano così: aggiungi --server»). For every command: `--panel <name>` picks one of several saved panels (`login --name home`), `--json` prints the API's answer as it is, for scripts, `--verbose` shows the requests made, with the token only as `rpk_…abcd`. Messages are in Italian, like the panel's; the API's errors pass as they arrive. Colours only in a terminal and without `NO_COLOR`.

### env pull and env push

`env pull` followed by `env push` leaves the variables as they were. The file remembers the version of the variables it read: when somebody changes them on the panel in between, `env push` stops without writing anything — «Le variabili sono cambiate sul pannello dopo il pull: rifai runpanel env pull» (the variables changed on the panel after the pull: pull again). After a push the file takes the new version. A file pulled with `--resolved` is not pushed: it would put fixed values in place of the references. Whoever sees the project but not its variables' values gets no file.

### In CI

No login: `RUNPANEL_URL` and `RUNPANEL_TOKEN` stand in for the configuration, and nothing is written. A GitHub Actions step, with the token in the repository's secrets:

```yaml
- name: Deploy to RunPanel
  env:
    RUNPANEL_URL: https://panel.example.com
    RUNPANEL_TOKEN: ${{ secrets.RUNPANEL_TOKEN }}
  run: |
    curl -fsSL "$RUNPANEL_URL/cli/runpanel.mjs" -o runpanel.mjs
    node runpanel.mjs deploy shop --wait
```

### Security and versions

- The token lives in `~/.config/runpanel/config.json` (or under `$XDG_CONFIG_HOME`; on Windows `%APPDATA%\RunPanel\config.json`), in a file only you can read: found readable by others, it is put back and said so. `RUNPANEL_CONFIG` moves it. It is never printed and never goes into the arguments of another program.
- Reading values in clear with a token — `env pull`, `get_project_env` with `reveal` over MCP, a script — is recorded in the activity log as **Valori delle variabili letti con un token**, also when it goes through another server of the cluster. From the browser it is not, as before; nor is `set_project_env`, which reads the values only to merge its change into them and writes them back without them leaving the panel.
- The file is public, like the panel's icons: it holds no secret and only says the build's id, never the version. In expert mode the box shows its SHA-256 fingerprint, to compare with `sha256sum runpanel.mjs`. On a panel served over HTTP and reachable from the internet, the box warns that the file and the token would travel in clear.
- Once a day `runpanel` asks the panel for its build: after an update of the panel it warns once, «Il pannello è stato aggiornato: runpanel upgrade». If the panel no longer speaks its version, it stops with the same advice.

### With more servers

Tokens work on the panel that made them, not on nodes: `runpanel login` on a node says to use the panel that manages it, and another panel of the cluster needs a login of its own. With `--server` the request goes through the panel's `/api/cluster/forward/<server>/…`, which checks the token, refuses every write to a read-only token and reaches only what an MCP assistant already reaches with `server`, with bodies up to 10 MB; the server at the other end applies the user's permissions, as for the browser. What only a browser may do — deleting for good, resetting another user's two-step sign-in, linking the Telegram bot, managing tokens — stays browser-only on another server too: with a token, through the forward or with `server` over MCP, it answers 403 `browser_only`.

API: `GET /cli/runpanel.mjs` (the file, public), `GET /api/cli` (build, protocol, user and token), `DELETE /api/api-tokens?self=1` (a token revokes itself). `GET /api/projects/{id}/env` returns the list's `ETag` and `X-RunPanel-Revealed: 1|0`; `PUT` takes `If-Match` and answers 412, writing nothing, when the list changed; without `If-Match` it behaves as before.

## API reference

**Settings › AI e API › Riferimento API** lists every endpoint a token can call, grouped by area: method, path, query parameters, body and the kind of answer. It is read from the same catalog `list_endpoints` returns (`services/mcp/catalog.ts`), so it cannot drift from the routes: a test fails when the two disagree. The descriptions are in English, the same text the assistant reads.

It searches by any word of path, description or parameters and filters by method. Each endpoint has a curl line to copy, with the token in a variable:

```bash
export RUNPANEL_TOKEN="rpk_…"
curl "https://panel.example.com/api/projects" -H "Authorization: Bearer $RUNPANEL_TOKEN"
```

Signing in, two-step verification and the token management are not in it: they only work from a browser.

## Limits

- Live streams (SSE) and binary downloads cannot be read over MCP: to follow a deploy, poll `get_deployment`.
- The ZIP upload and the browser's `/api/nodes/…` forward do not accept tokens. A token reaches another server through `/api/cluster/forward/…` (the command line) or with `server` (MCP).
- **Deleting moves to the trash.** `DELETE /api/projects/{id}` and `DELETE /api/services/{id}` no longer delete at once: they move to the [trash](operations.md#the-trash) for 7 days and answer `{ success, trashed: true, trashId, purgeAfter, … }`. `POST /api/trash/{trashId}/restore` puts everything back as it was (202, then poll `GET /api/trash/{trashId}`). A script that must free the room at once uses `?permanent=1&confirm=<name>`, the delete of before — but only from a browser session: with a token, and so through MCP, deleting for good and emptying the trash answer 403 `browser_only`. An assistant moves to the trash and restores; it never destroys.
- A server with the **node** role mints no tokens: use those of the panel that manages it.
