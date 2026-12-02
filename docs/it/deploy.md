[← RunPanel](../../README.it.md) · **Italiano** · [English](../en/deploy.md)

---

# Distribuire un progetto

Un progetto vive sul server su cui è stato creato: con [più server](multi-server.md), crealo con quel server selezionato. Cambiare sorgente, branch, repository o caricare file richiede il permesso **Accesso all'host** (vedi [Utenti e permessi](users.md)).

## Creare un progetto

**Nuovo progetto** fa tre passi, e crea il progetto solo all'ultimo: un wizard abbandonato non lascia niente.

1. **Sorgente**: un repository GitHub (dall'elenco, se GitHub è collegato, o incollando l'indirizzo di uno pubblico) oppure un archivio ZIP trascinato nella pagina. GitHub si collega da un dialog, senza uscire dal wizard.
2. **Rivedi**: il pannello legge il codice senza clonarlo (l'API di GitHub, o l'indice dello ZIP nel browser) e dice cosa ha trovato, per esempio *Next.js · porta 3000 · npm*. Il nome arriva dal repository. Le domande rimaste hanno già una risposta: che cosa fa l'app (sito o servizio in background, che spegne il controllo di salute), se serve un database (proposto quando il codice ne usa uno: viene creato e collegato), le variabili (incollando un `.env`), un indirizzo su un dominio già configurato, e gli aggiornamenti a ogni push. Runtime, porta e comandi stanno in **Personalizza**. La porta proposta è già libera: per le app native, se quella rilevata è occupata, l'app riceve la successiva nella variabile `PORT`.
3. **Online**: crea progetto, database, variabili e indirizzo, poi avvia il primo deploy e ne mostra le fasi e il log. Se un passo prima del deploy non riesce, quello che era già stato creato viene tolto. Gli aggiornamenti automatici usano il webhook quando GitHub può raggiungere il pannello, altrimenti il controllo periodico.

Un progetto vuoto, da configurare a mano, si crea dallo stesso wizard in modalità esperto.

Un link **«Deploy su RunPanel»** in un README (`<pannello>/deploy?repo=owner/nome&branch=main&runtime=node`) apre il wizard con repository e branch già scritti, passando prima dall'accesso se serve. Non crea niente: il wizard dice da quale repository viene il link e aspetta che tu prema Continua. Il runtime del link vale solo se il pannello non riconosce l'app da solo. Il link si prepara in **Impostazioni › Badge e link**: vedi [Badge e link](operations.md#badge-e-link-deploy-su-runpanel).

## Catalogo di app

**Nuovo progetto › Da un modello**, oppure **Installa un'app pronta** dalla ricerca (Ctrl K), apre un catalogo di app pronte: n8n, WordPress (con MariaDB), Uptime Kuma, Umami (con PostgreSQL), Ghost (con MySQL), Vaultwarden, Gitea e MinIO, con la ricerca e le categorie. Per installarne una servono **Creare progetti** e **Accesso all'host**, come per qualsiasi sorgente.

La pagina di installazione fa solo le domande dell'app, già compilate: il nome, una porta libera, il fuso orario, un indirizzo facoltativo su un dominio configurato (obbligatorio per Vaultwarden, la cui cassaforte si apre solo in HTTPS). Password e chiavi le genera il server e le mostra una volta sola, alla fine, con il pulsante per copiarle; dopo stanno solo nelle variabili del progetto. In **Avanzate** ci sono la porta, il nome del server che l'app scrive nei propri link finché non ha un indirizzo, il file compose esattamente come verrà scritto, le variabili e i volumi.

Il resto lo fa una sola richiesta, tutto o niente. Controlla Docker e Compose; rifiuta un nome di cui restano i dati di un'installazione precedente (eliminare un progetto Compose ne conserva i volumi con nome, e un nuovo stack li riuserebbe senza dire niente); sceglie o verifica le porte confrontandole con quelle del pannello e con quello che è in ascolto sulla macchina; poi scrive `compose.yaml` nella cartella del progetto e salva insieme progetto, variabili (cifrate) e indirizzo. Se qualcosa non riesce, quello che era stato creato viene tolto. Poi parte il primo deploy, seguito dal vivo, e la pagina elenca cosa fare quando l'app è online: di solito aprirla e creare l'account amministratore prima che possa farlo qualcun altro.

Quello che viene installato è un normale progetto Compose. Ogni valore che il file sostituisce è una variabile del progetto (`${NOME:-…}`), passata a Compose a ogni deploy e mai scritta nei file del progetto; `PORT` è la porta del progetto. I dati stanno in volumi con nome, che un nuovo deploy ritrova come li aveva lasciati e che i backup del progetto includono quando scegli anche i volumi. Il file si cambia da **File**, i valori da **Variabili**, poi si rifà il deploy; se più avanti l'app riceve un indirizzo, aggiorna anche `APP_URL` (e `APP_HOST`, dove c'è). MinIO usa `pgsty/minio`, la continuazione di MinIO portata avanti dalla comunità: l'immagine ufficiale non viene più pubblicata.

## La pagina del progetto

