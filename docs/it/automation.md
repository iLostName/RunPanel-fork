[← RunPanel](../../README.it.md) · **Italiano** · [English](../en/automation.md)

---

# Automazione dei deploy

Si configura nella scheda **Impostazioni** del progetto, sezione **Deploy automatico**. Il campo *Come parte il deploy* sceglie tra due modi:

- **Webhook**: GitHub avvisa a ogni push e il deploy parte subito. Serve un server raggiungibile da internet.
- **Controllo periodico**: RunPanel interroga GitHub a intervalli e distribuisce quando il commit cambia. Solo richieste in uscita: funziona anche dietro NAT, VPN o Tailscale.

Sceglierne uno disattiva l'altro, perché due trasporti attivi distribuirebbero lo stesso commit due volte. Entrambi seguono il branch del progetto; un progetto fermo su un commit li ignora (vedi [Tornare a un commit](#tornare-a-un-commit)).

## Webhook

Ogni progetto ha un URL webhook e un segreto propri. Le firme sono verificate con HMAC-SHA256; ogni consegna, accettata o rifiutata, finisce nello storico con il motivo.

Con un **account GitHub** collegato (quello del progetto, vedi [Più account GitHub](deploy.md#più-account-github)), accendere il deploy automatico **registra il webhook da solo** sul repository (evento `push`, `application/json`). Spegnerlo lo disattiva senza cancellarlo. Un webhook creato a mano con lo stesso URL viene riconosciuto e corretto, non duplicato. Per gestire i webhook il token deve avere lo scope `repo` o `write:repo_hook` (token classico) o il permesso *Webhooks: Read and write* (token fine-grained); un repository di un'organizzazione può richiedere di autorizzarlo. Senza token, URL e segreto sono lì da copiare per configurarlo a mano.

La sezione dice cosa non va: token assente, repository non riconosciuto, indirizzo che GitHub non raggiunge, webhook disallineato, ultima consegna rifiutata. Mostra le ultime 10 consegne ricevute e le ultime 10 viste da GitHub; lo storico dura 30 giorni. **Invia ping** chiede a GitHub una consegna vera, che passa da DNS, firewall, TLS e firma. Se il progetto è rimasto bloccato in "deploy in corso", ogni push risponde "in coda" e non succede niente: il pulsante **Sblocca** lo libera.

L'indirizzo che il pannello scrive su GitHub è **Indirizzo pubblico** in **Impostazioni › Pannello** (solo il proprietario). Lasciato vuoto viene dedotto dalla richiesta, che va bene solo se apri il pannello dallo stesso indirizzo con cui GitHub lo raggiunge. Con [più server](multi-server.md) il webhook arriva al server che ospita il progetto: imposta l'indirizzo pubblico su ogni server, con quel server selezionato, e ricorda che anche un server con ruolo nodo deve essere raggiungibile da internet per ricevere webhook.

> **Raggiungibile solo via VPN o Tailscale?** I webhook non arrivano: GitHub consegna da internet. Un indirizzo `100.64–100.127.x.x` viene rifiutato subito; un nome MagicDNS `*.ts.net` viene segnalato, perché funziona solo pubblicato con `tailscale funnel`. Usa il controllo periodico.

## Controllo periodico

Richiede il token GitHub collegato e un repository su `github.com`: senza token il controllo non parte e la sezione lo segnala in rosso.

L'intervallo si imposta in **Impostazioni › Pannello** (solo il proprietario), da 30 secondi a 30 minuti, predefinito 5 minuti. Un branch fermo costa una risposta `304 Not Modified`, che GitHub non conta nel limite orario. Il ritardo massimo di un deploy è un intervallo più una quindicina di secondi. Ogni progetto chiede a GitHub con il proprio account. Con più server ogni server controlla i propri progetti con il proprio intervallo, e gli account sono gli stessi su tutti.

Il primo giro dopo l'attivazione **registra** il commit attuale senza distribuirlo: si distribuisce quello che arriva dopo. Ogni commit nuovo ha un solo tentativo: se il deploy fallisce, non viene ritentato finché non arriva un altro commit. I deploy così avviati compaiono nello storico con trigger `poll`. Se l'ultimo controllo è più vecchio di tre intervalli, la sezione diventa gialla.

## Aspettare la CI

**Aspetta la CI**, sotto *Come parte il deploy*, è spento di serie. Acceso, un deploy automatico (webhook, controllo periodico) parte solo quando i controlli di GitHub sul commit sono tutti verdi: le GitHub Actions e le altre app (check run) e gli stati dei commit di una CI esterna. Il deploy a mano parte sempre subito.

- Il push compare subito nella scheda **Deploy** come **In attesa della CI**, con «3 controlli su 5 finiti · scade alle 14:32», e l'intestazione del progetto lo dice accanto allo stato, che non cambia: l'app online resta quella di prima. **Deploy adesso** salta l'attesa, **Annulla** la chiude.
- **CI verde**: la stessa riga diventa il deploy, di **esattamente quel commit**, anche se nel frattempo il branch è andato avanti. Il log mostra prima l'attesa e poi la build.
- **CI rossa**: la riga diventa **Saltato**, con i controlli falliti («La CI non è passata (test, lint)»), il link a GitHub e una notifica «Deploy non eseguito». **Deploy comunque**, sull'ultimo push saltato, lo distribuisce lo stesso.
- **Tempo scaduto** (*Tempo massimo*: 10, 30, 60 o 120 minuti, di serie 30): **Saltato**, con una notifica.
- **Nessun controllo** sul commit dopo 2 minuti: il deploy parte, con una riga nel log.
- Un push più recente supera quello in attesa. Un deploy che parte (anche a mano) chiude le attese del progetto; fermare il progetto su un commit o spegnere il deploy automatico le chiude anche loro, con il motivo.

Decide la lettura dell'API di GitHub, ogni 20 secondi per push in attesa: funziona anche con il controllo periodico, dietro NAT, e dopo un riavvio del pannello l'attesa riprende da dove era. Con il webhook, GitHub manda anche gli eventi `check_suite` e `status`, che fanno solo arrivare prima la lettura; quelli che non riguardano un'attesa non finiscono nello storico. Gli stati scritti dal pannello (`runpanel/*`, quelli delle anteprime) non contano mai. Con il limite di richieste di GitHub esaurito l'attesa fa una pausa fino al reset, e il tempo massimo intanto continua a scorrere.

Il token del progetto deve leggere la CI: permesso *Checks* e *Commit statuses* in lettura (token fine-grained) o lo scope `repo` (classico). Fra i controlli della sezione, **Il token legge la CI** lo verifica; se non la legge, accenderlo dà un avviso e ogni push finisce **Saltato** con il motivo dopo tre letture rifiutate, mai in un'attesa senza fine.

Solo in modalità esperto: **Solo questi controlli** (un nome per riga; vuoto, tutti — per i controlli facoltativi che falliscono spesso), **Anche per le anteprime** (il push su una pull request aspetta la sua CI prima di aggiornare l'anteprima; lo stato `runpanel/preview` resta «In attesa della CI») e, su ogni riga in attesa, l'elenco dei controlli con il loro stato.

Dal menu **Altro** del progetto, **Deploy quando la CI è verde** fa aspettare anche un deploy a mano: la testa del branch (o il commit su cui il progetto è fermo) aspetta i suoi controlli come un push, e l'esito arriva come notifica. Lo staging copia la scelta dalla produzione quando viene creato; **Promuovi** non aspetta. Dal terminale o da una CI: `runpanel deploy <progetto> --wait-ci --wait`, che esce con 1 e il motivo se la CI è rossa (vedi [Riga di comando](mcp.md#riga-di-comando)).

## Cartelle osservate

In un monorepo, **Cartelle osservate** (sempre in **Deploy automatico**) fa partire il deploy automatico solo quando il push cambia almeno un file che corrisponde a una regola. Vuoto: ogni push, come sempre. Il deploy a mano parte sempre.

Una regola per riga, dalla radice del repository: `apps/web/**`, `packages/ui/**`, `!**/*.md`. `**` vale qualsiasi numero di cartelle, `*` una parte del nome, `?` un carattere; una cartella o un file scritti senza asterischi valgono loro stessi e tutto quello che contengono; `!` davanti esclude. Decide l'ultima regola che corrisponde, come in un `.gitignore`. **Usa la cartella dell'app** aggiunge la [cartella dell'app](deploy.md#monorepo-la-cartella-dellapp). In modalità esperto, **Prova un percorso** dice se un file farebbe partire il deploy e con quale regola.

- I file cambiati si confrontano con la **versione online**. Dal webhook vengono dal push stesso, quando parte dalla versione online, non è forzato e ha meno di 2048 commit; altrimenti, e sempre con il controllo periodico, dal confronto su GitHub (al massimo 300 file, i rinominati contano con tutti e due i nomi).
- **Nel dubbio si fa il deploy**, con il motivo nel log: nessuna versione online, push forzato su una storia diversa, 300 file o più, 2048 commit o più, errore di GitHub.
- Un push saltato è una riga **Saltato** nella scheda Deploy, con il motivo («Il push non tocca apps/web/** (14 file cambiati, es. apps/admin/src/x.ts)») e nel log le regole, il commit, quanti file e i primi 10; più push saltati di fila diventano una riga sola, «5 push saltati». Nello storico del webhook la consegna risulta ignorata, «no watched path changed». Non arriva nessuna notifica, e le righe più vecchie di 7 giorni si cancellano da sole, tranne l'ultima.
- Viene prima dell'attesa della CI: un push che non tocca l'app non aspetta nessuna CI.
- Anteprime: una pull request che non tocca le regole non crea l'anteprima (conta tutta la pull request, dal commit da cui parte); quelle già aperte restano.

Se l'app usa pacchetti condivisi fuori dalla sua cartella, aggiungili alle regole, e anche il lockfile della radice se le dipendenze stanno lì. Le regole e la cartella dell'app sono solo del pannello: un `runpanel.json` non le può cambiare.

## Tornare a un commit

Il pulsante accanto a **Deploy** apre la cronologia del repository: scegli branch e commit, poi **Distribuisci**. Serve quando l'ultimo commit ha rotto l'app.

La scelta **resta**: ogni deploy ricostruisce quel commit, l'intestazione lo segnala e il deploy automatico è sospeso. Le consegne che arrivano nel frattempo restano nello storico come ignorate. **Torna all'ultimo commit**, nel menu **Altro**, scioglie il blocco e distribuisce la testa del branch. Anche cambiare il branch nelle impostazioni scioglie il blocco.

Scegliere un altro branch nella cronologia cambia il branch del progetto, che da lì in avanti segue quello. L'elenco dei commit viene dall'API di GitHub e richiede il token; senza, o per un commit più vecchio degli ultimi cento, si incolla lo SHA completo di 40 caratteri.

**Le migrazioni del database non tornano indietro.** Una versione che si aspetta uno schema più vecchio può non partire; il pannello lo ricorda prima di procedere.

## Comandi una tantum

I comandi del contratto girano a ogni deploy. Quelli una tantum girano una volta, al passo che scegli, poi escono dalla coda: una migrazione da fare adesso, un `git submodule update`, un fix di permessi. Si scrivono in **Impostazioni › Comandi una tantum** e richiedono il permesso **Accesso all'host**. Finché la coda non è vuota, accanto al nome del progetto compare il numero di comandi in attesa.

| Passo | Quando | Docker | Compose | Nativo |
|---|---|---|---|---|
| Prima del deploy | Prima di toccare qualsiasi cosa; l'app vecchia gira | host | host | host |
| Dopo il git | Commit nuovo sul disco, variabili caricate | host | host | host |
| Prima dell'install | Subito prima delle dipendenze | — | — | host |
| Dopo l'install | Dipendenze installate, build non ancora fatto | — | — | host |
| Dopo il build | Build riuscito, prima del release command | container | host | host |
| Prima dell'avvio | Processo vecchio fermo, nuovo non ancora partito | container | host | host |
| Dopo l'avvio | Processo avviato, health check non ancora passato | container | host | host |
| A deploy riuscito | Health check passato | container | host | host |

Con Docker e Compose install e build sono un unico passo, quindi i due passi attorno all'install non esistono; su un progetto statico girano uno dopo l'altro subito prima del build. Sotto Docker i passi dopo il build usano un container usa-e-getta dall'immagine appena costruita, con la stessa rete, gli stessi mount e lo stesso ambiente del release command. Con Compose girano sempre sull'host: per entrare in un servizio scrivi `docker compose run --rm api sh -c '…'`. Se cambi runtime e un comando in coda non ha più un passo valido, resta in coda segnalato e il log del deploy dice perché non è partito.

**Se un comando fallisce, il deploy fallisce** e il comando resta in coda per il deploy successivo, con tentativi ed errore visibili. Con *Continua anche se fallisce* il deploy prosegue e il comando viene consumato, registrato come fallito. Un comando riuscito va nella cronologia (passo, durata, commit), che si svuota a mano o da sola dopo 90 giorni. Un fallimento in *A deploy riuscito* segna il deploy come fallito anche se l'app è viva e sana.

Limiti: 10 minuti per comando, 50 comandi in coda, 4000 caratteri per comando. La coda viene presa all'inizio del deploy: un comando aggiunto durante un deploy vale per il successivo, e mentre il deploy la tiene non si può modificarla.

Stanno fuori dal [contratto di deploy](deploy.md#il-contratto-di-deploy) perché il contratto si fonde con il `runpanel.json` del repository: lì sarebbero comandi sull'host scelti da chiunque possa fare push. Non metterci password: il comando finisce nel log.

L'esecuzione è **almeno una volta**: se il pannello si riavvia mentre un comando gira, il comando torna in coda e ripartirà, e la riga interrotta viene segnalata.

## Attività pianificate

Un comando che il progetto esegue da solo, a orari fissi: svuotare la cache ogni notte alle 03:00, mandare un report ogni lunedì, cancellare i caricamenti vecchi ogni ora. Stanno in **Impostazioni › Automazioni**, sotto il riavvio programmato: **Nuova attività** chiede un nome, il comando e quando. Salvarla non la fa partire; **Esegui ora** sì, che sia accesa o spenta.

- **Dove gira.** Docker: dentro il container dell'app (`docker exec`), con le variabili, i file e la rete del container. Compose: dentro il servizio dello stack che scegli. Runtime nativi (node, statico, custom): sul server, nella cartella della versione che gira (vedi [le cartelle per versione](deploy.md#tornare-alla-versione-precedente)) o, per un progetto che compila sul posto, in quella del progetto, con le variabili del progetto e gli indirizzi dei database collegati — quello che un riavvio dà all'app. Un comando per riga, eseguiti in ordine nella stessa shell; il primo che fallisce ferma gli altri. Le righe che iniziano con `#` sono commenti. Un container che rifiuta il comando — messo in pausa da un backup, in riavvio — rende il giro saltato, non fallito.
- **Quando.** Lo stesso selettore dei backup: ogni tot ore, ogni giorno, alcuni giorni della settimana, una volta al mese, o un'espressione cron a cinque campi sotto *Avanzate*. *Solo su richiesta* tiene un comando a portata di **Esegui ora** e basta. Gli orari si leggono nel fuso del pannello, o in quello dell'attività se ne sceglie uno; l'ora legale è gestita: un orario che quella notte non esiste parte al salto, uno che capita due volte parte una volta sola.
- **App che dorme.** Se il progetto è in container (Docker o Compose) e [dorme](domains.md#app-dormienti), l'attività lo sveglia prima di partire e lo scrive in cima all'output del giro; se non si sveglia, il giro viene saltato con il motivo. Mentre un'attività gira l'app non si addormenta. I runtime nativi girano sull'host e non serve svegliarli.
- **Mai due volte, mai durante un deploy.** Un giro che arriva mentre quello prima sta ancora girando viene saltato. Anche uno che arriva mentre il progetto si sta distribuendo, riavviando, fermando o ripristinando; e se una di queste operazioni comincia mentre un'attività gira, l'attività si ferma prima, entro un secondo. Un'attività non blocca il progetto: puoi fermare o riavviare l'app anche mentre gira, e il controllo di uptime continua a guardarla. In tutto il pannello partono al massimo quattro giri pianificati insieme; gli altri aspettano il mezzo minuto dopo.
- **Tempo massimo.** 15 minuti di serie, da 10 secondi a 24 ore. Oltre, il giro viene fermato insieme a tutti i processi che ha avviato, anche dentro il container, e conta come non riuscito.
- **Pannello spento all'orario previsto.** Una voce per quello che si è perso, e il giro più recente che è ancora dentro il suo margine — metà dell'intervallo fino al giro dopo, al massimo un'ora — parte una volta, in ritardo. Mai un giro per ogni occorrenza persa: un'attività oraria che torna alle 10:00:30 dopo una notte spenta fa il giro delle 10:00 e registra come persi quelli dalle 07:00 alle 09:00.
- **Pannello che si riavvia durante un giro.** Un aggiornamento o uno stop del pannello fermano prima i giri in corso; uno interrotto comunque (un crash) viene registrato come *Interrotta*. Il suo processo potrebbe girare ancora, quindi l'attività non riparte finché non è passato il suo tempo massimo più un minuto: a quel punto è sicuramente finito, perché sull'host gira sotto `timeout` (su Linux) e in un container sotto un guardiano che lo chiude un minuto dopo il limite anche senza pannello.
- **Cronologia.** Ogni giro, anche quelli saltati con il motivo: inizio, durata, chi l'ha lanciato, codice di uscita e output, seguito dal vivo mentre gira. Dell'output si tengono i primi 8.000 e gli ultimi 56.000 caratteri, e la pagina dice quanto ne manca. Si tengono gli ultimi 50 giri di ogni attività; i salti uguali di fila sono una voce sola con il conteggio.
- **Notifiche.** *Un'attività pianificata non riesce* (gruppo *Attività pianificate*, accesa di serie): un giro a orario che fallisce o supera il tempo massimo, un promemoria al massimo ogni 12 ore finché continua a fallire, e un messaggio quando torna a riuscire. Un **Esegui ora** che fallisce non viene notificato: lo stai guardando. I giri saltati o persi di solito non mandano niente; con **Avvisami anche se non parte** acceso nel dialogo dell'attività (spento di serie) arriva *Un cron non si fa sentire* al primo giro a orario che salta, e di nuovo al primo che parte (vedi [Controllo dei cron](#controllo-dei-cron)).
- **Permessi.** Per vedere l'elenco e la cronologia basta la lettura del progetto; **Esegui ora** e **Ferma** richiedono operate; creare, modificare, accendere o spegnere ed eliminare richiedono manage, più il permesso **Accesso all'host** quando il progetto raggiunge l'host — un runtime nativo, Compose, o un container con rete host, capability o bind mount — come per i comandi una tantum. Se poi il progetto passa da un container all'host o viceversa, o un container semplice comincia a raggiungere l'host mentre le sue attività erano state scritte da chi non ha quel permesso, le attività saltano ogni giro finché qualcuno che può non le apre e le salva di nuovo.

Come i comandi una tantum, le attività stanno fuori dal [contratto di deploy](deploy.md#il-contratto-di-deploy): un `runpanel.json` pushato non può pianificare niente. Non metterci password: il comando resta nella cronologia, e così quello che stampa. Via API sono `/api/projects/{id}/tasks` (vedi [MCP](mcp.md)). Dentro un container il comando gira sotto un piccolo involucro che dice per primo il suo pid, e si ferma con un secondo `docker exec` che chiude tutto l'albero dei processi; sull'host è un gruppo di processi a sé. Un processo che si stacca in una sessione sua (`setsid`, un demone) sfugge a entrambi.

## Controllo dei cron

Un lavoro periodico che gira fuori dal pannello — un crontab del server, uno script in un'app, un backup su un'altra macchina — può smettere di girare senza che nessuno se ne accorga. **Salute › Cron** gli dà un indirizzo da chiamare a ogni esecuzione: se la chiamata non arriva in tempo, il pannello te lo dice.

- **Nuovo controllo** chiede un nome, il progetto (facoltativo: senza progetto lo gestisce solo il proprietario), quando gira — *a intervalli* («ogni 5 minuti», «ogni giorno») o *a orari fissi*, con lo stesso selettore delle attività e il suo fuso — e la tolleranza, 5 minuti di serie: quanto può tardare la chiamata prima dell'avviso.
- **Dopo il salvataggio** il pannello mostra l'indirizzo e tre comandi pronti da incollare:

  ```sh
  # alla fine del lavoro
  curl -fsS -m 10 --retry 3 -o /dev/null https://pannello.esempio.it/api/webhooks/hb/<segreto>
  # anche l'inizio e un errore
  curl -fsS -m 10 --retry 3 -o /dev/null https://pannello.esempio.it/api/webhooks/hb/<segreto>/start; il-tuo-comando && curl … || curl …/fail
  # oppure il codice di uscita
  il-tuo-comando; curl -fsS -m 10 --retry 3 -o /dev/null https://pannello.esempio.it/api/webhooks/hb/<segreto>/$?
  ```

  In un crontab, per esempio: `0 3 * * * /opt/backup.sh && curl -fsS -m 10 --retry 3 -o /dev/null https://…/api/webhooks/hb/<segreto>`. Dopo l'indirizzo vanno `/start` (è partito), `/fail` (è fallito), un codice da 0 a 255 (0 riuscito, gli altri falliti) o `/log` (solo un testo, senza cambiare lo stato). Accetta GET, POST e HEAD; con POST il corpo, fino a 10 KB, finisce nello storico. Dopo `/start` c'è `;` e non `&&`: se il pannello non risponde, il lavoro parte lo stesso. Se l'indirizzo del pannello non è raggiungibile da fuori, la pagina lo dice: un cron su un altro server non arriva fin qui. In modalità esperto c'è anche l'indirizzo `http://127.0.0.1:<porta>/…` per un cron sullo stesso server.
- **Gli stati.** *In attesa* (mai chiamato: finché non arriva la prima chiamata non può andare giù), *OK*, *In corso* (è arrivato `/start`), *In ritardo* (passato l'orario, dentro la tolleranza), *Giù*, *In pausa*. Un `/start` senza la fine entro la tolleranza è *Giù*: è partito ma non ha mai finito. Un `/fail` va giù subito.
- **L'avviso.** *Un cron non si fa sentire* (gruppo *Attività pianificate*, acceso di serie): uno solo per ogni interruzione, e un «di nuovo regolare» alla prima chiamata riuscita dopo. Senza controlli non manda niente. Il pannello guarda ogni 30 secondi; se è stato spento o riavviato, le scadenze cadute nel frattempo ripartono con una tolleranza intera: le chiamate fatte mentre era spento non sono colpa del cron.
- **Dettaglio.** **Indirizzo e chiamate** mostra le ultime 100 chiamate con ora, tipo, durata e codice di uscita; l'IP e il programma che ha chiamato solo in modalità esperto, il testo mandato con POST solo a chi può leggere i log del progetto. **Metti in pausa** tiene le chiamate senza avvisare; **Nuovo indirizzo** ne crea un altro e il vecchio smette subito di rispondere; **Elimina** toglie il controllo e il suo storico.
- **Le attività pianificate** dei progetti compaiono da sole, in **Attività dei progetti**, in sola lettura: lo stato viene dalle loro esecuzioni. Nella pagina del progetto, in **Impostazioni › Automazioni**, sotto le attività ci sono i controlli del progetto con **Aggiungi**.
- **Permessi.** Chi ha il permesso **Monitor** vede tutti i controlli del server; gli altri quelli dei progetti che vedono. Creare, modificare, mettere in pausa, cambiare indirizzo ed eliminare richiedono la gestione del progetto; per un controllo senza progetto, il proprietario. L'indirizzo lo vede solo chi può gestire il controllo.
- **Sicurezza.** L'indirizzo contiene un segreto casuale di 128 bit che serve solo a segnare quel controllo. Un segreto sbagliato risponde `not found` e non scrive niente; oltre 60 chiamate al minuto per controllo, o 30 segreti sbagliati al minuto dallo stesso indirizzo, risponde 429. L'indirizzo finisce nei log di accesso di nginx davanti al pannello: se è uscito dove non doveva, **Nuovo indirizzo**. Uno script che stampa segreti li manda nel testo delle chiamate: li vede solo chi legge i log del progetto, e mai le notifiche.
- **Progetti e server.** Un controllo sopravvive al suo progetto: con il progetto nel [cestino](operations.md#il-cestino) resta vivo, segnato «nel cestino», e non va giù per lui; eliminato per sempre il progetto, resta senza progetto e il suo indirizzo continua a rispondere. In un cluster ogni controllo vive sul server che l'ha creato, e l'indirizzo punta lì; la pagina mostra i controlli di tutti i server, ognuno sotto il suo nome. Via API sono `/api/heartbeats` (vedi [MCP](mcp.md)).
