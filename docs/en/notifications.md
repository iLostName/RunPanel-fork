[← RunPanel](../../README.md) · [Italiano](../it/notifications.md) · **English**

---

# Notifications

The panel says what happened in three places:

- **the bell** in the top bar, and the **Notifiche** page it opens: every account has one, and sees in it only what it may see;
- **push notifications**, on a phone or a computer, even with the panel closed: every account turns them on for itself, on its own devices, and receives only what it may see;
- **channels**, which send the same events outside the panel: email, Telegram, Discord, Slack, ntfy, or a signed webhook to a service of yours.

The bell and the channels concern the server selected in the bar: with [several servers](multi-server.md) each one keeps its own notifications and its own channels. Push notifications concern the panel you have open (see below).

## The bell

Every event is filed here, whatever the channels are set to. Who sees it:

- about a **project** or a **service** (a crash, a deploy, a scheduled restart): whoever can see that project or service, decided when the list is read, so a grant given or removed later applies to old notifications too;
- about the **machine** or the **panel**: whoever holds the permission for the page that shows the same thing (Backup for backups, Updates for updates, Storage for the disk, Diagnostics for Docker and for the security of the server; Monitor for anything without one);
- the **owner** sees everything.

Read and unread are per account. Following a notification marks it read; **Segna tutte come lette** clears the count on every tab where the account is open. The bell updates live (Server-Sent Events, one connection per tab, given up while the tab is in the background); if a proxy buffers the stream, it falls back to checking every minute.

The **Notifiche** page filters by unread, topic and severity. Notifications are kept 30 days, and never more than the latest 5000.

## On your phone and computer

In **Account › Notifiche push**, which **Su questo dispositivo** on the Notifiche page also opens, as does the link at the bottom of the bell for whoever does not manage the channels. Every account turns them on for itself, whatever its permissions, on each of its devices: in the browser or the installed app press **Attiva le notifiche**, answer **Allow** to the browser, and a test arrives at once. The device appears under **I tuoi dispositivi** with a name you can change ("Marco's iPhone").

- **What arrives.** For each device you choose the events and what to send, as for a channel, from **Modifica** in its menu. Only what that account may see arrives, by the bell's rules, checked when the event happens and again when the notification leaves.
- **What it says.** A title and one plain sentence: "Deploy fallito — api", "Il motivo e il log sono nella pagina del progetto". Never an error, a log line, a commit message or a path, because a notification is read on a lock screen too: the details stay in the panel. Tapping it opens its page, in the panel's window if one is open, and marks it read.
- **One per project.** A new notification about the same project or service takes the place of the old one, without sounding again if the old one is less than two minutes old. Notifications close together are joined as on the channels, and to a phone that was off the push service delivers, where it can, only the latest one per project.
- **The number on the icon.** The installed app's icon shows how many notifications you have unread, the bell's own count: it follows the bell and every push, and goes away when everything is read. Chrome and Edge on a computer, Safari on a Mac and the home-screen app on iPhone and iPad show it; on Android the icon has the notification dot.
- **Invia una prova** on every row; **Spegni** stops a device without removing it; **Rimuovi** removes it. **Esci** also removes the device you sign out from, so whoever signs in next in that browser does not get your notifications. A browser receives one account's notifications: if another account signs in there, the previous one's stop arriving there.

What it needs, and the section says so when something is missing:

- **HTTPS.** Browsers send notifications only to an address with the padlock (or `localhost`). On `http://<ip>:3000` the section explains why and leads to **Impostazioni › Generale › Metti il pannello su HTTPS**.
- **On iPhone and iPad** they reach only the app added to the home screen, from iOS 16.4 on; never the browser. The section shows the three steps to add it, and they are turned on from the app.
- **The permission.** Once denied, the browser does not ask again: the section says where to unblock it in that browser (the site settings, or on iPhone Settings › Notifications › RunPanel).

