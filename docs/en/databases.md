[← RunPanel](../../README.md) · [Italiano](../it/databases.md) · **English**

---

# Databases and services

A *service* is a database managed by the panel: a labelled container, with its own volume and encrypted credentials. It lives on the server it was created on (with [several servers](multi-server.md), the one selected in the bar).

| Engine | Versions offered | Default port | Default variable |
|---|---|---|---|
| PostgreSQL | 18, 17, 16, 15, 14 | 5432 | `DATABASE_URL` |
| MySQL | 9, 8 | 3306 | `DATABASE_URL` |
| Redis | 8, 7, 6 | 6379 | `REDIS_URL` |
| MongoDB | 8.0, 7.0 | 27017 | `MONGODB_URL` |
| MariaDB | 11.8, 11.4, 10.11 | 3306 | `DATABASE_URL` |
| Valkey | 9, 8 | 6379 | `REDIS_URL` |

The versions are the majors supported by the official image; for MariaDB only the LTS releases, with their minor, because the `11` tag follows the newest 11.x. The version is stored per service: when the list changes, an existing service is left alone.

At creation the user and database are `runpanel` and `runpanel_db`, with a random password; they can be changed. Redis and Valkey only have a password. Seeing the credentials needs the Manage level on the service.

### MariaDB and Valkey

In **Database › Nuovo** they are under **Altri motori** (other engines), closed by default and already open in expert mode.

- **MariaDB** is compatible with MySQL: apps written for MySQL usually work unchanged. The app gets `DATABASE_URL` with the `mysql://` scheme, which MySQL drivers accept. Console, Dati (data), Database interni and Backup work as for MySQL, with the `mariadb`, `mariadb-dump` and `mariadb-admin` programs. The container upgrades itself when you change version (`MARIADB_AUTO_UPGRADE`).
- **Valkey** is compatible with Redis and open source under the BSD licence. The app gets the same `REDIS_URL`; Console, Dati and Backup work as for Redis, with `valkey-cli`.
- The new project wizard proposes MariaDB only when the repository uses the `mariadb` driver, and Valkey only when it uses `iovalkey` or Valkey GLIDE.
- In a cluster each server creates its own databases: a server running an older panel does not know the new engines, and the form asks for it to be updated.
- In expert mode the database's Panoramica shows the image and the programs the panel runs inside the container.

The port is published on every interface. To limit it to certain addresses, at creation or later, see [Network access](network.md).

## The database page

The same header as the project page (name renamed in place, status, Avvia/Riavvia/Ferma with a confirmation) and tabs: **Panoramica** (state, who uses it and which variable it receives), **Connessione** (connection), **Console**, **Database interni** (inner databases), **Backup**, **Impostazioni** (scheduled restart, mounts, permissions and deletion: **Sposta nel cestino** (move to the trash), or **Elimina subito per sempre** (delete now, for good) with the name to type; see [The trash](operations.md#the-trash)). On creation the name is proposed from the project (`my-site-db`, `my-site-cache` for Redis and Valkey) and the port is the first free one on the server, already checked; port, user, password and networks are under **Avanzate**.

## The console

Three modes: **Motore** (the engine's client, already signed in: `psql`, `mysql`, `mariadb`, `redis-cli`, `valkey-cli`, `mongosh`), **Shell** inside the container, and the container's live **Log**.

- Motore and Shell need the service running and the terminal permission on the service; every time the page opens there is a warning to accept, because from there data is deleted with no copy.
- Log shows the last 200 lines, works with the service stopped and is not saved.
- One session per person and per service, closed after 10 minutes idle.
- It is not a full terminal: you send one line at a time.

## Databases inside a service

In the **Database interni** (inner databases) tab a server can hold more than one: they are created and deleted, each with its own connection URL. The list merges what the engine reports with what the panel knows, and flags databases created outside the panel and those the engine no longer has.

- Names in lowercase, digits and underscore, at most 63 characters.
- System databases cannot be dropped; the main one goes only by deleting the service. A Postgres database with open connections is refused rather than force-closed.
- Redis and Valkey have no named databases: the page explains how to use `/0`, `/1` and so on.

## Linking to a project

A service linked to a project gives it its connection URL in an environment variable. The link is made at creation or later, and can be removed or moved to another project. The variable reaches the app at the next deploy and on every restart.

A **switch** decides whether to inject it:

- **on**: the injected value wins over a variable of the same name set by hand, and the deploy log says so;
- **off**: the project uses its own variables.

The variable name can be changed. If two services of the same project would use the same name, at creation the second gets `<NAME>_DATABASE_URL`; when editing an existing link, the panel refuses and suggests a free name.

**The host depends on the project's runtime:**

- a **Docker** or **Compose** project gets the container name and the *internal* port (`runpanel-svc-<slug>-<name>:5432`), because RunPanel attaches the app to the `runpanel-net-<slug>` network at every deploy. For Compose it generates an override file next to the panel's data, leaving the repository's compose file alone; a service with `network_mode` cannot be attached and the log says so;
- a **native** project (under PM2) or a container on `network: host` gets `localhost` and the published port.

The service page shows the URL from each point of view and which one is injected, the project's **Variabili** tab shows the host the app will receive, and the deploy log prints the URL with the password masked.

A service can also be **standalone**, with no project: it injects nothing.

**Deleting the project does not delete its services.** They stay standalone, with container and data, in the project's folder. The delete dialog lists them: each can go to the trash on its own, choosing whether its volume goes too when it is deleted for good, or a tick (off by default) sends them to the trash with the project. **Rimuovi app** (remove app) removes only the app and leaves project and services.

**A database in the trash** stops and keeps its container, volume, name and port for 7 days; meanwhile its project no longer receives its variable from its next start, as if it had been deleted. A new database with the same name is refused with «C'è un database con questo nome nel cestino: ripristinalo o eliminalo per sempre». **Ripristina** (restore) starts it again if it was running; if another database of the project took its variable meanwhile, it comes back linked without it, and the outcome says so. See [The trash](operations.md#the-trash).

## Folders shared with the host

A folder of the container can appear wherever you want on the host: configuration, logs, uploads, the data directory. You can add more than one, each can be switched on and, if needed, made read-only. It works for services and Docker projects alike, and needs the **Accesso all'host** permission.

A bind **replaces** the container's folder. That is why, the first time, the panel **seeds** it: it stops the service, copies the current content to the host keeping owners and permissions, and recreates the container. For the **engine's data directory** it also checks, before and after, that the databases are still there. If anything goes wrong it returns to the previous configuration by itself; if the panel goes down halfway, at the next start it rebuilds the last configuration that worked.

- If the host folder is not empty the panel stops and says so, with a box to adopt its content instead of copying over it.
- Refused: the data directory read-only, two binds on the same container path, the panel's data folder or one containing it, and a copy without at least 5% extra free space.
- Removing the data directory's bind needs a confirmation: the engine would go back to its previous volume, frozen at the moment the bind was added.

## Renaming a service

**Rinomina** changes the displayed name at once, everywhere: lists, notifications, backups. The **technical name** chosen at creation never changes, because it is part of the volume name (for example `runpanel-pg-<slug>-<name>`; `mysql`, `mariadb`, `redis`, `valkey` and `mongo` for the other engines; without `<slug>` for a standalone service) and Docker cannot rename volumes.

The **container** takes the new name at the next deploy of the linked project. The database restarts for a few seconds on the same volumes, and the old name stays as an alias on the project network, so an app still running keeps reaching it. If the new name already belongs to another container the rename is skipped and the log explains why. A standalone service only changes its displayed name.
