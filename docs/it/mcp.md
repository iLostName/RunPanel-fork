[← RunPanel](../../README.it.md) · **Italiano** · [English](../en/mcp.md)

---

# AI e MCP

RunPanel espone un server [MCP](https://modelcontextprotocol.io) su `/api/mcp`: Claude (o un altro client MCP) può leggere lo stato del pannello, fare deploy, riavviare, cambiare variabili e in generale usare ogni endpoint dell'API, con i permessi di chi ha creato il token. Gli stessi token valgono anche per l'API REST da uno script e per la [riga di comando](#riga-di-comando), `runpanel`.

## Attivarlo

1. **Impostazioni › AI e API**: il proprietario accende **Permetti l'accesso via token**. Spento (il predefinito), nessun token funziona, né via MCP né via API.
2. Nella stessa pagina crea un token: un nome, i **permessi** e la **scadenza** (30 giorni, 90 giorni, 1 anno o mai).
3. Il token si vede **una volta sola**, insieme al comando pronto per Claude Code:

```bash
claude mcp add --transport http runpanel https://pannello.esempio.it/api/mcp \
  --header "Authorization: Bearer rpk_…"
```

Per altri client c'è anche la configurazione `.mcp.json` (`type: "http"`, `url`, `headers`).

## Permessi

- **Controllo completo**: tutto ciò che il tuo account può fare dal browser, niente di più. Un utente con accesso a due progetti dà a Claude quei due progetti.
- **Sola lettura**: stato, log, impostazioni. Ogni scrittura è rifiutata dal proxy prima di arrivare alla route, e via MCP gli strumenti di scrittura non compaiono nemmeno.

Ogni utente gestisce i propri token. Un token non può elencare, creare o revocare token: si fa solo dal pannello con una sessione, così un token rubato non può crearsi un successore. L'unica eccezione è revocare se stesso (`runpanel logout`), che toglie accesso e basta. Creazione, revoca e interruttore finiscono nel registro attività, e così i valori delle variabili letti in chiaro con un token: **Valori delle variabili letti con un token**, con il nome del token.

Un token smette di funzionare subito se viene revocato, se scade, se l'account viene disattivato o se il proprietario spegne l'interruttore.

## Gli strumenti

| Strumento | Cosa fa |
|---|---|
| `list_servers` | I server del cluster, con stato e avvisi |
| `list_projects`, `get_project` | Progetti e dettaglio |
| `get_project_logs`, `get_deployment` | Output dell'app, storico e log di build |
| `get_project_env` | Variabili d'ambiente (mascherate se non puoi vederle) |
| `list_services`, `get_service` | Database e cache |
| `deploy_project` | Deploy o rebuild, anche di un commit preciso, o quando la CI è verde (`waitForCi`) |
| `control_project`, `control_service` | Avvio, stop, riavvio |
| `set_project_env` | Aggiunge, cambia o toglie singole variabili, tenendo le altre; la modifica resta nella [cronologia](deploy.md#cronologia-delle-variabili) con il nome del token |
| `list_notes`, `update_note`, `add_note` | Gli [appunti](#appunti) dei progetti: leggerli, dire a che punto sono, aggiungerne |
| `list_errors`, `get_error` | Gli [errori delle app](operations.md#errori-delle-app), già ripuliti: l'elenco per progetto, nome o repository, e un errore con stack e breadcrumb. Lo stato si cambia con `api_request` |
| `list_endpoints` | Il catalogo di tutta l'API: metodo, path, query e body |
| `api_get`, `api_request` | Qualsiasi endpoint, in lettura o in scrittura |

Con `list_endpoints` + `api_get` / `api_request` Claude raggiunge tutto il pannello: backup, domini, utenti, aggiornamenti, Docker, notifiche. Ogni strumento accetta `server` per agire su un altro server del [cluster](multi-server.md).

## Appunti

Ogni progetto ha una scheda **Appunti**: cose da sistemare (**Da sistemare**), da aggiungere (**Da aggiungere**) o da tenere a mente (**Nota**), scritte come le diresti a chi deve farle — anche dal telefono, mentre provi il sito. La prima riga è il titolo; **Urgente** le mette in cima. Le scrive chi gestisce il progetto; chi lo vede soltanto le legge. Staging e anteprime mostrano quelle della produzione.

Un assistente collegato via MCP le legge e le fa nel codice. In Claude Code, aperto nella cartella del progetto:

```text
/mcp__runpanel__appunti
```

(`runpanel` è il nome dato al server con `claude mcp add`: se ne hai scelto un altro, il comando cambia di conseguenza.) È il prompt `appunti` del server MCP: dice all'assistente di trovare il progetto dall'indirizzo del repository (`git remote get-url origin`), di prendere gli appunti in ordine (prima quelli lasciati a metà, poi quelli da fare, gli urgenti per primi) e, per ciascuno, di metterlo **In corso**, farlo e chiuderlo come **Fatto** con una risposta su cosa ha cambiato. Se un appunto non si può fare così com'è scritto, lo mette in **Serve una risposta** con la domanda: rispondi modificando il testo e l'appunto torna da fare. L'assistente non fa commit, push o deploy se non glielo chiedi. Si può passare il nome del progetto (`/mcp__runpanel__appunti Negozio`), oppure chiedere a parole: «leggi gli appunti di Negozio su RunPanel e falli».

La scheda si aggiorna da sola mentre l'assistente lavora, e la risposta porta il nome del token che l'ha scritta (per esempio *Claude Code (anna@esempio.it)*). Con un token in sola lettura l'assistente può leggere gli appunti ma non aggiornarli: riporta in chat cosa ha fatto. Gli appunti sono istruzioni per chi lavora sul codice: chi li scrive deve poter gestire il progetto, e l'assistente chiede conferma prima di qualcosa di distruttivo o che esce dal progetto. Finiscono nei backup del progetto.

Via API: `GET /api/projects/{id}/notes`, `GET /api/notes?repo=owner/nome` (tutti i progetti, o quello di un repository), `POST`, `PATCH` e `DELETE` sul singolo appunto.

### Quando un deploy fallisce

Un deploy fallito apre un appunto **Da sistemare**, firmato **RunPanel**, con quello che serve per sistemarlo: il titolo con la causa ("Il deploy non riesce: Installazione delle dipendenze non riuscita"), ambiente e branch, commit e messaggio, la fase, l'errore, le ultime 30 righe del log, il suggerimento del pannello, il link ai deploy e il conto ("3 tentativi falliti dal 2 dic alle 10:12"). È **Urgente** se la produzione era già stata online e dopo il fallimento l'app è ferma: il primo deploy di un progetto che non riesce non lo è, perché non è andato giù niente che funzionava.

- Finché è aperto, ogni nuovo fallimento aggiorna lo stesso appunto; uno in **Serve una risposta** torna da fare. Produzione e staging hanno ciascuno il suo.
- Il primo deploy del branch che riesce lo chiude come **Fatto**, con la risposta "Risolto: il deploy di def5678 è riuscito il 2 dic alle 11:03." Un re-build, o un progetto fermo su un commit, non lo chiude.
- Le cause che si sistemano nel pannello e non nel codice — una variabile non risolta o mancante, il repository irraggiungibile, il branch inesistente, il comando di avvio, la memoria, il codice o la cartella dell'app che mancano — aprono una **Nota** con "Da sistemare nel pannello, non nel codice": l'assistente non tocca il codice per queste.
- Niente appunti per un deploy annullato, per le anteprime e per i push che non diventano deploy (CI rossa, nessuna cartella osservata toccata).
- Prima di copiare nell'appunto l'errore, il commit e il log, il pannello toglie ogni valore delle variabili del progetto lungo almeno 8 caratteri, le password dei database collegati e le chiavi private. Il log completo resta nel deploy: l'assistente lo legge con `get_deployment` e il `deploymentId` dell'appunto.

La scelta è nella scheda Appunti, **Apri un appunto quando un deploy fallisce**: **Automatico** (di serie: acceso se il progetto ha almeno un appunto scritto da una persona), **Sempre** o **Mai**. Al massimo 500 appunti per progetto: oltre, il pannello non ne apre altri. Gli appunti di RunPanel non finiscono nel registro attività, come tutto quello che il pannello fa da solo; in modalità esperto mostrano l'id del deploy. Via API: `deployNotes: "auto" | "on" | "off"` in `PATCH /api/projects/{id}`, e ogni appunto porta `origin: "deploy"` e `deploymentId`.

## Riga di comando

`runpanel` porta il pannello nel terminale e nella CI: deploy seguiti dal vivo, log, variabili. È un file solo, senza dipendenze, servito dal pannello stesso, per Node 18 o più recente e per Bun, su Windows, macOS e Linux.

### Installarla

In **Impostazioni › AI e API**, il riquadro **Riga di comando** dà il comando per il tuo sistema, già con l'indirizzo del pannello:

```bash
# macOS e Linux
curl -fsSL https://pannello.esempio.it/cli/runpanel.mjs -o runpanel.mjs && node runpanel.mjs install
```

```powershell
# Windows (PowerShell)
curl.exe -fsSL https://pannello.esempio.it/cli/runpanel.mjs -o runpanel.mjs; node runpanel.mjs install
```

Con Bun, `bun` al posto di `node`. `install` copia il file in `~/.local/share/runpanel/` e mette il comando in `~/.local/bin/runpanel`; su Windows in `%LOCALAPPDATA%\RunPanel\`, con `bin\runpanel.cmd`, e chiede prima di aggiungere `bin` al PATH del tuo utente. Il comando usa lo stesso runtime che l'ha installato. Poi:

```bash
runpanel login https://pannello.esempio.it
```

chiede il token senza mostrarlo, lo prova e lo salva: «Token salvato per https://pannello.esempio.it (mario@esempio.it, controllo completo).» Il token si crea nella stessa pagina; meglio uno per computer, così se ne perdi uno revochi solo quello. Senza un terminale: `echo "$TOKEN" | runpanel login https://… --token-stdin`.

### I comandi

| Comando | Cosa fa |
|---|---|
| `runpanel projects` | I progetti di tutti i server, con server, stato, indirizzo e ultimo deploy |
| `runpanel status [progetto]` | Senza progetto i server; con il progetto stato, processo, ultimo deploy e, se è fallito, la causa |
| `runpanel deploy <progetto>` | Avvia un deploy. `--wait` stampa il log dal vivo ed esce con 0 se riesce, con 1 se fallisce («✗ Deploy fallito: causa — consiglio»); Ctrl+C smette di guardare, il deploy continua. `--wait-ci` aspetta che la CI del commit sia verde («In attesa della CI…»: una CI rossa esce con 1 e il motivo), `--commit <sha>` distribuisce quel commit, `--rebuild` ricostruisce da zero |
| `runpanel logs <progetto>` | Le ultime righe dell'app (`-n 200`); `-f` segue quelle nuove senza doppioni, `--stderr` solo gli errori, `--grep testo` filtra, `--deploy` mostra il log dell'ultimo deploy (con `-f` lo segue finché finisce) |
| `runpanel env pull <progetto> [file]` | Scrive `.env` (o `file`) con i valori come sono salvati, riferimenti `${{ … }}` compresi; `--resolved` scrive quelli che riceve l'app. Il file è leggibile solo da te, e il comando avvisa se git non lo ignora |
| `runpanel env push <progetto> [file]` | Mostra le variabili aggiunte, cambiate e tolte, mai i valori, e chiede conferma (`--yes` senza chiedere, `--dry-run` solo per vedere). Senza `--prune` restano quelle che il file non ha |
| `runpanel open <progetto>` | Apre il progetto nel pannello, o con `--app` il sito dell'app |
| `runpanel logout` | Revoca il token sul pannello e lo toglie dal computer; `--keep-token` lo toglie solo dal computer |
| `runpanel upgrade` | Prende dal pannello la versione nuova, la prova e la sostituisce |

Un progetto si nomina con il nome, lo slug o l'id, e si cerca su tutti i server: `--server <nome|id>` serve solo quando lo stesso nome è di più progetti («Più progetti si chiamano così: aggiungi --server»). Per tutti i comandi: `--panel <nome>` sceglie tra più pannelli salvati (`login --name casa`), `--json` stampa la risposta dell'API così com'è, per gli script, `--verbose` mostra le richieste fatte, con il token solo come `rpk_…abcd`. Messaggi in italiano, come il pannello; gli errori dell'API arrivano come sono. Colori solo in un terminale e senza `NO_COLOR`.

### env pull ed env push

`env pull` seguito da `env push` lascia le variabili identiche. Il file ricorda la versione delle variabili che ha letto: se nel frattempo qualcuno le cambia dal pannello, `env push` si ferma senza scrivere niente — «Le variabili sono cambiate sul pannello dopo il pull: rifai runpanel env pull». Dopo un push riuscito il file prende la versione nuova. Un file scaricato con `--resolved` non si carica: metterebbe valori fissi al posto dei riferimenti. Chi vede il progetto ma non i valori delle sue variabili non riceve nessun file.

### In CI

Niente login: `RUNPANEL_URL` e `RUNPANEL_TOKEN` prendono il posto della configurazione, e non viene scritto niente. Un passo di GitHub Actions, con il token nei segreti del repository:

```yaml
- name: Deploy su RunPanel
  env:
    RUNPANEL_URL: https://pannello.esempio.it
    RUNPANEL_TOKEN: ${{ secrets.RUNPANEL_TOKEN }}
  run: |
    curl -fsSL "$RUNPANEL_URL/cli/runpanel.mjs" -o runpanel.mjs
    node runpanel.mjs deploy negozio --wait
```

### Sicurezza e versioni

- Il token sta in `~/.config/runpanel/config.json` (o sotto `$XDG_CONFIG_HOME`; su Windows `%APPDATA%\RunPanel\config.json`), in un file leggibile solo da te: se lo trova leggibile da altri lo rimette a posto e lo dice. `RUNPANEL_CONFIG` lo sposta. Non viene mai stampato e non finisce negli argomenti di altri programmi.
- Leggere i valori in chiaro con un token — `env pull`, `get_project_env` con `reveal` via MCP, uno script — finisce nel registro attività come **Valori delle variabili letti con un token**, anche quando passa da un altro server del cluster. Dal browser no, come prima; e nemmeno `set_project_env`, che legge i valori solo per unirci la modifica e li riscrive senza che escano dal pannello.
- Il file è pubblico, come le icone del pannello: non contiene segreti e dice solo l'identificativo della build, mai la versione. In modalità esperto il riquadro mostra la sua impronta SHA-256, da confrontare con `sha256sum runpanel.mjs`. Su un pannello in HTTP raggiungibile da Internet il riquadro avvisa che file e token viaggerebbero in chiaro.
- Una volta al giorno `runpanel` chiede al pannello la sua build: dopo un aggiornamento del pannello avvisa una volta, «Il pannello è stato aggiornato: runpanel upgrade». Se il pannello non parla più la sua versione, si ferma con lo stesso consiglio.

### Con più server

I token valgono sul pannello dove sono nati, non sui nodi: `runpanel login` su un nodo dice di usare il pannello che lo gestisce, e per un altro pannello del cluster serve un altro login. Con `--server` la richiesta passa da `/api/cluster/forward/<server>/…` del pannello, che controlla il token, rifiuta ogni scrittura a un token in sola lettura e raggiunge solo quello che raggiunge già un assistente via MCP con `server`, con corpi fino a 10 MB; il server di arrivo applica i permessi dell'utente, come per il browser. Quello che si fa solo dal browser — eliminare per sempre, azzerare la verifica in due passaggi di un altro utente, collegare il bot Telegram, gestire i token — resta solo dal browser anche su un altro server: con un token, dall'inoltro o con `server` via MCP, risponde 403 `browser_only`.

API: `GET /cli/runpanel.mjs` (il file, pubblico), `GET /api/cli` (build, protocollo, utente e token), `DELETE /api/api-tokens?self=1` (un token revoca se stesso). `GET /api/projects/{id}/env` restituisce l'`ETag` della lista e `X-RunPanel-Revealed: 1|0`; `PUT` accetta `If-Match` e risponde 412, senza scrivere, se la lista è cambiata; senza `If-Match` si comporta come prima.

## Riferimento API

**Impostazioni › AI e API › Riferimento API** elenca ogni endpoint che un token può chiamare, diviso per area: metodo, percorso, parametri, corpo e tipo di risposta. Viene dallo stesso catalogo che restituisce `list_endpoints` (`services/mcp/catalog.ts`), quindi non può restare indietro rispetto alle rotte: un test fallisce quando i due non coincidono. Le descrizioni sono in inglese, lo stesso testo che legge l'assistente.

Si cerca per qualunque parola di percorso, descrizione o parametri e si filtra per metodo. Ogni endpoint ha una riga curl da copiare, con il token in una variabile:

```bash
export RUNPANEL_TOKEN="rpk_…"
curl "https://pannello.example.com/api/projects" -H "Authorization: Bearer $RUNPANEL_TOKEN"
```

Accesso, verifica in due passaggi e gestione dei token non ci sono: funzionano solo dal browser.

## Limiti

- Gli stream in tempo reale (SSE) e i download binari non si leggono via MCP: per seguire un deploy si interroga `get_deployment`.
- L'upload di ZIP e l'inoltro `/api/nodes/…` del browser non accettano token. Un token raggiunge un altro server da `/api/cluster/forward/…` (la riga di comando) o con `server` (MCP).
- **Eliminare mette nel cestino.** `DELETE /api/projects/{id}` e `DELETE /api/services/{id}` non eliminano più subito: mettono nel [cestino](operations.md#il-cestino) per 7 giorni e rispondono `{ success, trashed: true, trashId, purgeAfter, … }`. `POST /api/trash/{trashId}/restore` rimette tutto com'era (202, poi si interroga `GET /api/trash/{trashId}`). Uno script che deve liberare spazio subito usa `?permanent=1&confirm=<nome>`, che fa l'eliminazione di prima — ma solo da una sessione del browser: con un token, e quindi via MCP, l'eliminazione per sempre e **Svuota il cestino** rispondono 403 `browser_only`. Un assistente mette nel cestino e ripristina, non distrugge.
- Su un server con ruolo **nodo** non si creano token: si usano quelli del pannello che lo gestisce.