How it works: the panel uses Web Push (VAPID signatures and `aes128gcm` encryption, RFC 8292 and 8291) with no service besides the browser's own — Google for Chrome and Android, Mozilla for Firefox, Apple for Safari, Microsoft for Edge on Windows — which forwards the encrypted message without being able to read it. The panel's keys are made the first time and stored encrypted with its key, like every device's subscription. A device its push service no longer knows (a 404 or 410 answer) leaves the list. If the panel's key changes (a backup restored elsewhere), devices show as **Da riattivare** and renew themselves the first time the panel is opened on them. The panel sends only to known push services; a browser with a service of its own is added with `RUNPANEL_PUSH_SERVICES` (see [Configuration](configuration.md)).

**With several servers**, each panel pushes its own events to the devices that turned notifications on at its address, and the number on the icon counts its bell. For a linked server with the Panel role, turn them on there too, opening it at its own address. A node has no interface: its events stay in its bell (with that server selected) and in its channels, so to get them on a phone add a channel, ntfy for instance, with that server selected.

## Acting from a notification

Some notifications carry buttons, to do the first thing without opening the panel. Only whoever may use them sees them, with the usual permissions: restarting and deploying need at least the *Operatore* (operate) level on the project.

| Notification | Buttons |
|---|---|
| A project stopped by itself, an app does not answer, a project's CPU or memory over 90% | **Riavvia**, **Apri** |
| Deploy failed | **Rollback**, **Apri**. No Rollback when the previous version already came back online by itself, when the project does not come from GitHub, or when no deploy worked before |
| Deploy skipped because the CI did not pass | **Deploy comunque**, **Apri** |
| A cron gone quiet, an app that did not wake, an app's error new or come back | **Apri** |

On **push notifications** the buttons show in Chrome and Edge, on a computer and on Android; Safari and Firefox show none, and the tap opens the page as always.

- **Riavvia** acts at once, without opening anything: the notification turns into "Riavvio di shop in corso…", then "shop riavviato" or "Riavvio non riuscito: apri il pannello".
- **Rollback** opens the project with the question already open: "Tornare a abc1234 («fix login»)?". Going back is a new deploy of that commit, so it takes as long as a deploy, and the project stays on that commit until you choose to follow the branch again, as with **Scegli la versione**.
- **Deploy comunque** opens the same question for the commit the CI held back, and does what **Deploy comunque** on the Deploy tab does.

A button works for 60 minutes and once, and belongs to the device's account: it needs that account's session too, so whoever reads the lock screen cannot use it. The permission is checked when you press it, not when the notification left. From notifications each person takes at most 10 actions every 10 minutes. In the activity log a restart or a deploy made this way is the usual one, with your name and "da una notifica push".

### The Telegram bot: commands and buttons

A Telegram channel can also listen: in its dialog turn on **Comandi e bottoni**. The bot answers only whoever linked their own account, and each person can do from the bot only what they can do in the panel. Under the switch is its state: "In ascolto · ultimo contatto 12 s fa", or why it is not listening.

- **One channel per server.** The panel asks Telegram for the bot's messages by keeping a request open (long polling): as for alerts, no address reachable from the internet is needed. With the switch off, the panel asks Telegram nothing. With it on, **Rileva** shows the chats that wrote to the bot since it has been listening.
- **Linking.** In **Account › Telegram** press **Collega**: a link `t.me/<bot>?start=…` and its QR code appear, valid for 10 minutes. In Telegram press **Start**, and the page turns into "Collegato come @mario". You unlink from the same section, by writing /scollega to the bot, or whoever manages users does it from the user's page. The link also goes by itself when you change or reset your password, sign out of all other devices, turn two-step sign-in on or off, or when the account is disabled. The section shows only where the bot listens, or while your account is still linked, so you can unlink it.
- **The buttons under alerts** of the channel, in the same cases as push notifications: **🔄 Riavvia**, **⏪ Torna a abc1234**, **🚀 Deploy comunque** and **Apri**, which is there only with the panel's public address (**Impostazioni › Generale**). **Riavvia** acts at once: under the alert appears "⏳ Riavvio di shop chiesto da @mario", then "✅ shop è di nuovo attivo". **Torna a…** and **Deploy comunque** ask whoever pressed first, and only they can answer: "Sì, torna indietro" or "Annulla", for 2 minutes. In a group whoever presses decides, with their own permissions, and a refusal is shown to them alone. A message joining several alerts has **Apri** only.
- **The commands**, only in a private chat with the bot; in a group it answers "Scrivimi in privato", since everybody would read the answer.

