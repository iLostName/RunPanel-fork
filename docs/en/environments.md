[← RunPanel](../../README.md) · [Italiano](../it/environments.md) · **English**

---

# Staging and pull request previews

A project from GitHub can have **environments**: sibling projects that run its code from another branch. A **Staging** copy follows a branch of its own, and every open pull request can get a **preview** (*anteprima*). Each environment is a project in its own right — its own container, folder, port, address and resources — linked to production:

- it **follows production's permissions**: whoever may manage production manages its environments, and a grant left on an environment itself counts for nothing ([Users and permissions](users.md));
- it **inherits production's variables**, under its own;
- it **never gets production's databases**, unless you pick them explicitly; it gets their **data** only through [Copia i dati da produzione](#copying-productions-data), anonymised;
- it **never changes production**: the only way code goes from staging to production is **Promuovi in produzione** (promote to production).

The project page shows the environments as a switch at the top: **Produzione**, **Staging** and one entry per preview (**PR #12**), each with its state. The interface is in Italian; labels are quoted as they appear.

## Staging

### Creating it

From production's page, **Altro › Crea staging** (needs managing production, **Creare progetti** and **Accesso all'host**, like Duplica). In one step the panel creates `<name> (staging)` with:

- the same repository, runtime, deploy contract and resources, and the same network access, start at boot, scheduled restart and auto-deploy setting as production;
- another branch: `staging` or `develop`, whichever the repository has (never production's branch: two environments on one branch would deploy every push twice);
- its own port (the first free one) and, when one can be proposed, its own address: `shop-staging.example.com` next to `shop.example.com` on the same domain, or an instant sslip.io address;
- its own webhook, registered when production deploys automatically.

Not copied: bind mounts (two containers must not write to one host folder), scheduled tasks, linked databases.

### Variables

Staging receives production's variables and shared groups, and **what you set on staging wins**: its own variables, then the groups it attaches, over everything inherited. **Variabili › Cosa riceve l'app** shows where each one comes from (*produzione «Shop»*, *gruppo «smtp» di «Shop»*).

A variable inherited from production that reads one of **production's databases** (`${{ db.shop.main.url }}`, directly or through a group) is **not handed down**: the Variables tab lists it with the reason, and staging's deploy carries on without it. Production's database links are never inherited either. To give staging data, link a database of its own; to really use production's, tick **Usa i database di produzione** when creating it (the dialog says what that means) or write the reference in staging's own variables.

### Promote to production

On staging's page, **Promuovi in produzione** opens a confirmation with:

- the commit staging **runs** (its live deployment, not the head of its branch), its author and date;
- the variables the two environments do not share, by name only: missing in production first — the ones that break a promoted app most often — then different values, then production-only;
- how production will take it.

Confirming deploys that exact commit on production through production's own deploy: its settings, its variables, its automatic return to the previous version and its deploy without downtime. Production is then **held at that commit** (*Fermo su …*), so the next push to its branch does not undo the promotion; **Torna all'ultimo commit** releases it. If staging moved on between the dialog and the click, the promotion is refused and the dialog reads it again.

### Deleting

Deleting staging (Impostazioni › Zona pericolosa) never touches production. Production cannot be deleted while it has environments: the dialog lists them and asks for a box to be ticked to delete them together (`DELETE /api/projects/{id}?environments=delete`).

Deleting puts them in the [trash](operations.md#the-trash): production goes there with its staging, in the same entry, and **Ripristina** brings them back together; a staging already in the trash on its own joins production's entry. Previews are deleted for real instead, as before, and come back with the next push. While a staging is in the trash it holds its place: to create a new one, restore it or delete it for good first.

## Pull request previews

### Turning them on

**Impostazioni › Anteprime**, on production (needs managing it, **Creare progetti**, **GitHub** and **Accesso all'host**: previews create projects by themselves). Off by default, and only for a GitHub repository whose events reach the panel:

- with the **webhook**, the panel rewrites it to receive pull request events as well as pushes, and refuses to turn previews on if GitHub does not accept it;
- with **Controllo nuovi commit** (polling) it asks GitHub for the open pull requests at the same interval; a GitHub token must be connected.

Settings: how many previews may run at once (default 3), after how many idle days one is stopped (default 7), the address, whether to write a commit status on the pull request, and **Le anteprime dormono dopo 15 minuti senza visite** (previews sleep after 15 minutes without visits): they stop and wake at the next visit, like an [app that sleeps](domains.md#apps-that-sleep). It comes ticked when previews are turned on for the first time; configurations that already existed stay as they are.

### What happens

- **A pull request opened, reopened or pushed to** against production's branch: its preview is created or redeployed, held at the pull request's head commit, as `<name> · PR #12`.
- **Address**: `pr-12.<domain>` on one of the panel's domains with a wildcard record (see [Domains](domains.md)), else an instant address `pr-12-<project>.<ip>.sslip.io` (HTTP only).
- **Variables**: staging's if production has staging, else production's, plus **Variabili delle anteprime** (in the same settings section), over everything inherited. Never production's databases, as above. The previews' variables have their own **Cronologia** (history), like a project's (see [Variables history](deploy.md#variables-history)).
- **Closed or merged**: the preview is removed with its containers, folders, address and its own databases.
- **Limits**: past the maximum, the preview idle the longest is stopped, and the list says so. A preview that sleeps does not count against the maximum. One with no activity for the idle days is stopped by an hourly sweep. Previews run on this server next to production: the list shows how many run and their total memory and CPU.
- **Pull requests from forks are never deployed by themselves**: they would run strangers' code on this server, with the previews' variables. The list shows them as **Da approvare**; **Approva** deploys exactly the head commit shown, and every new push must be approved again.
- **Commit status** (optional): `runpanel/preview` with the address, pending while it deploys, then success or failure. Only if the stored token may write commit statuses ("Commit statuses: Read and write", or the classic `repo:status` scope); otherwise it is skipped and the list says why.

The project page lists the previews under production's **Panoramica** with number, title, author, commit, state and address, and **Apri**, **Ridistribuisci**, **Ferma**, **Elimina**. Deleting a preview by hand keeps the pull request: its next push makes it again. Turning previews off removes them all.

## Copying production's data

On staging and on every preview, **Altro › Copia i dati da produzione** (or **Copia da produzione** on the overview's *Database collegati* card) brings the real data of one of production's databases into one of the environment's, with the **anonymisation rules** applied while it flows: only data already changed reaches staging. Production is **only read**, never written.

It takes managing production, the **console** on its database (its data is read) and managing the environment's databases (they are replaced).

Four steps:

1. **Da dove a dove** (from where to where): one of production's databases and one of the environment's, of the same engine at the same version or a newer one (a Redis also goes into a Valkey). The destination is always one of the environment's own: never production's or one with no project, and the panel refuses that through the API too. When the environment has none, the dialog offers to create one with the same engine and version. When staging's app still reads production's database through a reference in its Variables, the dialog says so: the copy would change nothing until it is removed.
2. **Regole** (rules): table, column and what to do. **Email finta** (`u3f9a…@esempio.invalid`: no mail reaches a real customer), **Nome finto** (from a fixed list), **Hash**, **Vuota** (NULL), **Valore fisso**, **Rimuovi righe** (all of them, or those where a column equals or differs from a text). **Suggerisci** proposes the columns that look personal: email, phone, first and last name, address, IBAN, tax code, IP, token, password. The rules belong to production: they apply to staging and to every preview.
3. **Anteprima** (preview), which writes nothing: how many rows each rule touches, the errors (a column that is gone, «Email finta» on a number, «Vuota» on a NOT NULL column, «Nome finto» on a unique column), the foreign keys removing rows would break, the columns that look personal and stay in clear — to confirm with **Va bene così** — and an estimate: *Circa 1.8 GB, 4–6 minuti. Lo staging resta fermo durante la scrittura.*
4. **Conferma**: type the environment's name.

The environment's overview follows the copy: **Leggo la produzione → Anonimizzo → Scrivo nello staging → Riavvio lo staging**, with **Annulla la copia**. At the end it says what the rules did: *12.400 email sostituite, 380 righe rimosse.*

How it works:

- **The same value becomes the same fake** in every table and every copy (an HMAC with a key of production's): relations hold, and without the key nothing leads back to the real value. NULLs stay NULL.
- **A rule changes a whole column**: it does not see personal data inside free text or a JSON. That is why the preview lists the columns that look personal and asks for a confirmation.
- **All or nothing**: when a copy fails, or is cancelled while it writes, the environment's database is emptied, never left half written. Cancelled before, it stays as it was; once everything is written and checked there is nothing left to cancel. A panel restart halfway through the write empties it too, and the environment's app stays stopped. While a copy runs, its two databases cannot be moved to another project nor deleted.
- **One copy at a time** per server, never during a restore. The limit is 10 GB, and the disk needs about twice the estimate plus 2 GB free. The temporary files are readable by the panel only, and the one holding the data in clear is deleted as soon as it is read.
- **MongoDB, Redis and Valkey are copied as they are**: rules do not apply, and the **Copia senza anonimizzazione** box is required. For Redis and Valkey it is not recommended: they often hold users' sessions and tokens. Redis and Valkey are read with `--rdb -`, never making production write anything: a version that does not know it is not copied.
- **Who sees what**: whoever manages the environment opens the preview; the rows a «Rimuovi righe» condition finds, and the sample values, only whoever also has the console on production's database, since they tell what it holds.
- **PostgreSQL** checks foreign keys at the end, so removing rows other rows point to blocks the copy already in the preview. **MySQL and MariaDB** would copy them anyway: the preview warns. MySQL and MariaDB do not mix.
- The rules are in the **project configuration** the backups save: restoring it puts them back.

**Expert mode**: three sample values per rule, before and after (only for whoever has the console on production's database), the dump's commands, the copy's full log (without values), the server's limit in GB.

## What is not covered yet

- An environment is one level deep: staging and previews of production, not environments of an environment.
- A staging copy needs a GitHub source; an uploaded ZIP has no branches.
- Previews are named per pull request number; branches without a pull request get none.

## API

`GET/POST /api/projects/{id}/environments`, `GET/POST /api/projects/{id}/promote`, `GET/POST /api/projects/{id}/data-copy`, `PUT /api/projects/{id}/data-copy/rules`, `POST /api/projects/{id}/data-copy/preview`, `GET/DELETE /api/projects/{id}/data-copy/{copyId}`, `GET/PUT /api/projects/{id}/previews`, `GET/PUT /api/projects/{id}/previews/env`, `GET/DELETE /api/projects/{id}/previews/env/history`, `GET /api/projects/{id}/previews/env/history/{versionId}`, `POST /api/projects/{id}/previews/env/history/{versionId}/restore`, `POST/DELETE /api/projects/{id}/previews/{previewId}`. Details in the catalogue an MCP client reads ([AI and MCP](mcp.md)).