- **Panoramica** (si apre qui): lo stato in una frase con la prossima cosa da fare (scegliere la sorgente, fare il primo deploy, correggere un deploy fallito, riavviare), l'ultimo deploy, le risorse, gli indirizzi, i database collegati e cosa manca per un progetto affidabile.
- **Deploy**: la cronologia, il deploy in corso seguito dal vivo (con **Annulla**), e **Ripristina** sulle versioni precedenti riuscite di un repository GitHub. Un deploy fallito dice la causa in parole (porta sbagliata, memoria finita durante la build, dipendenze non installate, repository non leggibile…) con il messaggio originale in **Dettagli**.
- **I deploy sui grafici**: i grafici del consumo di risorse, del tempo di risposta e del traffico hanno una linea per ogni deploy del periodo, nel colore del suo esito (verde riuscito, rosso fallito, ambra fallito ma con la versione precedente rimasta online, grigio tratteggiato in corso), con una fascia chiara sulla build; un punto in alto segna un crash (rosso) o un riavvio programmato (grigio). Un picco di CPU o di memoria si legge accanto alla versione che l'ha portato. Il punto del grafico vicino a un deploy lo nomina; un tocco sulla linea, o Invio sul punto, apre **Apri il deploy**, che mostra quella riga nella scheda Deploy. Lo stesso sul Monitor, per tutti i progetti che puoi vedere, con l'interruttore **Deploy sui grafici** per toglierli.
- **Log**, **Errori** (gli errori che l'app manda con l'SDK di Sentry: vedi [Errori delle app](operations.md#errori-delle-app)), **Variabili**, **Appunti** (cose da sistemare e da aggiungere, anche per un assistente AI: vedi [Appunti](mcp.md#appunti)), **File** (con l'avviso che il deploy successivo rimette i file come nella sorgente), **Terminale** (solo Docker).
- **Impostazioni**, con un menu laterale: Generale, Sorgente, Build e avvio, Indirizzi, Manutenzione, Rete, Risorse, Automazioni, Backup, Avanzate, Permessi, Zona pericolosa. Una sola barra salva tutte le sezioni modificate, e il menu segna quelle con modifiche non salvate. Viene inviato solo quello che è cambiato.

## Sorgenti

- **GitHub**: collega uno o più account nella pagina **GitHub** e scegli il repository da un elenco, con i branch letti dall'API. In alternativa incolla un URL `https://`: se è privato, il pannello trova da solo l'account che lo vede. In un cluster gli account sono condivisi da tutti i server. Vedi [Più account GitHub](#più-account-github).
- **Upload ZIP**: per il codice che non sta su GitHub. Limiti: 100 MB di archivio, 1 GB decompresso, 50.000 voci. Le voci con traversal e i link vengono rifiutati, una singola cartella principale viene tolta, e i file nuovi sostituiscono i vecchi solo a estrazione riuscita. Durante un deploy l'upload è rifiutato. Caricare non avvia un deploy.

### Più account GitHub

La pagina **GitHub** tiene tutti gli account che servono: il tuo, quello di lavoro, quello di un'organizzazione. Ognuno si collega con un suo token (**Aggiungi account**): GitHub crea il token per chi è collegato su github.com in quel momento, quindi per il secondo account entra prima con quello. Il pannello chiede a GitHub di chi è il token prima di salvarlo, e mostra per ognuno nome, avatar, scope e quanti progetti lo usano. Un token nuovo per un account già collegato prende il posto del vecchio (**Aggiorna il token**): è così che si rinnova uno in scadenza.

Ogni progetto passa da **un** account per clone, branch, commit, webhook, controllo periodico e anteprime:

1. quello scelto in **Impostazioni › Sorgente › Account GitHub**;
2. altrimenti (**Automatico**) quello il cui nome è il proprietario del repository: `acme/shop` passa dall'account `acme`;
3. altrimenti l'account **predefinito** (il primo collegato, o quello scelto con **Rendi predefinito**).

Un progetto creato dall'elenco del wizard ricorda l'account che gli ha mostrato il repository; uno con l'indirizzo incollato a mano prende l'account che riesce a leggerlo. Per un repository di un'organizzazione di cui fanno parte più account, scegli l'account a mano. Scollegare un account rimette in automatico i progetti che lo usavano. Il token salvato prima che esistessero più account diventa da solo l'account predefinito la prima volta che apri la pagina GitHub; se GitHub non lo accetta più, la pagina propone di toglierlo.

## Runtime e preset

| Runtime | Cosa fa | Chi lo esegue |
|---|---|---|
| `node` | Rileva il package manager dal lockfile e usa gli script | PM2 |
| `custom` | Solo i comandi che scrivi tu, in qualsiasi linguaggio | PM2 |
| `docker` | Costruisce il Dockerfile del repository | Docker |
| `compose` | Avvia lo stack descritto dal compose file | Docker |
| `static` | Serve una cartella di build; arriva dal preset Vite o da **Applica i comandi** | PM2 |

I **preset** sono punti di partenza per forme di repository comuni: Dockerfile, Next.js server, Vite/SPA statica, Python (uvicorn/gunicorn), Go. Ognuno porta un runtime e i comandi che gli servono.

- Alla creazione la scelta di default è **Rileva da solo**: il preset viene riconosciuto a ogni deploy, guardando i file del repository. Puoi sceglierne uno a mano quando la forma del repository non si vede da fuori.
- In **Impostazioni › Build e avvio** scegli un preset e premi **Applica i comandi**: runtime e comandi vengono compilati con i suoi. Niente viene salvato finché non salvi.

La precedenza, dal basso: il preset, poi il `runpanel.json` del repository, poi le impostazioni del pannello.

## Monorepo: la cartella dell'app

Se l'app sta in una sottocartella del repository, scrivila in **Impostazioni › Build e avvio › Cartella dell'app**, per esempio `apps/web` (nel wizard del nuovo progetto è in **Personalizza**, con **Rileva in questa cartella** per un repository GitHub). Vuota vuol dire la radice, come sempre.

- Install, build, avvio, il comando di release, i comandi una tantum e il file `.env` partono da quella cartella; il resto del repository resta sul disco per i workspace. Anche le attività pianificate dei progetti nativi partono da lì.
- Il `runpanel.json` e il preset si leggono dalla cartella dell'app.
- Il package manager si ricava dal lockfile della cartella o, se non ne ha uno, da quello della radice: quasi sempre il gestore dei workspace installa da solo dalla radice. Altrimenti usa il comando di installazione, per esempio `cd ../.. && pnpm install --frozen-lockfile`.
- **Docker**: senza altre indicazioni il contesto della build è la cartella e il Dockerfile è `<cartella>/Dockerfile`. Se `docker.context` o `docker.dockerfile` sono impostati dal pannello (API o configurazione importata) restano relativi alla radice e vincono: è il caso del monorepo che costruisce con tutto il repository come contesto.
- **Compose**: il file compose si cerca nella cartella, che diventa la cartella del progetto compose.
- Il deploy controlla che la cartella esista nel commit e stia dentro il repository (anche un collegamento che porta fuori viene rifiutato); se manca, fallisce prima di costruire e lo dice. Dopo il salvataggio, una riga sotto il campo dice se la cartella c'è nella versione online.

Per far partire il deploy automatico solo quando cambia l'app, vedi [Cartelle osservate](automation.md#cartelle-osservate).

## Dove stanno i file

Il codice di un progetto sta in `data/repos/<slug>`. Per un progetto nativo, dalle impostazioni si può spostare la cartella su un altro disco con tutto dentro, `node_modules` e build compresi, così riparte senza ricostruire. Al vecchio posto resta un collegamento, e la copia di partenza resta finché non la cancelli tu.

Un progetto nativo collegato a GitHub, su un server Linux, può girare da una cartella per versione, se lo accendi tu: `data/releases/<slug>/<id>`, con i file del commit, le sue dipendenze e la sua build. I file che l'app tiene (un database SQLite, gli upload, un `.env.local` scritto a mano) restano in `data/repos/<slug>`, e ogni versione li raggiunge con un collegamento. Vedi [Tornare alla versione precedente](#tornare-alla-versione-precedente).

## Il contratto di deploy

Quello che a RunPanel serve sapere per distribuire un progetto. I campi sono neutri rispetto al runtime e ognuno li traduce a modo suo.

| Campo | Docker | PM2 / nativo |
|---|---|---|
| `buildEnv`, `buildEnvPrefixes` | un `--build-arg` per voce | ambiente di install e build (i valori di `buildEnv` scritti nel pannello sono cifrati nello store; tornando a una versione del pannello precedente vanno riscritti) |
| `envFile` | scritto 0600 e montato in sola lettura | scritto 0600 nel repository (percorso relativo alla sua radice) |
| `commands.release` | container usa-e-getta prima dell'avvio | comando nella cartella del repository |
| `healthcheck` | sondato da RunPanel dopo l'avvio | identico |
| `rollback.enabled` / `rollback.native` | `enabled` (acceso di serie) rimette online l'immagine di prima | servono tutti e due: `native` (spento di serie, solo dal pannello) accende le cartelle per versione |
| `zeroDowntime.enabled` / `drainSec` | spento di serie, solo dal pannello: la nuova versione parte accanto alla vecchia e nginx passa a lei quando risponde; la vecchia si ferma dopo `drainSec` (15 s, al massimo 300). Vedi [Deploy senza interruzioni](#deploy-senza-interruzioni) | non applicabile |
| `runtime.restartPolicy` | `--restart` | `autorestart` di PM2 |
| `runtime.memory` / `cpus` / `shmSize` | limiti del container | `max_memory_restart` dove applicabile |
| `docker.network` / `hostname` / `capAdd` / `extraHosts` | flag di `docker run` | non applicabile |
| `build.timeoutSec` / `nodeOptions` | tempo massimo del build (default 900 s) e opzioni di Node | identico |
| `repo.root` / `repo.watch` | solo dal pannello: la [cartella dell'app](#monorepo-la-cartella-dellapp) (contesto e Dockerfile di serie) e le [cartelle osservate](automation.md#cartelle-osservate) | la cartella da cui partono install, build, avvio e release; le cartelle osservate |
| `variables.required` / `variables.optional` | solo nomi: le [variabili che il codice si aspetta](#variabili-mancanti) oltre a quelle di `.env.example` (`required`), e quelle che non fermano mai un deploy (`optional`) | identico |

Per **Compose** valgono comandi, variabili e health check; policy di riavvio, limiti, rete e `envFile` li decide il compose file. `capAdd` ed `extraHosts` non hanno un campo nell'interfaccia.

### `runpanel.json`

Un repository può dichiarare come vuole essere distribuito:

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

Dove entrambi indicano un valore vince il pannello. Un file non valido viene ignorato per intero.

Alcuni campi sono **solo del pannello** e vengono scartati se arrivano dal repository, con una riga nel log del deploy: `docker.mounts`, `docker.capAdd`, `docker.network`, `docker.extraHosts`, `docker.context`, `docker.dockerfile`, `docker.target`, `envFile.path`, `healthcheck.path`, `healthcheck.port`, `rollback.native`, `zeroDowntime`, `repo.root` e `repo.watch`. Decidono cosa il progetto raggiunge fuori dal proprio container, dove finiscono i segreti decifrati, cosa sonda il pannello, da quale cartella del server gira un'app nativa, come l'app è pubblicata sul server, cosa viene costruito e quali push fanno partire un deploy: un repository non deve poterli scegliere da sé. Per lo stesso motivo i [comandi una tantum](automation.md#comandi-una-tantum) stanno fuori dal contratto.

## Variabili d'ambiente

Si gestiscono nella scheda **Variabili** e sono cifrate a riposo. Valgono dal deploy o riavvio successivo, non al salvataggio: **Salva e ridistribuisci** salva e avvia subito un deploy. Vengono passate al processo o al container e, se `envFile` è attivo, scritte anche in un file che l'app legge da sola. Limiti: 500 variabili, 64 KB per valore, ogni nome una volta sola.

- **Tabella** e **Testo .env** modificano la stessa lista. Il testo si scrive come un normale `.env`: virgolette doppie per un valore con spazi all'inizio o alla fine, con `#` o su più righe. I commenti non vengono salvati; una riga che non si legge viene indicata con il suo numero, e il salvataggio aspetta che sia corretta.
- **Incolla .env** e **Importa file** aggiungono le variabili di un file a quelle che ci sono. Per un nome già presente con un altro valore si sceglie **Sovrascrivi** o **Salta**, e prima di applicare il pannello dice cosa farà ("2 aggiunte, 1 sostituita, 1 uguale"). Non toglie niente e non salva niente finché non premi Salva.
- I valori restano nascosti finché non li mostri, una riga alla volta. Il pannello li manda solo a chi può gestire il progetto: gli altri vedono i nomi e basta.
- Gli errori compaiono sulla riga sbagliata, sia quelli trovati prima di salvare sia quelli che il server rifiuta.

RunPanel aggiunge `NODE_ENV=production` e, per i runtime nativi, `PORT` (3000 se non indicata). Le variabili di un [servizio collegato](databases.md) prevalgono su quelle con lo stesso nome: la scheda le elenca in sola lettura sotto **Dai database collegati**, con il database da cui arrivano, e segna la tua variabile che verrebbe sostituita.

### Variabili mancanti

Se il repository ha un `.env.example` (oppure `.env.sample` o `.env.template`, cercato prima nella [cartella dell'app](#monorepo-la-cartella-dellapp) e poi nella radice), il pannello confronta i nomi che elenca con le variabili che l'app riceve davvero: le sue, i gruppi condivisi, quelle ereditate, i database collegati, `PORT` e `NODE_ENV`, gli argomenti di build e, per i runtime nativi, l'ambiente del server. Le righe commentate non contano; il commento sopra un nome diventa il suo aiuto. Il contratto può aggiungere nomi con `variables.required` e toglierne dal blocco con `variables.optional`, anche da `runpanel.json`.

- **Nel log del deploy**, dopo che il codice è sul disco, la sezione `--- Variabili attese ---`: "`.env.example`: 12 variabili, 10 presenti. Mancano STRIPE_SECRET_KEY, SMTP_URL: aggiungile nella scheda Variabili." Il deploy continua.
- **Nella scheda Variabili** il riquadro "Il codice si aspetta 2 variabili che l'app non riceve", letto dalla versione online: **Aggiungi** apre la riga nell'elenco con il nome già scritto, **Aggiungi tutte** le apre tutte, **Ignora** dice che l'app ne fa a meno. Le ignorate stanno in fondo, con **Ripristina**. Dopo il salvataggio l'avviso sparisce, senza bisogno di un deploy. Il nome della scheda porta il conto: "Variabili · 2 mancanti".
- **Blocca il deploy se mancano**, sotto il riquadro, è spento. Acceso, il deploy si ferma prima di costruire o fermare qualsiasi cosa, con l'errore "Mancano 2 variabili richieste da .env.example — STRIPE_SECRET_KEY, SMTP_URL" e un bottone verso la scheda Variabili: l'app online resta com'è.
- Una variabile con il valore vuoto è un avviso, mai un blocco. Una ereditata ma [trattenuta](environments.md) perché legge un database della produzione conta come mancante, con il suo motivo.
- Il pannello legge solo i nomi: i valori di `.env.example` non vengono mai salvati, scritti nel log o restituiti. Al massimo 64 KB e 500 nomi.
- Nel nuovo progetto, se il repository ha un `.env.example`, il passo **Variabili d'ambiente** propone quei nomi vuoti, con il commento del file, da completare.
- In modalità esperto il riquadro dice quale file ha letto, la cartella, il commit e da dove arriva ogni variabile presente (progetto, gruppo, ereditata, database, RunPanel, server, build).

Senza file d'esempio e senza `variables` nel contratto non cambia niente. Via API: `GET /api/projects/<id>/env/expected`, solo nomi; blocco e ignorate con `PATCH /api/projects/<id>` e `envCheck: { block, ignore }`.

### Cronologia delle variabili

Ogni salvataggio che cambia qualcosa lascia una versione. **Cronologia**, in alto nella scheda Variabili, dice chi ha cambiato cosa e quando: "anna@esempio.it · 3 ore fa · 2 aggiunte, 1 tolta, 3 cambiate". Una modifica arrivata con un token API porta il nome del token, per esempio "Claude Code (anna@esempio.it)". Vale per ogni modo di scrivere le variabili: la scheda, l'API e l'MCP, la copia di un progetto, la creazione dello staging, il catalogo e il ripristino da un backup. Un salvataggio che non cambia niente non crea versioni.

- Una versione aperta mostra i nomi aggiunti, tolti e cambiati, con il valore di prima e di dopo, nascosti. **Mostra i valori** c'è solo per chi può già vederli: chi gestisce il progetto.
- **Ripristina questa versione** mostra prima cosa cambia rispetto ad adesso. Le variabili tornano come dopo quella modifica, dal prossimo deploy o riavvio. Il ripristino è una versione nuova e passa dagli stessi controlli di un salvataggio: un riferimento che non potresti scrivere a mano viene rifiutato, e un progetto che gira sull'host chiede **Accesso all'host**.
- Alla prima modifica, se il progetto aveva già delle variabili, il pannello registra prima com'erano (**Stato iniziale**): si può tornare anche a prima di quella.
- Restano le ultime 50 versioni, meno se insieme superano 10 MB. Sono cifrate con una chiave del pannello che serve solo a questo.
- Un valore tolto resta nelle versioni vecchie. **Svuota la cronologia** le cancella tutte: serve quando hai tolto un segreto che non deve restare da nessuna parte. Le variabili restano come sono.
- Ripristini e svuotamenti finiscono nel registro attività, con il numero della versione e i nomi, mai i valori.
- In modalità esperto ogni versione mostra il suo numero, il motivo (modifica, ripristino, copia, catalogo, backup, stato iniziale) e, per un ripristino, la versione di partenza.

La stessa cronologia c'è per le **Variabili delle anteprime** (Impostazioni › Anteprime) e per ogni gruppo condiviso, dove leggerla, vederne i valori e ripristinare richiedono il permesso **Variabili condivise**. Collegare o scollegare un gruppo da un progetto non crea versioni: lo dice il registro attività.

Via API: `GET`/`DELETE /api/projects/<id>/env/history`, `GET /api/projects/<id>/env/history/<versione>` (con `?reveal=true` e `?against=current`) e `POST …/<versione>/restore`; le stesse sotto `/api/projects/<id>/previews/env/history` e `/api/env-groups/<id>/history`.

### Variabili condivise

Le **Variabili condivise** (nel menu, accanto a Database) sono gruppi di variabili cifrate, con un nome, che più progetti ricevono: le credenziali SMTP, una chiave di Stripe, un dominio comune. Un gruppo si cambia in un posto solo e ogni progetto che lo usa riceve la modifica al suo prossimo deploy o riavvio; dopo una modifica la pagina del gruppo offre **Ridistribuisci i progetti interessati**, che fa il deploy di quelli in esecuzione e lascia fermi quelli fermi. La stessa pagina elenca quali progetti usano il gruppo, collegato o tramite un riferimento.

Un progetto collega quanti gruppi vuole dalla scheda **Variabili**, nell'ordine che sceglie. Quando lo stesso nome è impostato in più punti, l'app riceve, dal più forte:

1. il valore di un [database collegato](databases.md) con l'iniezione accesa (come prima: spegnendola, o dandole un altro nome di variabile, passano gli altri);
2. la variabile del progetto;
3. i gruppi, dove un gruppo più in basso vince su uno più in alto.

I database restano in cima perché i progetti contano già sul fatto che sostituiscano un vecchio `DATABASE_URL` rimasto tra le loro variabili: mettere sopra il valore del progetto darebbe a quelle app il valore vecchio al prossimo deploy, senza dire niente. **Cosa riceve l'app**, in fondo alla scheda, elenca ogni variabile una volta, con da dove arriva, cosa sostituisce e quando due gruppi non sono d'accordo; anche la riga di una variabile che sostituisce quella di un gruppo lo dice.

I gruppi appartengono a un server, come i suoi progetti: un progetto usa i gruppi del server su cui gira, e su un server collegato si creano con quel server selezionato. Non vengono replicati.

### Riferimenti

Un valore può leggerne un altro invece di ripeterlo:

| Riferimento | Cosa legge |
|---|---|
| `${{ shared.GRUPPO.NOME }}` | la variabile `NOME` del gruppo `GRUPPO`, senza collegare tutto il gruppo |
| `${{ db.NOME.campo }}` | un database senza progetto |
| `${{ db.PROGETTO.NOME.campo }}` | il database `NOME` collegato al progetto `PROGETTO` (il suo nome interno) |
| `${{ project.NOME.campo }}` | come raggiungere un altro progetto dello stesso server |

Campi di un database: `url`, `host`, `port`, `user`, `password`, `database`. Campi di un progetto: `url`, `host`, `port`. Host e porta sono quelli che vede l'app, come per il `DATABASE_URL` iniettato: da un container il database si raggiunge per nome sulla porta interna, dall'host su `localhost` e la porta pubblicata; un altro progetto si raggiunge sulla sua porta pubblicata, su `localhost` dall'host e su `host.docker.internal` da un container (uno stack Compose deve dichiararlo in `extra_hosts`). `$${{` scrive `${{` così com'è. Un riferimento indica una cosa sola: un database collegato a un progetto si scrive sempre con il progetto, così scollegarne o eliminarne uno non può trasformare in silenzio un riferimento nel database di qualcun altro.

I riferimenti si risolvono a ogni deploy e riavvio, e per le attività pianificate che girano sull'host (quelle in un container girano con quello con cui è partita l'app). Uno che non si risolve — un gruppo, una variabile, un database o un progetto che non c'è, un valore vuoto, un giro di riferimenti — **ferma il deploy prima che tocchi qualcosa**, con una frase che nomina la variabile ("La variabile SMTP_URL usa ${{ shared.smtp.HOST }}, ma il gruppo «smtp» non esiste su questo server"); il riavvio si rifiuta con le stesse parole, e l'attività pianificata viene saltata con quelle. Al suo posto non arriva mai un valore vuoto. La scheda segnala questi problemi prima che li trovi il deploy, e **Cosa riceve l'app** mostra ogni valore già risolto, nascosto finché non lo mostri.

Un riferimento nuovo viene controllato quando lo salvi: deve risolversi e portare solo a cose che potresti leggere tu.

### Chi può usare cosa

Chi gestisce un progetto può far stampare alla sua app quello che riceve, quindi dare un valore a un progetto equivale a leggerlo:

- **Collegare un gruppo** richiede il permesso **Variabili condivise**, che serve anche per leggere, creare e modificare i gruppi, e di poter leggere ogni database e progetto a cui portano i suoi valori. Scollegare un gruppo da un progetto, o spostarlo, richiede solo il progetto.
- **Un riferimento nuovo** richiede il permesso Variabili condivise per `shared`, le credenziali del database (Gestione su di esso, o sul progetto a cui è collegato) per `db`, e di vedere il progetto per `project`. Un riferimento scritto da altri può restare com'è a chi salva le variabili; uno a qualcosa che non puoi vedere viene rifiutato con le stesse parole di uno a qualcosa che non esiste.
- **Mostrare un valore** in **Cosa riceve l'app** segue la stessa regola, variabile per variabile: quelle del progetto richiedono di poterne vedere i valori, quelle di un gruppo il permesso, quelle di un database le sue credenziali, e una costruita con dei riferimenti di poter leggere ciascuno di essi.
- Un gruppo che arriva a un progetto che gira sull'host (runtime nativo, Compose, rete host) si modifica solo con **Accesso all'host**, come le variabili di quel progetto: un `NODE_OPTIONS` è codice.
- Un gruppo, o una sua variabile, ancora nominato da un riferimento non si può eliminare né rinominare: il pannello dice chi lo usa. Eliminare un gruppo solo collegato lo scollega dai suoi progetti, che la conferma elenca.

Via API: `GET /api/projects/<id>/env/effective`, `GET`/`PUT /api/projects/<id>/env-groups`, e `/api/env-groups` per i gruppi (vedi **AI e API**).

Le variabili con prefisso `NEXT_PUBLIC_`, `VITE_`, `PUBLIC_` o `REACT_APP_` arrivano anche al **build** (badge **usata nella build**), perché i frontend le incorporano nel bundle: chiunque apra il sito può leggerle, quindi niente segreti lì. Nei runtime nativi il build vede comunque tutte le variabili; per Docker arrivano come `--build-arg`. L'elenco dei prefissi (`buildEnvPrefixes`) e le chiavi aggiuntive (`buildEnv`) si cambiano nel contratto.

## Staging e anteprime

Un progetto da GitHub può avere un ambiente di **Staging** (**Altro › Crea staging**) e un'anteprima per ogni pull request aperta (**Impostazioni › Anteprime**): progetti fratelli con il loro branch, porta, indirizzo e risorse, che ereditano le variabili della produzione ma mai i suoi database, seguono i permessi della produzione e cambiano la produzione solo con **Promuovi in produzione**. La pagina del progetto li mostra come un selettore in alto. Vedi [Staging e anteprime delle pull request](environments.md).

## Log

La scheda **Log** mostra il build del deploy in corso o dell'ultimo, con il suo esito, e l'output dell'app.

- **In diretta**: le ultime 2000 righe dell'esecuzione attuale. Si possono cercare (le corrispondenze sono evidenziate), filtrare fra output ed errori, mettere in pausa e pulire. Sono operazioni sulla vista: non cancellano niente.
- **Storico**: l'output che RunPanel ha salvato, anche da prima dei riavvii e dei nuovi deploy, che i runtime da soli non conservano (PM2 svuota i suoi file a ogni avvio, Docker cancella il log insieme al container). Qui la ricerca gira sul server, su tutto quello che è stato salvato.
- **Scarica** dà tutto lo storico in un file di testo, con ora e stream (`stdout`/`stderr`) su ogni riga.

Lo storico sta nella cartella dati, in `logs/apps/<id progetto>/`: al massimo 5 file da 4 MB per progetto, e il più vecchio viene cancellato quando ne inizia uno nuovo. I file di PM2 vengono letti ogni 10 secondi (l'ora salvata è quella della lettura), i container ogni 30 secondi con l'ora scritta da Docker; prima di un riavvio o di un deploy dal pannello l'output viene letto un'ultima volta. Nella diretta dei container output ed errori arrivano insieme; nello storico sono separati. Per gli stack Compose lo storico è approssimato: niente separazione e le righe perdono il rientro. Un file di PM2 che supera 16 MB viene svuotato dopo essere stato salvato. Lo storico di un progetto eliminato se ne va entro qualche minuto.

Via API: `GET /api/projects/<id>/logs/app` (le ultime righe, con `lines`, `q` e `stream`) e `GET /api/projects/<id>/logs/app/download`, con lo stesso permesso dei log.

## Com'è fatto un deploy

1. **Coda**: un deploy alla volta per progetto. Le richieste che arrivano nel frattempo diventano **un** deploy successivo; quel deploy in attesa vive in memoria e si perde se il pannello si riavvia.
2. **Sorgente**: clone o pull del branch, oppure il commit su cui il progetto è fermo. Il checkout viene riportato al commit (`reset --hard` e `clean`): le modifiche fatte dal file manager a file non ignorati si perdono.
3. **Contratto**: preset, `runpanel.json`, impostazioni del pannello.
4. **Build**: install e build secondo il runtime, con l'output in diretta. Un progetto nativo con le cartelle per versione accese costruisce nella cartella della nuova versione, mentre la vecchia resta online.
5. **Release command**: eseguito una volta, al massimo 10 minuti. Se fallisce la nuova versione non parte e la vecchia resta su: è il posto per le migrazioni.
6. **Avvio**: la versione vecchia si ferma solo adesso (sui runtime nativi Windows, prima del build), poi PM2 o Docker avviano la nuova con policy e limiti del contratto. Con il [deploy senza interruzioni](#deploy-senza-interruzioni) non si ferma niente: la nuova versione parte accanto alla vecchia.
7. **Health check**: RunPanel sonda l'app ogni 2 secondi, dopo 3 secondi di attesa e per al massimo 30 (`startPeriodSec`, `timeoutSec`). Passa qualsiasi risposta HTTP, a meno che il contratto indichi `expectStatus`; un container senza porta deve solo restare acceso.

Se l'health check fallisce, il deploy è segnato come fallito con le ultime 40 righe del processo nel log. Con **Se non risponde, rimetti online la versione precedente** acceso (**Impostazioni › Build e avvio**) torna online la versione di prima, dove si può: vedi sotto. Altrimenti il progetto va in errore, e per tornare indietro c'è [Tornare a un commit](automation.md#tornare-a-un-commit). Un release command fallito non tocca la versione che gira: si ferma prima.

### Tornare alla versione precedente

- **Docker**: acceso di serie. L'immagine di prima è ancora sul disco (il pannello ne tiene due per progetto), e torna online con il contratto con cui girava.
- **Nativi (node, statico, custom) collegati a GitHub, su Linux**: spento di serie, si accende progetto per progetto (l'interruttore è segnato **Nuovo**). Da quel momento ogni deploy prepara la nuova versione in una cartella sua, `data/releases/<slug>/<id>`, e quella di prima resta pronta. Se la nuova non risponde, torna online la precedente così com'era, e la nuova resta come deploy fallito da correggere. Il primo deploy dopo averlo acceso prepara le cartelle e il ritorno funziona dal secondo: conviene provarlo prima su un progetto meno importante. Nel contratto sono due campi, `rollback.enabled` e `rollback.native`, accesi tutti e due; il secondo si cambia solo dal pannello, mai dal `runpanel.json` del repository.
- **Compose**, e i nativi su **Windows** o caricati da **ZIP**: compilano nella cartella del progetto e non hanno una versione da rimettere online. Un progetto da ZIP non distingue i file del codice da quelli che l'app scrive; Windows non ha un modo di scambiare la cartella in un colpo solo.

Come funziona per i nativi:

- **Cosa ha ogni versione**: i file del commit, copiati dalla cartella del progetto, una sua `.git` (per una build che chiede a git il commit), le sue dipendenze e la sua build: `node_modules`, `.next`, `dist`, `build`, `venv` e le altre cartelle che anche il backup considera ricostruibili. Il file `.env` scritto dal pannello è suo, riscritto a ogni avvio.
- **Cosa è in comune**: tutto quello che git ignora e non è una cartella di build — il database SQLite, gli upload, i log dell'app, un `.env.local` — resta nella cartella del progetto, e ogni versione lo raggiunge con un collegamento. Una cartella che nel repository contiene solo un segnaposto (`public/uploads/.gitkeep`, `storage/` di Laravel) è in comune tutta intera. Il release command gira nella nuova versione e vede gli stessi dati: una migrazione va sul database vero.
- **File nuovi**: se l'app crea un file o una cartella che la cartella del progetto non aveva ancora, questo sta nella versione che gira fino al deploy successivo, che lo passa alla cartella del progetto appena la versione vecchia si ferma. Conta solo quello che l'app ha scritto dopo essere partita: un file lasciato dalla build resta alla sua versione. Se la cartella del progetto ne aveva già una copia, quella viene spostata in `data/releases/<slug>/.displaced/`, mai cancellata. Intanto il backup della copia locale prende questi file dalla versione che gira, e un ripristino li rimette lì.
- **Il cambio**: la versione vecchia si ferma, i suoi file nuovi passano alla cartella del progetto, `current` punta alla nuova (un rename, che su Linux non lascia mai il puntatore a metà) e la nuova parte.
- **Cosa segue la versione che gira**: Riavvia, il riavvio dopo un crash o al boot, la scheda **File** (le modifiche valgono fino al deploy successivo, come prima), le attività pianificate, i comandi una tantum e il release command. Il pannello trova il codice nel commit della versione, non nella cartella del progetto, che dopo un deploy fallito può essere già sul commit nuovo.
- **Spazio su disco**: restano due versioni, quella che gira e la precedente. Le altre vengono cancellate alla fine di ogni deploy, tranne una che contiene file scritti dall'app non ancora passati alla cartella del progetto: resta, e il log del deploy la indica. `node_modules` viene copiato dalla versione precedente quando il lockfile è identico (una copia, non un collegamento: una build che riscrive un file di `node_modules`, come `prisma generate`, non tocca la versione a cui si torna), poi l'install gira comunque; con btrfs o XFS la copia non occupa spazio in più. Viene copiata anche la cache di Next (`.next/cache`). Dopo il primo deploy riuscito, `node_modules` e la build vecchi nella cartella del progetto vengono cancellati.
- **Il primo deploy dopo averlo acceso** non ha una versione precedente da rimettere online: quella di prima girava nella cartella del progetto, che il deploy ha già portato al nuovo commit. Dal secondo deploy in poi sì. Finché non fai un deploy, Riavvia fa quello che faceva. Aggiornare il pannello non accende niente: un progetto resta com'era finché non lo accendi tu.
- **Spento di nuovo**: il deploy compila nella cartella del progetto come prima, senza niente da rimettere a posto: i dati non l'hanno mai lasciata. I file nuovi dell'ultima versione passano alla cartella del progetto, e le cartelle delle versioni vengono cancellate dopo il primo deploy riuscito. È anche la strada per un progetto che non si costruisce bene in una cartella separata.

Limiti: un file di build fuori dalle cartelle note che la cartella del progetto ha già — un `public/bundle.js` ignorato da git e lasciato da un deploy sul posto — è in comune tra le versioni: la build nuova lo riscrive lì, e il ritorno indietro non lo rimette com'era. Basta cancellarlo una volta dalla cartella del progetto: dal deploy dopo, ogni versione ha il suo. Un'app che cancella e ricrea una cartella in comune ne crea una sua dentro la versione, che passa alla cartella del progetto al deploy successivo. La cartella del progetto spostata su un altro disco funziona, ma le versioni restano nella cartella dati del pannello.

### Deploy senza interruzioni

Un progetto Docker servito dall'nginx del pannello si può distribuire senza andare offline: **Impostazioni › Build e avvio › Deploy senza interruzioni** (segnato **Nuovo**), spento di serie e da accendere progetto per progetto. Vale dal deploy successivo.

**Dove funziona.** Runtime Docker, una porta, il controllo di salute acceso (senza una porta sua diversa da quella dell'app), rete **project** o **bridge**, almeno un indirizzo servito da nginx ([Domini](domains.md)), nginx pronto sul server, nessun limite per IP sulla porta e niente **una sola copia** in Risorse. Altrove l'interruttore non compare e il pannello dice perché. Un progetto che smette di rientrarci dopo averlo acceso — indirizzo tolto, nginx fermo, controllo di salute spento — fa un deploy normale, con il motivo nel log.

**Cosa fa un deploy.**

1. Build, release command e i comandi una tantum "prima dell'avvio" girano mentre la vecchia versione continua a servire. Il release command quindi gira con la versione precedente **ancora online**: una migrazione deve andare bene anche per lei (una colonna si aggiunge adesso, si toglie o si rinomina in un deploy successivo).
2. Il nuovo container parte come `runpanel-<slug>_next`, pubblicato solo su `127.0.0.1`, su una porta che il pannello sceglie a ogni deploy fra **21000 e 21999** — una che nessun progetto, database o il pannello occupa e su cui niente ascolta sul server.
3. Il controllo di salute interroga il nuovo container su quella porta. I comandi una tantum "a deploy riuscito" girano quando risponde, prima che nginx passi a lui.
4. Il passaggio: i blocchi nginx del progetto vengono riscritti cambiando solo la porta di `proxy_pass`, verificati con `nginx -t` e ricaricati — con le unit systemd, sudo o direttamente, come ogni modifica dei [Domini](domains.md#deploy-senza-interruzioni). Nello stesso passo il deploy viene registrato come riuscito.
5. Il nuovo container prende il nome `runpanel-<slug>`, quello che usano log, terminale, file, attività pianificate e riavvii; il vecchio diventa `runpanel-<slug>_old`, resta acceso per l'**attesa** (15 secondi di serie, da 0 a 300 in **Avanzate**) per finire le richieste che sta servendo, poi viene fermato con 10 secondi di margine e rimosso. Le connessioni ancora aperte a quel punto, come un WebSocket, si chiudono e il browser si ricollega alla nuova versione. Finché l'attesa non finisce il progetto resta occupato: un riavvio o un altro deploy aspettano.

**Quando qualcosa va storto** la versione online non viene mai toccata:

- la nuova versione non risponde mai: viene rimossa e il deploy risulta fallito con "la versione precedente è rimasta online" — non c'è niente da rimettere online, quindi il ritorno automatico non parte;
- `nginx -t` rifiuta il passaggio, o il ricaricamento non riesce: restano la configurazione e l'upstream di prima, il nuovo container viene rimosso;
- il progetto viene fermato durante il deploy: il nuovo container viene rimosso e l'app si ferma, come per ogni deploy;
- il pannello si riavvia a metà: all'avvio, prima di riapplicare nginx, ogni progetto torna ad avere un solo container sotto `runpanel-<slug>` — quello dell'ultimo deploy riuscito, quindi un deploy interrotto prima del passaggio tiene la versione vecchia e uno interrotto dopo tiene la nuova — e nginx viene puntato sulla sua porta.

**La porta.** La porta del progetto resta quella dell'app: quella su cui ascolta dentro il suo container (`PORT`), quella che il pannello mostra e quella che gli altri container della rete del progetto usano con il suo nome. Sul server non è più aperta: il container è pubblicato sulla sua porta in loopback e si entra dall'indirizzo, quindi nel firewall servono solo 80 e 443. nginx, il controllo di salute, quello di uptime e quello di prontezza all'avvio usano la porta in loopback; con la modalità esperto accesa, le impostazioni la mostrano. Un processo nativo sul server che raggiungeva l'app su `localhost:<porta>` deve usare il suo indirizzo.

**Re-build da zero** va allo stesso modo, senza fermare l'app. I **riavvii** — a mano, pianificati, dopo un crash, dopo una modifica dei bind — ricreano il container sulla stessa porta in loopback, con una breve interruzione: senza interruzioni sono solo i deploy. Limitare la porta con regole per IP riporta il progetto alla pubblicazione normale. Spento, il deploy successivo è normale: l'app torna pubblicata sulla sua porta e nginx torna lì.

**Non coperto**: i progetti senza indirizzo, raggiunti direttamente sulla loro porta; tutto quello che ha bisogno di una porta fissa sul server (la rete host); un'app che tiene un file o un volume tutto per sé — un database SQLite con un lock esclusivo, un file di lock — che impedisce alla nuova versione di partire finché la vecchia è accesa (il deploy fallisce senza toccare la versione online, ma conviene lasciarlo spento). Per qualche secondo girano due copie dell'app sugli stessi volumi e bind: devono poterci scrivere insieme.

Fermare un progetto durante un deploy annulla il deploy: il comando in corso viene interrotto, il deploy finisce come fallito, l'app resta ferma e anche un deploy in coda viene scartato. Restart, spostamento del checkout, applicazione dei bind e ripristino di un volume non si sovrappongono: una richiesta di deploy che arriva in quel momento parte appena finiscono.

**Re-build da zero** (menu **Altro**) ferma l'app, cancella i file di build del runtime e rifà tutto dal codice già presente, senza `git pull`:

- node: `.next`, `node_modules`, `dist`, `build`, `.turbo`;
- static: `dist`, `build`;
- custom: `venv`, `__pycache__`, `dist`, `build`;
- Docker e Compose: niente da cancellare.

Un progetto caricato da ZIP tiene `dist` e `build`. Non si può fare su un progetto fermo su un commit.

Con le cartelle per versione, Re-build da zero non ferma l'app e non cancella niente: prepara una versione nuova dal codice di quella che gira (comprese le modifiche fatte dalla scheda **File**) senza riusare `node_modules` né la cache della build, poi fa il cambio come un deploy. Se la nuova non risponde, torna quella di prima.