| Command | What it does |
|---|---|
| `/stato` | How many projects are running, stopped and in error among those you see, and the ones in error by name. With the Monitor permission also the server's CPU, memory and disk |
| `/log shop` | The last 20 lines of the app's log, for whoever may read the project |
| `/deploy shop` | A deploy, after a confirmation. The bot follows it and says how it ended |
| `/riavvia shop` | A restart, after a confirmation |
| `/scollega` | The bot forgets this Telegram account |

A name matching several projects makes you choose with buttons; a project you cannot see is "Progetto non trovato", as in the panel. To whoever has not linked an account the bot answers "Non ti conosco", once an hour, then stays silent. A button already used or expired does nothing and says what to write instead, for instance "scrivi /riavvia shop".

Each person sends the bot at most 20 messages or buttons a minute, and takes at most 10 actions every 10 minutes, push notifications included. In the activity log: who turned the commands on and off, who linked and unlinked, and every restart or deploy with the name of whoever asked and "da Telegram (@mario)".

**Logs on Telegram.** The bot takes out of the lines the values of the project's variables and the passwords of its linked databases, but a secret the app prints in another form stays: keep it in mind before asking for /log. Answers go only to the private chat of whoever asked.

**With several servers** each server has its own channels and its own bot, which acts on that server's projects. Use a different bot for each server: the same bot on two servers fights over the messages, and the channel says so, "Questo bot riceve già i comandi altrove: spegnili lì o usa un bot diverso per questo server". The panel never removes a webhook set on the bot by itself.

## Channels

In **Impostazioni › Generale › Notifiche**, for the owner and whoever holds the **Notifications** permission. A channel receives the events it asked for about *every* project on the server: holding the permission means reading what the panel says about all of them.

| Channel | What it needs |
|---|---|
| **Email** | One or more addresses, and the panel's mail server (see below) |
| **Telegram** | A bot token from `@BotFather` and the chat: write to the bot, then **Rileva** lists the chats that wrote to it |
| **Discord** | A channel webhook URL (channel settings › Integrations › Webhooks) |
| **Slack** | An *Incoming Webhooks* URL (`https://hooks.slack.com/services/…`) |
| **ntfy** | A topic, subscribed to in the ntfy app; optionally your own server and an access token |
| **Webhook** | An https URL (http only towards a private address) and a signing secret |

For each one you choose a name, the **events** it receives, and **what to send**: *Tutto*, or *Solo quando qualcosa va storto* — failures, crashes, low disk. That is how "tell me on Telegram when a deploy fails" is set: Telegram, the deploy event, only problems. A problem that resolves (Docker answering again, the disk back above its threshold) is still sent, so a warning is never left without its all-clear. An event added in a later release takes its default on channels saved before it existed.

A new channel is tested as soon as it is saved; **Invia una prova** sends another test at any time. Secrets (bot token, webhook URLs, the signing secret, header values, the ntfy token) are encrypted at rest with the panel's key and never shown again: on edit the field reads *configurato*, and leaving it empty keeps what is stored. The list shows, per channel, the outcome of the last delivery — *Ultimo invio non riuscito: …* with the reason, every secret removed.

### Weekly summary

In each channel's dialog, **Riepilogo settimanale** (weekly summary), off by default: once a week, on the day and at the time you choose (Monday at 09:00 if you change nothing), one message with how the week went. Under it, when the next one goes, for example «Prossimo invio: lunedì 8 dicembre alle 09:00». Day and time are in the panel's zone (**Impostazioni › Generale**). The channel list marks it with **Riepilogo settimanale**.

