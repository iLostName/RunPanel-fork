<div align="center">

<img src=".github/assets/logo.png" alt="RunPanel" width="88" height="88">

# RunPanel

**Il tuo server, i tuoi deploy.** Un pannello self-hosted che distribuisce da GitHub, da uno ZIP
o da un Dockerfile, con il build in diretta, database su richiesta e backup che si ripristinano davvero.

**Italiano** · [English](README.md)

[![Next.js](https://img.shields.io/badge/Next.js-16-000000?style=flat-square&logo=next.js)](https://nextjs.org) [![React](https://img.shields.io/badge/React-19-61DAFB?style=flat-square&logo=react&logoColor=black)](https://react.dev) [![TypeScript](https://img.shields.io/badge/TypeScript-strict-3178C6?style=flat-square&logo=typescript&logoColor=white)](https://www.typescriptlang.org) [![Node.js](https://img.shields.io/badge/Node.js-20+-5FA04E?style=flat-square&logo=nodedotjs&logoColor=white)](https://nodejs.org) [![Docker](https://img.shields.io/badge/Docker-runtime-2496ED?style=flat-square&logo=docker&logoColor=white)](https://www.docker.com) [![PM2](https://img.shields.io/badge/PM2-runtime-2B037A?style=flat-square&logo=pm2&logoColor=white)](https://pm2.keymetrics.io) [![SQLite](https://img.shields.io/badge/SQLite-store-003B57?style=flat-square&logo=sqlite&logoColor=white)](https://sqlite.org) [![PostgreSQL](https://img.shields.io/badge/PostgreSQL-store-4169E1?style=flat-square&logo=postgresql&logoColor=white)](https://www.postgresql.org) [![License](https://img.shields.io/badge/License-MIT-3B82F6?style=flat-square)](#licenza)

[Avvio rapido](#-avvio-rapido) · [Funzionalità](#-cosa-fa) · [Schermate](#-il-pannello) · [Documentazione](#-documentazione) · [Sicurezza](#-sicurezza)

<br>

<picture>
  <source media="(prefers-color-scheme: dark)" srcset=".github/assets/overview-dark.webp">
  <img src=".github/assets/overview-light.webp" alt="Panoramica di RunPanel: lo stato a colpo d'occhio, le risorse dell'host, l'attività recente e i progetti raggruppati in cartelle" width="100%">
</picture>

</div>

<br>

## ✨ Cosa fa

<table>
<tr>
<td width="50%" valign="top">

### 🚀 Distribuisce qualsiasi cosa
Node.js, siti statici, Docker, Compose, o un runtime personalizzato con i tuoi comandi. Un repository può dichiarare il proprio contratto di deploy in `runpanel.json`.

</td>
<td width="50%" valign="top">

### 📡 Deploy in diretta
L'output del build arriva al browser mentre il deploy gira, su una sola connessione SSE per progetto.

</td>
</tr>
<tr>
<td valign="top">

### ⏪ Torna a una versione precedente
Scegli un commit qualsiasi dalla cronologia del branch e distribuisci quello. Il progetto ci resta fermo, e l'auto-deploy viene sospeso invece di riportarlo avanti in silenzio.

</td>
<td valign="top">

### 🗄️ Database su richiesta
PostgreSQL, MySQL, MariaDB, Redis, Valkey e MongoDB creati come container etichettati con i propri volumi. La connection URL arriva nell'app solo con un interruttore esplicito.

</td>
</tr>
<tr>
<td valign="top">

### 💾 Backup che si ripristinano
Dump programmati dei database, dello store del pannello, della configurazione e dei volumi dei progetti, in un unico zip verificabile, copiato in tutte le destinazioni che scegli — dischi locali, bucket S3-compatibili, server SFTP e NAS, cartelle WebDAV (Nextcloud e simili), Telegram con il tuo account (diviso in parti se serve), con rclone Google Drive, OneDrive o Dropbox, e un altro server RunPanel del tuo cluster — ognuna con la sua conservazione, e se vuoi cifrato con una password tua.

</td>
<td valign="top">

### 👥 Utenti e permessi
Più account, inviti con link a scadenza, livelli Lettura / Operatore / Gestione su cartelle, progetti e servizi, e un registro di chi ha fatto cosa.

</td>
</tr>
<tr>
<td valign="top">

### 🔁 Torna su dopo un riavvio
Genera e installa la unit systemd (o una riga cron `@reboot`), controlla che Docker parta all'avvio e rimette su progetti e servizi nell'ordine che hai scelto.

</td>
<td valign="top">

### 🛡️ Porte limitate alle reti che indichi
Qualunque database o app può essere ristretto a indirizzi specifici, con le reti della macchina proposte come caselle da spuntare.

</td>
</tr>
<tr>
<td valign="top">

### 🧹 Manutenzione di Docker
Retention delle immagini per progetto, rilevamento degli orfani e pulizia dei volumi che chiede prima di distruggere dati.

</td>
<td valign="top">

### 🩺 Diagnostica
Una pagina che dice cosa non va in questa installazione e cosa premere per sistemarlo.

</td>
</tr>
<tr>
<td valign="top" colspan="2">

### 🔐 Un sottodominio per progetto
Aggiungi un dominio una volta e dai a ogni progetto `app.tuodominio.it`: il pannello scrive i blocchi per l'nginx che usi già, ottiene e rinnova un certificato Let's Encrypt per ogni nome — anche tramite l'API di Cloudflare, nuvola arancione compresa — e tiene i progetti limitati dietro la stessa lista di indirizzi — senza toccare la tua configurazione di nginx.

</td>
</tr>
<tr>
<td valign="top" colspan="2">

### 🌐 Più server
Collega altre installazioni di RunPanel a questa: stessi account ovunque, progetti, database, backup, monitor, diagnostica e aggiornamenti di ogni server nelle stesse liste, con una scheda per server per carico, disco e avvisi, tutto da un solo pannello — sulla tua rete privata, con richieste firmate e niente esposto su internet.

</td>
</tr>
<tr>
<td valign="top">

### 🧭 Nuovo progetto in tre passi
Scegli il repository o trascina uno ZIP: il pannello riconosce l'app (Next.js, Vite, Docker, Python, Go…), propone porta, database e indirizzo, e la mette online seguendo il primo deploy dal vivo. Se qualcosa non va, non resta niente a metà.

</td>
<td valign="top">

### 🧩 App pronte da installare
n8n, WordPress, Uptime Kuma, Umami, Ghost, Vaultwarden, Gitea e MinIO a un clic: solo le domande che servono, password generate, database incluso, primo deploy fatto.

</td>
</tr>
<tr>
<td valign="top">

### 📈 Metriche, allarmi e uptime
Storico di CPU, memoria, disco e rete con grafici su 1 ora, 24 ore e 7 giorni, avvisi quando qualcosa resta al limite, e un controllo ogni minuto che le app rispondano, con incidenti e percentuale di uptime, più una pagina di stato pubblica, facoltativa, per le app che scegli.

</td>
<td valign="top">

### 🔔 Avvisi dove li leggi
Email, Telegram, Discord, Slack, ntfy o un webhook firmato, ognuno con i suoi eventi, più una campanella nel pannello che si aggiorna da sola.

</td>
</tr>
<tr>
<td valign="top">

### 🔑 Verifica in due passaggi
App di autenticazione con codici di recupero, dispositivi ricordati e sessioni revocabili; il proprietario si recupera dal terminale del server.

</td>
<td valign="top">

### 🔎 Guarda dentro i database
Tabelle, righe, chiavi e documenti, e query in sola lettura con limiti di righe e di tempo, dalla pagina del database.

</td>
</tr>
</table>

## 📺 Deploy in diretta

Premi **Deploy** e il log del build scorre nel browser mentre succede: installazione, build, avvio, health check. Quando il processo risponde, il badge passa a *In esecuzione*.

<div align="center">
<img src=".github/assets/deploy-live.gif" alt="Un deploy di RunPanel: il log del build scorre in diretta e il progetto passa a In esecuzione" width="100%">
</div>

## 💻 Il pannello

> [!NOTE]
> Le schermate mostrano il pannello vero, con i progetti di uno studio inventato su un server di prova, nel tema chiaro o scuro come il tuo GitHub. `node scripts/readme-screenshots.mjs` le rifà da una build nuova.

<table>
<tr>
<td width="50%" valign="top">
<picture>
  <source media="(prefers-color-scheme: dark)" srcset=".github/assets/projects-dark.webp">
  <img src=".github/assets/projects-light.webp" alt="Elenco dei progetti, raggruppati in cartelle">
</picture>
<p align="center"><b>Progetti</b>: cartelle, stato, runtime, porta e ultimo deploy</p>
</td>
<td width="50%" valign="top">
<picture>
  <source media="(prefers-color-scheme: dark)" srcset=".github/assets/project-dark.webp">
  <img src=".github/assets/project-light.webp" alt="Dettaglio di un progetto">
</picture>
<p align="center"><b>Dettaglio progetto</b>: risorse, uptime, log, deploy, variabili, file</p>
</td>
</tr>
<tr>
<td valign="top">
<picture>
  <source media="(prefers-color-scheme: dark)" srcset=".github/assets/variables-dark.webp">
  <img src=".github/assets/variables-light.webp" alt="Le variabili d'ambiente di un progetto">
</picture>
<p align="center"><b>Variabili</b>: cifrate, nascoste finché non le mostri, salvate e ridistribuite in un colpo</p>
</td>
<td valign="top">
<picture>
  <source media="(prefers-color-scheme: dark)" srcset=".github/assets/backups-dark.webp">
  <img src=".github/assets/backups-light.webp" alt="Backup">
</picture>
<p align="center"><b>Backup</b>: pianificazioni, più destinazioni, cronologia</p>
</td>
</tr>
<tr>
<td valign="top">
<picture>
  <source media="(prefers-color-scheme: dark)" srcset=".github/assets/monitor-dark.webp">
  <img src=".github/assets/monitor-light.webp" alt="Monitor">
</picture>
<p align="center"><b>Monitor</b>: CPU, memoria e uptime di ogni processo</p>
</td>
<td valign="top">
<picture>
  <source media="(prefers-color-scheme: dark)" srcset=".github/assets/user-detail-dark.webp">
  <img src=".github/assets/user-detail-light.webp" alt="Permessi di un utente">
</picture>
<p align="center"><b>Accessi</b>: livelli per cartella, progetto e servizio</p>
</td>
</tr>
<tr>
<td colspan="2" valign="top">
<picture>
  <source media="(prefers-color-scheme: dark)" srcset=".github/assets/phone-dark.webp">
  <img src=".github/assets/phone-light.webp" alt="RunPanel su un telefono: la panoramica, i progetti e un progetto">
</picture>
<p align="center"><b>Sul telefono</b>: la barra delle schede sotto il pollice, «Altro» per il resto, i dialog come fogli dal basso; si installa come un'app</p>
</td>
</tr>
</table>

<details>
<summary><b>Le voci del menu</b></summary>
<br>

Sistema, Accessi e Impostazioni raggruppano più pagine in schede, ognuna con il suo indirizzo.

| Voce | A cosa serve |
|---|---|
| **Panoramica** | stato di tutto, in una schermata: cartelle per raggruppare progetti e servizi, più i servizi senza progetto; con più server, una scheda per server e tutto diviso per server |
| **Progetti** | deploy, log in diretta, storico, variabili, file, terminale, impostazioni |
| **Servizi** | database gestiti, i loro database interni, collegamenti ai progetti |
| **Backup** | policy, destinazioni, esecuzioni, archivi, ripristini |
| **Monitor** | processi e container con CPU, memoria e uptime, più il riepilogo dell'host (di ogni server, se sono più d'uno) |
| **Sistema** | *Diagnostica* (cosa manca e cosa premere), *Avvio automatico* (cosa torna su dopo un riavvio), *Aggiornamenti* (versione, commit nuovi, il pulsante che li applica), *Domini* (i domini serviti da nginx e il sottodominio di ogni progetto), *Pulizia Docker* (cosa occupa il disco e cosa si recupera), *Server* (le installazioni collegate: stato, versione, diagnosi, ruolo, revoca) |
| **Accessi** | *Utenti* (inviti con link a scadenza, permessi per account) e *Registro attività* (chi ha fatto cosa) |
| **Impostazioni** | *Account* (email, password, sessioni, tema chiaro o scuro), *Pannello* (frequenza di refresh, fuso, indirizzo pubblico, intervallo del controllo periodico, colore d'accento, canali di notifica, pagina di stato pubblica, server di posta, registry privati), *GitHub* (token, repository, branch) |

</details>

<details>
<summary><b>Dettagli che tornano utili</b></summary>
<br>

- **Terminale**: una shell vera sulla cartella del progetto o dentro il suo container, con le sessioni inattive raccolte automaticamente.
- **File**: un browser confinato alla cartella del progetto, che risolve i symlink prima di aprire qualsiasi cosa.
- **Log**: in diretta via SSE mentre il deploy gira, e su file dopo.
- **Sessioni**: una per dispositivo, revocabili singolarmente dall'account.
- **Preferenze**: frequenza di refresh (2, 5, 10 secondi), fuso orario, cinque colori d'accento (blu predefinito), scelti dal proprietario per tutto il pannello.
- **Tema**: chiaro, scuro o quello del sistema, scelto per browser.
- **Palette comandi** e navigazione da tastiera; su mobile una barra in basso e il menu che entra da destra.

</details>

## ⚡ Avvio rapido

| Requisito | |
|---|---|
| **Node.js** | 20 o superiore |
| **Docker** | per i runtime a container, i database creati dal pannello e i loro backup |
| **PM2** | per i progetti con runtime nativo (`node`, `static`, `custom`): `npm i -g pm2` |
| **Client OpenSSH**, **rclone** | facoltativi, per le destinazioni dei backup SFTP e per Google Drive, OneDrive, Dropbox (rclone 1.60 o successivo) |

```bash
git clone https://github.com/AlessTRV/RunPanel.git
cd RunPanel
npm install
npm run build
npm start
```

Apri `http://localhost:3000`. Alla prima visita crei l'account **proprietario** con email e password, oppure [colleghi questa installazione a un RunPanel che hai già](docs/it/multi-server.md). In entrambi i casi serve il **token di setup** che il pannello scrive nel proprio log all'avvio:

```
[RunPanel] Not set up yet. Enter this token on the setup screen:

    3f9c1a...
```

> [!IMPORTANT]
> Finché non esiste una password quell'endpoint deve restare aperto: il token impedisce a chi trova la porta per primo di prendersi il pannello, e qui un amministratore ha una shell sull'host. A ogni riavvio ne viene emesso uno nuovo, a meno che non lo fissi con `RUNPANEL_SETUP_TOKEN`.

PM2 **non** è incluso: senza, resti sui runtime Docker, e la pagina Diagnostica ti dice cosa manca. Il pannello gira su Linux, macOS e Windows.

## ⚙️ Configurazione

Tutto sta in `.env` (vedi `.env.example` per la versione commentata) ed è controllato all'avvio. Senza, il pannello usa SQLite in `./data` sulla porta 3000 e genera la chiave di cifratura in `data/.secret`: salva quel file insieme ai backup, perché ogni segreto salvato dipende da lui. Variabili, SQLite o Postgres, registry privati e reverse proxy stanno in [Configurazione](docs/it/configuration.md).

## 📚 Documentazione

> Usi già RunPanel? **[Cosa è cambiato](docs/it/novita.md)**: dove sono finite le cose e cosa c'è di nuovo.

<table>
<tr>
<td width="33%" valign="top">

**[⚙️ Configurazione](docs/it/configuration.md)**<br>
<sub>Variabili d'ambiente, store SQLite o Postgres, registri privati, metterlo su internet</sub>

</td>
<td width="33%" valign="top">

**[🚀 Distribuire un progetto](docs/it/deploy.md)**<br>
<sub>Sorgenti, runtime e preset, il contratto di deploy e `runpanel.json`, variabili, com'è fatto un deploy</sub>

</td>
<td width="33%" valign="top">

**[🔄 Automazione dei deploy](docs/it/automation.md)**<br>
<sub>Webhook, controllo periodico quando il pannello non è raggiungibile, ritorno a un commit, comandi una tantum</sub>

</td>
</tr>
<tr>
<td valign="top">

**[🗄️ Database e servizi](docs/it/databases.md)**<br>
<sub>Motori gestiti, console, cartelle condivise con l'host, collegamento a un progetto</sub>

</td>
<td valign="top">

**[🛡️ Accesso di rete](docs/it/network.md)**<br>
<sub>Limitare una porta agli indirizzi che indichi</sub>

</td>
<td valign="top">

**[💾 Backup e ripristino](docs/it/backups.md)**<br>
<sub>Cosa si salva, come viene preso, dove finisce, come si rimette a posto</sub>

</td>
</tr>
<tr>
<td valign="top">

**[👥 Utenti e permessi](docs/it/users.md)**<br>
<sub>Account, inviti, livelli su progetti e servizi, permessi del pannello, registro attività</sub>

</td>
<td valign="top">

**[🔧 Operatività](docs/it/operations.md)**<br>
<sub>Avvio automatico, riavvii programmati, liberare spazio, aggiornamento del pannello, installarlo come app, notifiche</sub>

</td>
<td valign="top">

**[🧭 Architettura e sviluppo](docs/it/architecture.md)**<br>
<sub>Mappa del codice, suite di test, come lavorarci</sub>

</td>
</tr>
<tr>
<td valign="top">

**[🌐 Più server](docs/it/multi-server.md)**<br>
<sub>Collegare i server, ruoli, selettore, account condivisi, diagnostica, revoca</sub>

</td>
<td valign="top">

**[🔐 Domini](docs/it/domains.md)**<br>
<sub>Un sottodominio per progetto sul tuo nginx, certificati HTTPS, la preparazione iniziale</sub>

</td>
</tr>
<tr>
<td valign="top">

**[🤖 AI e MCP](docs/it/mcp.md)**<br>
<sub>Far gestire il pannello a Claude: token API, sola lettura o controllo completo, l'endpoint MCP</sub>

</td>
<td valign="top"></td>
</tr>
</table>

## 🔒 Sicurezza

<details open>
<summary><b>Come è protetto il pannello</b></summary>
<br>

- Password con hash bcrypt; le sessioni sono per dispositivo e memorizzate come SHA-256 del cookie, così una copia del database non può essere riusata
- Il setup iniziale richiede il token stampato all'avvio, così un pannello non ancora reclamato non può esserlo da chi arriva per primo
- Il limite sui tentativi di accesso sopravvive a un riavvio, conta in modo atomico, ed è legato a un indirizzo solo dove un proxy configurato lo garantisce
- Più account con permessi per progetto, servizio, cartella e risorsa, controllati dal server su ogni route e su ogni stream; un test fallisce se una route nuova non dichiara cosa protegge ([Utenti e permessi](docs/it/users.md))
- `proxy.ts` rifiuta le richieste `/api` senza sessione prima che arrivino a un handler, in aggiunta al controllo di ciascun handler; le eccezioni sono elencate in [Architettura](docs/it/architecture.md)
- Le chiamate tra server collegati portano un HMAC-SHA256 su metodo, percorso, corpo, utente e orario, con un segreto di cluster cifrato a riposo; ogni firma vale una volta sola, entro cinque minuti ([Più server](docs/it/multi-server.md))
- Variabili dei progetti, credenziali dei servizi, dei registry e dei backup (sessioni Telegram comprese, che non arrivano mai al browser), token degli account GitHub, segreti dei canali di notifica e password SMTP cifrati a riposo (AES-256-GCM)
- Gli archivi di backup si possono cifrare per intero con una password dei backup (scrypt e AES-256-GCM a blocchi, che si accorge di un file troncato, riordinato o modificato), così una copia in un bucket o su un disco perso non espone niente; uno script senza dipendenze li decifra anche senza il pannello ([Backup](docs/it/backups.md#cifratura-con-una-password))
- Nessuna variabile `RUNPANEL_*` raggiunge i progetti distribuiti: chiave di cifratura, credenziali dello store e token di setup restano del pannello
- Firme dei webhook verificate con HMAC-SHA256 e confronto a tempo costante
- Le operazioni sui file risolvono i symlink e restano confinate al progetto; gli upload ZIP sono spacchettati in-process, rifiutando voci con traversal e link, con un limite sia sull'archivio sia sul decompresso
- Gli URL dei repository devono essere `https://` pubblici, e un token GitHub è allegato soltanto alle richieste verso GitHub
- I comandi esterni passano sempre da un array di argomenti, mai da una stringa di shell
- Qualunque porta pubblicata può essere limitata a reti indicate, davanti a un ascoltatore spostato su loopback perché non ci sia modo di aggirarla
- Sottodomini: i blocchi nginx nascono da nomi validati due volte, dalla route e dal renderer; certbot gira con l'utente del pannello; a root si arriva solo per `nginx -t` e `nginx -s reload`, tramite path unit systemd che non leggono mai ciò che scrive il pannello; un token Cloudflare è cifrato a riposo e arriva all'hook di certbot solo nell'ambiente di ogni esecuzione ([Domini](docs/it/domains.md))

Per il TLS e i reverse proxy davanti al pannello, vedi [Metterlo su internet](docs/it/configuration.md#metterlo-su-internet).

</details>

## ⚠️ Limiti noti

<details>
<summary><b>Cosa sapere prima di affidargli la produzione</b></summary>
<br>

- I comandi una tantum girano **almeno una volta**, non esattamente una volta: un riavvio del pannello a metà esecuzione rimette il comando in coda.
- Un health check fallito **torna da solo alla versione precedente per i progetti Docker** (acceso di serie): viene rimessa online l'immagine di prima. **I progetti nativi collegati a GitHub, su Linux, possono accendere** le cartelle per versione (spente di serie, segnate come novità nelle impostazioni), e allora torna online la cartella della versione di prima, dal secondo deploy dopo averle accese. I progetti Compose, quelli nativi che non le hanno accese, e quelli nativi su Windows o caricati da ZIP compilano nella stessa cartella e restano in errore fino al deploy successivo. Con le cartelle per versione, i file di build fuori dalle cartelle note che un deploy sul posto ha lasciato nella cartella del progetto restano in comune tra le versioni, quindi il ritorno indietro non li rimette com'erano. Vedi [Tornare alla versione precedente](docs/it/deploy.md#tornare-alla-versione-precedente).
- Le restrizioni sulle porte le applica il processo del pannello: a pannello fermo la porta semplicemente si chiude. Una regola che deve valere anche a pannello spento richiede in più un firewall sull'host.
- Il **ripristino** non confronta le versioni dei motori, e rifiuta lo store Postgres di RunPanel (il comando `pg_restore` è nel manifest dell'archivio). Vedi [Backup](docs/it/backups.md#ripristino).
- L'installazione automatica all'avvio è **solo per Linux**; altrove il pannello mostra cosa fare a mano.
- I **canali di notifica** inviano soltanto: il bot Telegram non accetta comandi, e ogni server di un cluster ha i suoi canali.
- I **più server** hanno bisogno di una rete privata e cifrata tra loro (Tailscale, per esempio) o di HTTPS, e un server si collega solo al primo avvio. Vedi [Più server](docs/it/multi-server.md#limiti).
- L'**aggiornamento del pannello dal pannello** richiede un supervisore che lo rimetta su dopo l'uscita (systemd o lo script `@reboot`); senza, scambio e riavvio restano due comandi da dare a mano. Non è disponibile in un container né su Windows.

</details>

<br>

<div align="center">

## Licenza

MIT

<sub>[⬆ Torna su](#runpanel)</sub>

</div>