What it says about the last seven days:

| Line | What |
|---|---|
| **Deploy** | How many, and the projects of the failed ones. Pushes waiting for the CI and skipped ones are not counted: they are not deploys |
| **Disponibilità** (uptime) | The apps with a health check: all at 100%, or the worst ones with their outages and how long they lasted. The time an [app sleeps](domains.md#apps-that-sleep) is not an outage |
| **Backup** | Succeeded, partial, failed (with the policy) and how much they weigh |
| **Disco** (disk) | How much is used and how much it grew (from the Monitor's history), how much is left to write, and, when it grows, how soon it fills at this pace |
| **Allarmi** (alarms) | High CPU or memory, apps or databases that stopped by themselves, Docker unreachable, low disk, failed tasks: how many times |
| **Cron** | The [cron checks](automation.md#cron-checks) that did not make themselves heard |
| **Traffico** (traffic) | Requests and visitors, against the week before, and the busiest project, when the [traffic statistics](domains.md#traffic-statistics) are on |
| **Sicurezza** (security) | How many points of the [security check](operations.md#security-check) are left to fix |

- **A line with nothing to say is left out.** A quiet week is a single line, «Settimana tranquilla: nessun deploy fallito, nessuna interruzione, backup tutti riusciti.», with the traffic's under it when there is any.
- **Its colour**: red when a backup failed or an app was down for more than an hour; amber when a deploy failed, a backup was only partial, an app had an outage, a cron went quiet, an alarm went off or security points are left to fix (accepted ones do not count); green otherwise.
- **Short lists**: five names at most, then «e altri 3» (and 3 more); everything under 2,500 characters, so it arrives whole on Slack too.
- **Vedi l'anteprima** (see the preview) shows the summary as of now in the dialog, without sending it; in expert mode also the raw numbers, skipped pushes included. **Invia ora un'anteprima** (send a preview now), for a saved channel, sends it to that channel at once (5 a minute at most) and says how it went; the scheduled summary still goes on its day. In the activity log: *Riepilogo settimanale inviato a mano*.
- **If the panel is off** at the time, the summary goes as soon as it is back, if that is within 12 hours; beyond that it skips to the next week. It never arrives twice in the same week: moving the day or the hour right after a summary takes effect the following week.
- It does not go through the bell nor is it joined with other alerts: it belongs to the channel. A channel set to *Solo quando qualcosa va storto* still receives it, green included. A webhook receives it with `event` set to `weekly.summary` and the numbers in `data` (see below).
- **With several servers** each server sends its own summary on its own channels, with its name in the title.

### The mail server

**Impostazioni › Generale › Server di posta**, the owner's alone: the same server will carry invitations and password resets, and whoever controls it reads them. Pick a provider (Gmail, Outlook, Microsoft 365, iCloud, Aruba, Brevo, Mailgun) or type your own; host, port and security are under *Avanzate*.

- **STARTTLS** on 587, **TLS** on 465; *Nessuna* only for a relay on your own network.
- Gmail, Outlook and iCloud want an **app password**, not the account's.
- *Accetta certificati non verificati* is for an internal server with its own certificate; on the internet leave it off.
- **Invia una prova** sends a test email. Errors are explained: a TLS mode that does not match the port, a refused password, a port blocked by the provider (many block 25).

### ntfy

On `ntfy.sh` anyone who knows a topic's name can read it, so the panel proposes a hard-to-guess one. With your own server, put its address under *Avanzate*, with an access token if the topic is protected. Messages are sent with ntfy's JSON API: errors are high priority, never *max*, which would break through do-not-disturb.

### Webhook

Every notification is a `POST` with a JSON body:

```json
{
  "id": "Xq2…",
  "event": "deploy.finished",
  "level": "danger",
  "title": "Deploy fallito — api",
  "text": "Commit: 4d480c7 …\nErrore: exit code 1",
  "url": "https://panel.example.com/projects/abc",
  "server": null,
  "at": "2026-11-18T10:00:00.000Z",
  "data": { "slug": "api", "ok": false, "trigger": "webhook", "…": "…" }
}
```

`event` is the event key (`test` for a test, `weekly.summary` for the [weekly summary](#weekly-summary), with the week's numbers in `data`: deploys, uptime per app, backups, disk, alarms, crons, traffic and security); `level` is `ok`, `info`, `warn` or `danger`; `url` is set when the panel's public address is (**Impostazioni › Generale**); `server` is the server's name in a cluster. `data` carries the event's own fields and may grow between releases. A webhook gets every event on its own, never joined, up to 30 every 10 minutes.

Headers:

| Header | Value |
|---|---|
| `X-RunPanel-Event` | the event key |
| `X-RunPanel-Delivery` | one id per delivery, the same on its retry: use it to ignore duplicates |
| `X-RunPanel-Timestamp` | Unix seconds when it was sent |
| `X-RunPanel-Signature` | `v1=` followed by the hex HMAC-SHA256, with the signing secret, of `<timestamp>.<body>` |

To verify, compute the HMAC over the **raw body exactly as received** (not re-serialised JSON), compare in constant time, and refuse a timestamp more than **5 minutes** from your clock: since the timestamp is signed, that is what stops a captured request from being replayed later.

```js
// Node.js
import { createHmac, timingSafeEqual } from "node:crypto";

function verify(secret, headers, rawBody) {
  const timestamp = headers["x-runpanel-timestamp"];
  const signature = headers["x-runpanel-signature"] ?? "";
  if (!/^\d+$/.test(timestamp ?? "") || Math.abs(Date.now() / 1000 - Number(timestamp)) > 300) return false;
  const expected = "v1=" + createHmac("sha256", secret).update(`${timestamp}.${rawBody}`).digest("hex");
  const a = Buffer.from(expected), b = Buffer.from(signature);
  return a.length === b.length && timingSafeEqual(a, b);
}
```

```python
# Python
import hashlib, hmac, time

def verify(secret: str, headers, raw_body: bytes) -> bool:
    timestamp = headers.get("X-RunPanel-Timestamp", "")
    signature = headers.get("X-RunPanel-Signature", "")
    if not timestamp.isdigit() or abs(time.time() - int(timestamp)) > 300:
        return False
    mac = hmac.new(secret.encode(), timestamp.encode() + b"." + raw_body, hashlib.sha256).hexdigest()
    return hmac.compare_digest("v1=" + mac, signature)
```

Any 2xx is a success. A redirect is not followed (it counts as a failure: use the final address), and the receiver's reply is not shown in the panel, only its status code. Custom headers (an `Authorization`, an API key) are under *Avanzate*; their values are stored with the secrets.

## What is notified

| Event | When |
|---|---|
| **Un progetto si è fermato da solo**, **Un servizio si è fermato da solo** | The process is gone and the panel did not stop it (two separate switches, confirmed over two readings) |
| **Riavvio programmato** | A scheduled restart performed, or the attempt after a crash failed |
| **Docker non risponde** | The daemon becomes unreachable, and when it is back (not if it was already down when the panel started) |
| **Un'app dormiente non si è svegliata** | A visit tried to wake an [app that sleeps](domains.md#apps-that-sleep) and it did not start: once per series of attempts, and again when it wakes up again |
| **Deploy concluso** | Always for automatic deploys; for manual ones only when they fail, or when they waited for the CI. Also "Deploy non eseguito", a warning, when a push is skipped because its CI is red, does not finish in time or cannot be read with the token ([Waiting for the CI](automation.md#waiting-for-the-ci)) |
| **Backup concluso** | Succeeded, partial or failed, with artifacts, size and duration |
| **Copia dei dati di produzione in uno staging** | A [copy of production's data](environments.md#copying-productions-data) into a staging or a preview failed, or was cut short by a panel restart. A successful one only when a token started it (an AI assistant, a script): the one started from the page is on your screen. On by default |
| **Aggiornamento del pannello disponibile** | The check found new commits |
| **Il pannello è ripartito** | After a restart or an update; off by default |
| **Spazio su disco in esaurimento** | See below. When the [trash](operations.md#the-trash) takes room it says so: emptying it frees it at once |
| **Il cestino sta per eliminare qualcosa** | The day before a project or a database in the [trash](operations.md#the-trash) is deleted for good, once; and once if the clean-up fails to delete it (it tries again every 6 hours). On by default |
| **Un progetto si sposta su un altro server** | When a [move](multi-server.md#moving-a-project-to-another-server) finishes, with its minutes of maintenance; when a DNS record must be changed by hand, with the record; when it is undone; when it stops halfway and waits for you to decide. On by default |
| **Un problema grave di sicurezza del server** | The [security check](operations.md#security-check) finds something red that was not there before, such as a database open to everyone or Docker reachable from the network: at most once a day per check, never for an accepted risk. Off by default; on a phone it only says there is a problem, the details are in the panel |
| **Un'app non risponde** | Two missed health checks in a row (one a minute, for every app with a port), and again once it has answered for a few minutes |
| **CPU o memoria sopra il 90%** | The server or a project, for at least 5 minutes; again when it is back under 80% for 5 more |
| **Un'attività pianificata non riesce** | A scheduled task that fails or hits its time limit, at most every 12 hours while it keeps failing, and again when it works ([scheduled tasks](automation.md#scheduled-tasks)) |
| **Un cron non si fa sentire** | A cron check whose call does not arrive within its tolerance, arrives with a failure, or never follows a `/start` with its end, and a task with **Avvisami anche se non parte** that skips an occurrence: once per outage, and again when it is back to normal ([cron checks](automation.md#cron-checks)) |
| **Un errore nuovo in un'app**, **Un errore risolto è tornato** | An app with [error collecting](operations.md#app-errors) on sends an error never seen before, or one marked resolved comes back: production only (unless **Avvisami anche per staging e anteprime**) and real errors only. A project's new errors make one message every 15 minutes, saying how many more arrived; on a phone the notification does not quote the error |

What is notified is the moment a threshold is crossed, not the state.

### Disk space

- **Low**: under 10% or 4 GB free, or under 5% of inodes. Everything still works, but the next build or a large volume copy can fill the rest.
- **Critical**: under 2 GB (the reserve below which a backup does not start), under 3%, or under 2% of inodes. Backups refused, builds failing, databases unable to write.

The check runs every five minutes, the first 90 seconds after start, on the data disk and, if different, Docker's. Every scheduled backup policy is compared with the space it will need (twice the last archive plus the reserve): if it will not fit, the warning arrives before the run. Thresholds have a margin before counting as recovered, and recovery is notified.

## So that it does not become noise

- **Once per quarter of an hour** for the same event about the same subject (a project, a disk, a policy): a project that keeps falling does not hide another, and the next message says how many times it happened in between. Deploys, backups and scheduled restarts are never held back, nor are the two app-health alerts, which already wait before warning and before giving the all-clear. The bell counts the repeats on the notification that announced them.
- **Bursts are joined** per channel and per device: the first message goes out at once, what follows within a minute (two for email) arrives as one message listing them. When Docker stops, twenty services stopping with it are one message, not twenty.
- **One retry** after a temporary failure (timeout, 5xx, 429 honouring its wait).

## When a notification does not go out

Nothing is blocked: a deploy does not fail because a channel does not answer. The reason is on the channel's row and in the panel's log, explained where the service is cryptic: with Telegram, `chat not found` usually means you have not written to the bot yet; with email, see the mail server above. For a push notification, the device's row in Account says it; if nothing arrives despite "Ultimo invio riuscito", check that the browser's notifications are not turned off in the system settings or by "Do not disturb".

## Upgrading from Telegram-only

The bot configured before channels existed becomes the first channel, *Telegram*, with the same events, the first time the panel reads its channels. In a cluster the bot was shared: each server that had it makes its own copy, and from then on each server's channels are its own. A server added to the cluster after the upgrade starts with no channels.
