[← RunPanel](../../README.it.md) · **Italiano** · [English](../en/whats-new.md)

---

# Cosa è cambiato

Per chi usa già il pannello: dove sono finite le cose e cosa c'è di nuovo. Niente va rifatto: progetti, database, backup e utenti restano come sono, e i vecchi indirizzi delle pagine portano ancora dove servono.

## Il menu

- **Salute** raccoglie Monitor, Diagnostica, Avvio automatico e Spazio disco (prima in *Sistema*).
- **Team** raccoglie Utenti e Registro attività (prima in *Accesso*).
- **Impostazioni** raccoglie Generale (le preferenze del pannello), Account, GitHub, AI e API, Aggiornamenti e Server collegati.
- **Domini** è una voce sua.
- **Modalità esperto** (dal menu dell'account o da **Impostazioni › Account**): mostra i dettagli tecnici e apre le sezioni «Avanzate». Spenta, il pannello parla di cosa fa l'app invece che di porte e runtime.
- La ricerca (**Ctrl K**) apre pagine, progetti e database e attiva le azioni più comuni.

## Sul telefono, come un'app

- **Si installa**: **Installa l'app** (nel menu dell'account, o in **Altro** sul telefono) lo mette sulla schermata Home e nel menu delle app del computer; si apre a tutto schermo, con le scorciatoie Progetti, Backup e Nuovo progetto. Su iPhone sono tre tocchi da Condividi, e il pannello li mostra. Serve HTTPS: su un indirizzo senza lucchetto il pannello spiega come metterlo. Vedi [Installare il pannello come app](operations.md#installare-il-pannello-come-app).
- **Una barra in basso**: Panoramica, Progetti, Database, Backup e **Altro**, che apre un foglio con il resto del menu, il server, le notifiche e l'account. In alto restano il titolo, la ricerca e, nelle pagine di dettaglio, la freccia per tornare indietro.
- **Finestre dal basso**: conferme e moduli si aprono come fogli che salgono dal bordo, con i bottoni sotto il pollice, e si chiudono trascinandoli giù (non se hai già scritto qualcosa). I menu «⋯» diventano un elenco di azioni a tutta larghezza.
- Le schede scorrono di lato e tengono in vista quella aperta, i campi non fanno più ingrandire la pagina su iPhone, e le notifiche a comparsa non finiscono più sotto la barra.
- **Sempre dal vivo**: l'app non mostra mai dati vecchi. Senza rete lo dice, e dopo un aggiornamento del pannello propone **Aggiorna** invece di ricaricare da sola.
- **Notifiche push**: in **Account › Notifiche push** ognuno le attiva sui propri dispositivi, sceglie per ognuno quali eventi ricevere e lo prova con un tocco. Arrivano anche a pannello chiuso, solo per quello che l'account può vedere, una per progetto, e aprono la pagina giusta; sull'icona dell'app compare il numero di notifiche da leggere. Su iPhone, dall'app sulla schermata Home. Vedi [Sul telefono e sul computer](notifications.md#sul-telefono-e-sul-computer).

## Nuovo progetto

Tre passi, e il progetto viene creato solo alla fine: sorgente (GitHub o ZIP trascinato), revisione di quello che il pannello ha riconosciuto (per esempio *Next.js · porta 3000*), messa online con il primo deploy seguito dal vivo. Se serve un database viene creato e collegato insieme; le variabili si incollano da un `.env`; un indirizzo si sceglie tra i domini configurati. Se un passo non riesce, non resta niente a metà. Vedi [Distribuire un progetto](deploy.md#creare-un-progetto).

## App pronte da installare

**Nuovo progetto › Da un modello** apre un catalogo di app a un clic: n8n, WordPress, Uptime Kuma, Umami, Ghost, Vaultwarden, Gitea e MinIO. Il pannello fa solo le domande che servono, genera le password (mostrate una volta, da copiare), sceglie una porta libera, crea anche il database quando l'app ne vuole uno e fa il primo deploy. Dopo è un normale progetto Compose. Vedi [Distribuire un progetto](deploy.md).

## La pagina del progetto

- Si apre sulla **Panoramica**: lo stato in una frase e la prossima cosa da fare, l'ultimo deploy, risorse e grafici, uptime, indirizzi, database collegati.
- Schede **Traffico** (per i progetti con una porta, vedi sotto), **Deploy** (con **Ripristina** sulle versioni precedenti e **Annulla** sul deploy in corso), **Log**, **Variabili**, **Appunti**, **File**, **Terminale**, **Impostazioni**.
- **Appunti, novità**: una lista di cose da sistemare e da aggiungere per ogni progetto, con lo stato di ciascuna. Un assistente AI collegato via MCP la legge e la fa nel codice: in Claude Code basta `/mcp__runpanel__appunti` nella cartella del progetto. Ogni appunto passa a **In corso**, poi a **Fatto** con cosa è stato cambiato, o a **Serve una risposta** con una domanda. Vedi [Appunti](mcp.md#appunti).
- Le impostazioni hanno un menu laterale (Generale, Sorgente, Build e avvio, Indirizzi, Manutenzione, Rete, Risorse, Automazioni, Backup, Avanzate, Permessi, Zona pericolosa) e una sola barra per salvare. Il vecchio passaggio «Aggiungi al progetto › App» non c'è più: la sorgente si cambia da **Impostazioni › Sorgente**.
- Un deploy fallito dice la causa in parole e il rimedio; per i progetti Docker, se la nuova versione non risponde, torna online da sola quella precedente. Per i progetti nativi si può accendere, vedi sotto.
- **Una cartella per versione, novità da provare** (progetti nativi da GitHub, su Linux): spenta di serie, si accende per progetto con **Se non risponde, rimetti online la versione precedente** (Impostazioni › Build e avvio, segnato **Nuovo**). Da lì ogni deploy prepara la nuova versione in `data/releases/<slug>/<id>` mentre la vecchia resta online, e se la nuova non risponde torna quella di prima. Database SQLite, upload e gli altri file che l'app scrive restano nella cartella del progetto, in comune tra le versioni; la scheda **File**, le attività pianificate e Riavvia seguono la versione che gira. Il primo deploy dopo averla accesa prepara le cartelle e il ritorno funziona dal secondo: conviene provarla prima su un progetto meno importante. Aggiornare il pannello non cambia niente ai progetti esistenti, e spegnerla rimette il deploy nella cartella del progetto senza niente da spostare. Vedi [Tornare alla versione precedente](deploy.md#tornare-alla-versione-precedente).
- **Deploy senza interruzioni, novità** (progetti Docker con un indirizzo): spento di serie, si accende per progetto con **Deploy senza interruzioni** (Impostazioni › Build e avvio, segnato **Nuovo**). La nuova versione parte accanto a quella online, su una porta interna sua; quando supera il controllo di salute nginx passa a lei con una configurazione verificata da `nginx -t`, e la vecchia si ferma dopo aver finito le sue richieste. Se la nuova non risponde, o nginx rifiuta il passaggio, la versione online non viene mai toccata. L'app si raggiunge allora solo dai suoi indirizzi, e per qualche secondo girano due copie sugli stessi volumi. Vedi [Deploy senza interruzioni](deploy.md#deploy-senza-interruzioni).
- Dal menu **Altro**: Duplica, Esporta configurazione, Vedi attività. Una configurazione esportata si importa dal wizard in modalità esperto.
- **Variabili**: vista a tabella o come testo `.env`, incolla un `.env` scegliendo se sovrascrivere o saltare le chiavi che ci sono già, valori nascosti finché non li mostri, l'errore sulla riga sbagliata, le variabili dei database collegati con la loro provenienza, e **Salva e ridistribuisci**.
- **Attività pianificate** (Impostazioni › Automazioni): un comando con un orario, eseguito nel progetto («ogni notte alle 3 svuota la cache»), con storico, output ed esito di ogni esecuzione, «Esegui ora», un limite di tempo e un avviso se fallisce. Non parte mai due volte insieme né durante un deploy.
- **Log**: ricerca, solo errori, pausa, download. Il pannello conserva il log di ogni app su disco, a rotazione, e lo si cerca anche dopo un riavvio.

## Più account GitHub

La pagina **GitHub** collega più account (personale, di lavoro, di un'organizzazione): il wizard elenca i repository di tutti, e ogni progetto passa da quello scelto in **Impostazioni › Sorgente**, oppure in automatico da quello che possiede il repository, o dal predefinito. Il token che c'era già diventa l'account predefinito, senza fare niente. Vedi [Più account GitHub](deploy.md#più-account-github).

## Deploy automatico: CI verde e monorepo

- **Aspetta la CI, novità** (**Impostazioni › Automazioni › Deploy automatico**, spento di serie): un push si distribuisce solo quando i controlli di GitHub sul commit sono tutti verdi, e va online esattamente quel commit. Intanto la scheda Deploy lo mostra **In attesa della CI**, con **Deploy adesso** e **Annulla**; con la CI rossa o fuori tempo diventa **Saltato**, con i controlli falliti e una notifica «Deploy non eseguito». **Deploy quando la CI è verde**, nel menu **Altro**, fa aspettare anche un deploy a mano. Serve un token che legga la CI: la sezione dice se lo fa. Vedi [Aspettare la CI](automation.md#aspettare-la-ci).
- **Monorepo, novità**: **Cartella dell'app** (**Impostazioni › Build e avvio**, e nel wizard in **Personalizza**) costruisce e avvia l'app da una sottocartella del repository, per esempio `apps/web`, con tutti i runtime. **Cartelle osservate** (in **Deploy automatico**) fa partire il deploy automatico solo quando il push cambia l'app: gli altri diventano righe **Saltato** con il motivo. Vuote, tutto resta come prima. Vedi [Monorepo](deploy.md#monorepo-la-cartella-dellapp) e [Cartelle osservate](automation.md#cartelle-osservate).

## Staging e anteprime delle pull request

- **Staging** (**Altro › Crea staging**): una copia della produzione su un altro branch (`staging` o `develop`), creata in un passo con la sua porta, il suo indirizzo e le sue risorse. Eredita le variabili della produzione sotto le sue — mai quelle che leggono i database della produzione — e segue i permessi della produzione. La pagina del progetto mostra gli ambienti come un selettore in alto.
- **Promuovi in produzione**: distribuisce in produzione esattamente il commit che lo staging esegue, dopo una conferma con il commit, autore, data e le variabili che i due non hanno in comune; con il deploy della produzione, il suo ritorno alla versione precedente e il deploy senza interruzioni.
- **Anteprime delle pull request** (**Impostazioni › Anteprime**, spente di default): un'anteprima per ogni pull request aperta verso il branch della produzione, su `pr-<n>.<dominio>` o un indirizzo di prova, eliminata quando la pull request si chiude; al massimo 3 accese e ferme dopo 7 giorni senza attività, di default. Le pull request da un fork aspettano l'approvazione di ogni commit. La produzione non si elimina finché ha ambienti, a meno di eliminarli insieme. Vedi [Staging e anteprime delle pull request](environments.md).

## Variabili condivise

- **Variabili condivise** (nel menu, accanto a Database): gruppi di variabili cifrate, con un nome — le credenziali SMTP, una chiave di un'API — che più progetti ricevono e che si cambiano in un posto solo. La pagina di un gruppo elenca i progetti che lo usano e, dopo una modifica, offre **Ridistribuisci i progetti interessati**.
- Un progetto collega i gruppi dalla scheda **Variabili**, nell'ordine che vuole. Le variabili del progetto vincono sui gruppi, un gruppo più in basso su uno più in alto, e un database collegato vince ancora su tutto, come prima. **Cosa riceve l'app** mostra ogni variabile una volta, con da dove arriva, cosa sostituisce e i conflitti tra gruppi.
- **Riferimenti**: un valore può leggerne un altro — `${{ shared.smtp.HOST }}`, `${{ db.cache.url }}`, `${{ project.api.url }}` — risolto a ogni deploy e riavvio. Uno che non si risolve ferma il deploy prima che tocchi qualcosa, nominando la variabile: all'app non arriva mai un valore vuoto.
- Un nuovo permesso, **Variabili condivise**, legge, modifica e collega i gruppi; un riferimento può portare solo a cose che chi lo scrive potrebbe leggere. I gruppi appartengono a un server: un progetto usa quelli del server su cui gira. Vedi [Variabili condivise](deploy.md#variabili-condivise).

## Cronologia delle variabili

- Ogni salvataggio che cambia le variabili di un progetto, delle sue anteprime o di un gruppo condiviso lascia una versione. **Cronologia**, nella scheda Variabili (e nella pagina di un gruppo, e in Impostazioni › Anteprime), dice chi ha cambiato cosa e quando; una modifica fatta da un assistente con un token porta il nome del token.
- Una versione aperta mostra i nomi aggiunti, tolti e cambiati, con i valori di prima e di dopo nascosti; **Mostra i valori** solo per chi può già vederli.
- **Ripristina questa versione** mostra cosa cambia rispetto ad adesso e diventa una versione nuova, con gli stessi controlli di un salvataggio. Vale dal prossimo deploy o riavvio.
- Restano le ultime 50 versioni, cifrate. **Svuota la cronologia** toglie da lì anche un segreto che hai cancellato dalle variabili.
- Niente da fare dopo l'aggiornamento: alla prima modifica il pannello registra anche le variabili com'erano. Vedi [Cronologia delle variabili](deploy.md#cronologia-delle-variabili).

## Variabili mancanti e deploy falliti

- **Variabili mancanti, novità**: se il repository ha un `.env.example`, il log del deploy dice quali sue variabili l'app non riceve, e la scheda Variabili le elenca con **Aggiungi** e **Ignora**; il nome della scheda porta il conto, "Variabili · 2 mancanti". **Blocca il deploy se mancano**, spento di serie, ferma il deploy prima della build, con l'app online intatta. Un `runpanel.json` può aggiungere nomi con `variables.required` e risparmiarne altri con `variables.optional`. Il pannello legge solo i nomi: i valori del file non vengono mai salvati né mostrati. Il wizard del nuovo progetto propone i nomi del file, vuoti, da completare. Vedi [Variabili mancanti](deploy.md#variabili-mancanti).
- **Un appunto per ogni deploy fallito, novità**: un deploy che fallisce apre nella scheda Appunti un appunto firmato RunPanel, con la causa, la fase, il commit, l'errore e le ultime righe del log senza i valori delle variabili — quello che serve a un assistente AI per sistemarlo. I fallimenti successivi aggiornano lo stesso appunto, il primo deploy del branch che riesce lo chiude. Le cause che si sistemano nel pannello (una variabile mancante, l'accesso al repository, il branch, la memoria) aprono una «Nota», così l'assistente non tocca il codice. **Automatico** di serie: solo nei progetti che hanno già un appunto scritto da una persona; **Sempre** o **Mai** nella scheda Appunti. Vedi [Quando un deploy fallisce](mcp.md#quando-un-deploy-fallisce).

## La pagina del database

Stesso header della pagina progetto e schede Panoramica, Connessione, Console, **Dati**, Database interni, Backup, Impostazioni. In **Dati** si guardano tabelle e righe (PostgreSQL, MySQL), chiavi (Redis) e documenti (MongoDB), e si scrivono query: sempre in sola lettura, con un limite di righe e di tempo, e ogni lettura finisce nel registro attività. Alla creazione nome e porta libera vengono proposti dal pannello. Le card Nginx, Apache e Caddy, che non facevano niente, sono state tolte.

## Badge per il README e link «Deploy su RunPanel»

In **Impostazioni › Badge e link** di ogni progetto si accendono due badge da mettere nel README: l'ultimo deploy (riuscito, fallito, in corso) e l'uptime degli ultimi 30 giorni. Sono spenti finché non li accendi, **Copia per il README** dà il Markdown pronto, e chi ha l'indirizzo vede solo lo stato o la percentuale. Nella stessa sezione c'è il link «Deploy su RunPanel», che apre il nuovo progetto già compilato con un repository: non crea niente da solo. Vedi [Badge e link](operations.md#badge-e-link-deploy-su-runpanel).

## MariaDB e Valkey

In **Database › Nuovo**, sotto **Altri motori**, ci sono due motori in più: **MariaDB**, compatibile con MySQL, e **Valkey**, compatibile con Redis e open source con licenza BSD. L'app riceve la stessa variabile di sempre (`DATABASE_URL` o `REDIS_URL`), e Console, Dati, Database interni e Backup funzionano come per MySQL e Redis. Un backup di Redis fino alla 7.2 si ripristina anche in un Valkey. Se torni a una versione precedente del pannello, i volumi di un MariaDB o di un Valkey senza progetto compaiono come orfani in **Spazio disco**: non eliminarli. Vedi [MariaDB e Valkey](databases.md#mariadb-e-valkey).

## Il cestino

**Eliminare un progetto o un database ora lo mette nel cestino** per 7 giorni: si ferma e sparisce dalle liste e da nginx, ma codice, dati, volumi e backup restano, e **Ripristina** lo rimette com'era con un clic (impostazioni, indirizzi ancora liberi, database, l'app riaccesa se lo era). Subito dopo l'eliminazione compare **Annulla**. Dopo 7 giorni si elimina per sempre da solo, e il giorno prima arriva un avviso. **Elimina subito per sempre**, con il nome da scrivere, fa quello che faceva prima l'eliminazione. La pagina **Cestino** si apre dal link «Cestino · 2» in fondo a Progetti e Database, dalla ricerca e da **Spazio disco**. Il nome e la porta restano riservati finché è nel cestino; gli indirizzi si liberano subito. Vedi [Il cestino](operations.md#il-cestino).

**Per chi usa l'API o l'MCP**: `DELETE /api/projects/{id}` e `DELETE /api/services/{id}` **non eliminano più subito**, mettono nel cestino e rispondono con `trashed: true`, `trashId` e `purgeAfter` (la data in cui si elimina per sempre). Per l'eliminazione di prima serve `?permanent=1&confirm=<nome>`, e solo da una sessione del browser: con un token, e quindi via MCP, risponde 403. Un progetto nel cestino risponde 410 con `code: "in_trash"` a ogni altra richiesta. Uno script che eliminava per liberare spazio deve ora svuotare il cestino dal pannello, o aspettare i 7 giorni. Vedi [MCP e API](mcp.md#limiti).

## Indirizzi e HTTPS

Un indirizzo si aggiunge dalla pagina del progetto: il pannello mostra il record DNS da creare, lo controlla dal vivo e chiede il certificato solo quando il DNS è pronto. Ogni indirizzo mostra lo stato del certificato; il dominio può portarsi dietro il suo `www`. Vedi [Domini](domains.md).

- **Il pannello su HTTPS**: da **Impostazioni › Generale** gli dai un nome sul tuo dominio; il pannello verifica DNS e certificato, prova l'indirizzo nuovo e solo dopo propone di usarlo come indirizzo pubblico. La porta di sempre continua a funzionare, e «Disattiva» rimette tutto com'era.
- **Indirizzo immediato**: un progetto senza dominio può avere subito un nome del tipo `progetto.1-2-3-4.sslip.io`, solo in HTTP (il servizio è condiviso e non permette certificati affidabili): comodo per una prova, non per l'uso vero.
- **Pagina di manutenzione**: quando l'app non risponde, chi apre il sito vede una pagina curata invece del «502 Bad Gateway» di nginx — accesa di serie, con codice 503 per i motori di ricerca, e si ricarica da sola appena il sito torna. Da **Impostazioni › Manutenzione** si sceglie tutto con un'anteprima dal vivo: temi e colori (anche la versione scura), sfondo, carattere, illustrazione, logo, testi in italiano, inglese o automatici, pulsanti, oppure una pagina HTML tua. **Metti in manutenzione** chiude il sito a tutti anche con l'app accesa, con nota e rientro previsto, e un link segreto per vederlo intanto. Vedi [Pagina di manutenzione](domains.md#pagina-di-manutenzione).

## Metriche e Monitor

Storico di CPU, memoria, disco e rete per il server, i progetti e i database, con grafici su 1 ora, 24 ore e 7 giorni; avvisi quando CPU o RAM restano sopra il 90% per 5 minuti; controllo ogni minuto che le app rispondano, con uptime e incidenti. Il Monitor si ordina, mostra i container dei Compose e quelli non gestiti dal pannello.

**Deploy sui grafici, novità**: ogni grafico di un progetto (consumo di risorse, tempo di risposta, traffico) ha una linea sottile per ogni deploy del periodo, verde se è riuscito, rossa se è fallito, ambra se è fallito ma è rimasta online la versione precedente, grigia tratteggiata mentre è in corso; una fascia chiara copre la build. Un punto rosso in alto segna un crash, uno grigio un riavvio programmato. Passando sopra un grafico, il punto vicino a un deploy lo nomina; un tocco sulla linea, o Invio sul punto, apre **Apri il deploy**, che porta alla sua riga nella scheda Deploy. Deploy vicini diventano un segno solo, «3 deploy», e il riassunto sotto il grafico li dice a parole: «2 deploy nel periodo, 1 fallito». Sul Monitor ci sono quelli di tutti i progetti che puoi vedere, con il nome, e l'interruttore **Deploy sui grafici** li toglie. In modalità esperto anche il commit, chi ha avviato il deploy e quanto è durata la build. Vedi [La pagina del progetto](deploy.md#la-pagina-del-progetto).

**Controllo dei cron, novità**: in **Salute › Cron** ogni lavoro periodico che gira fuori dal pannello (un crontab, uno script, un backup su un'altra macchina) ha un indirizzo da chiamare a ogni esecuzione, con tre comandi `curl` pronti da incollare. Se la chiamata non arriva entro la tolleranza, arriva un solo avviso *Un cron non si fa sentire*, e un altro quando torna regolare; `/start`, `/fail` e il codice di uscita dicono anche se il lavoro è partito, è fermo o è fallito. Le attività pianificate dei progetti compaiono da sole nello stesso elenco, e nel loro dialogo **Avvisami anche se non parte** (spento di serie) avvisa anche quando un giro salta. Un indirizzo sbagliato risponde `not found` senza scrivere niente; dopo un riavvio del pannello le scadenze ripartono con una tolleranza intera. Vedi [Controllo dei cron](automation.md#controllo-dei-cron).

**Statistiche del traffico, novità**, spente di default: si accendono per server da **Domini › Statistiche del traffico**. Ogni progetto con una porta ha la scheda **Traffico**, accanto a Panoramica: visitatori, pagine viste, errori, le pagine più viste e i siti da cui arrivano le persone, nelle ultime 24 ore, 7 giorni o 30 giorni; in modalità esperto anche i tempi di risposta, i bot e i numeri di ogni indirizzo. Tutto dal log di nginx: niente cookie e niente script nei tuoi siti, nessun IP nel database, visitatori stimati e contati giorno per giorno. Chi usa fail2ban accende **Scrivi anche nel log di nginx**. Vedi [Statistiche del traffico](domains.md#statistiche-del-traffico).

**App dormienti, novità**, spente di default: da **Impostazioni › Risorse › Mettila a dormire quando nessuno la usa** un progetto si ferma dopo 5–240 minuti senza visite (30 di default) e libera memoria e CPU. La prima visita la sveglia: chi apre il sito vede la tua pagina di manutenzione con «Sto svegliando l'app…», che si ricarica da sola appena l'app risponde; un'API aspetta qualche secondo e viene rimandata allo stesso indirizzo. Non si addormenta mai con una connessione aperta, durante un deploy o un'attività, o senza dati freschi dalle statistiche del traffico, che servono accese insieme a un indirizzo. Lo stato **Dormiente** compare nell'intestazione, negli elenchi, nella Panoramica e nel Monitor; l'uptime non la conta come ferma e la pagina di stato la mostra **Operativo**. Le anteprime possono dormire dopo 15 minuti, e un risveglio fallito manda la notifica **Un'app dormiente non si è svegliata**. Vedi [App dormienti](domains.md#app-dormienti).

**Pagina di stato pubblica**, facoltativa e spenta di default: un indirizzo da dare a chi usa le app, che si apre senza accedere al pannello e dice se le app che scegli rispondono, con l'uptime delle ultime 24 ore e degli ultimi 30 giorni e le interruzioni recenti. Mostra solo il titolo, il messaggio e i nomi che scrivi tu, anche per i progetti dei server collegati; spenta, il suo indirizzo risponde «Pagina non trovata». Si imposta in **Impostazioni › Generale**. Vedi [Operatività](operations.md#pagina-di-stato-pubblica).

## Backup

- Il backup notturno con un clic include i volumi dei progetti e usa la destinazione predefinita.
- L'orario si sceglie a parole («ogni giorno alle 03:00», «ogni settimana il lunedì»…), con il cron grezzo in «Avanzate», e il fuso orario da un elenco.
- Le destinazioni S3 hanno i provider già pronti (AWS, Cloudflare R2, Backblaze B2, Hetzner, Wasabi, MinIO), vengono provate prima di salvarle, si modificano e si eliminano; gli errori di S3 sono spiegati in italiano.
- **Telegram come destinazione**: gli archivi vanno in un canale privato creato dal pannello, o nei tuoi Messaggi salvati, attraverso il tuo account — collegato con il QR dall'app o con numero, codice e password a due passaggi, con le chiavi della tua app presa da my.telegram.org. Telegram Premium porta i file da 2 a 4 GB, e il pannello lo rileva da solo a ogni backup; gli archivi più grandi vengono divisi in parti e ricomposti da soli al ripristino. Vedi [Backup](backups.md#telegram).
- **Nuove destinazioni**: un server SFTP o un NAS (Synology, QNAP, Storage Box di Hetzner), con una chiave generata dal pannello e l'impronta del server salvata alla prima verifica; una cartella WebDAV (Nextcloud, ownCloud, Koofr, pCloud, il WebDAV di un NAS); Google Drive, OneDrive, Dropbox e gli altri servizi di rclone, se rclone è installato sul server. Ogni archivio viene caricato con un nome provvisorio e prende il suo nome solo quando è completo. Vedi [Backup](backups.md#dove-finiscono).
- **Verifica integrità** su ogni archivio, e il ripristino controlla l'archivio prima di toccare qualcosa. Si può ripristinare anche da un archivio caricato dal computer.
- La pagina di ogni database mostra i suoi backup, con «Esegui backup ora» e il ripristino.
- **Più copie di ogni backup** (regola 3-2-1): una pianificazione scrive lo stesso archivio in più destinazioni, in ordine — per esempio il disco del server, un secondo disco e un bucket —, ognuna con la sua conservazione. Se una copia non arriva il backup resta valido, arriva un avviso e dalla pagina del backup si può riprovare la copia; ripristino, download e verifica usano la prima copia disponibile, partendo da quelle sul server. Una destinazione locale può ora scrivere in una cartella sua, come un secondo disco. Le pianificazioni che c'erano restano con la loro sola destinazione finché non ne aggiungi. Vedi [Backup](backups.md#più-copie-di-ogni-backup-3-2-1).
- **Cifratura degli archivi** (pagina Backup): con una password dei backup ogni nuovo archivio esce dal server cifrato per intero (`.zip.enc`), anche quelli manuali e di sicurezza. Il pannello apre da solo i suoi archivi, anche dopo un cambio di password; un archivio di un altro server chiede la password quando lo carichi, e `scripts/decrypt-backup.mjs` lo decifra senza il pannello. Finché non la imposti non cambia niente. Vedi [Backup](backups.md#cifratura-con-una-password).
- **Un altro server RunPanel come destinazione**: con due server collegati, ognuno può tenere la copia fuori sede dell'altro, senza un account esterno. Le copie stanno nella cartella dei dati dell'altro server, separate dai suoi backup, e viaggiano con le richieste firmate del cluster, controllate in dimensione e sha256 prima di prendere il loro nome. Su ogni server, **Backup › Copie per altri server** mostra cosa tiene per gli altri e quanto spazio occupa, con un limite per server e il download per ricostruire un server perso. Vedi [Backup](backups.md#un-altro-server-runpanel).

## Notifiche

Avvisi via email, Telegram, Discord, Slack, ntfy o webhook firmato: per ogni canale si scelgono gli eventi (o «solo quando qualcosa va storto») e c'è «Invia una prova». Nel pannello, la campanella in alto mostra gli avvisi non letti e si aggiorna da sola; **Notifiche** li elenca tutti. Il vecchio bot Telegram diventa il primo canale. Vedi [Notifiche](notifications.md).

**Bottoni sulle notifiche push, novità**: un progetto fermo, un'app che non risponde o con CPU o memoria alta portano **Riavvia** e **Apri**; un deploy fallito **Rollback** e **Apri**; un push fermato dalla CI **Deploy comunque**. **Riavvia** agisce senza aprire il pannello e la notifica dice come è andata; **Rollback** apre il progetto con la domanda «Tornare a abc1234?» già aperta. I bottoni li vede solo chi può usarli, valgono un'ora e una volta sola, e servono anche la sessione dell'account del dispositivo. Con Chrome ed Edge; Safari e Firefox non mostrano bottoni. Vedi [Agire da una notifica](notifications.md#agire-da-una-notifica).

**Il bot Telegram risponde, novità** (spento di serie): con **Comandi e bottoni** acceso nel canale Telegram, il bot mette gli stessi bottoni sotto gli avvisi e risponde in privato a `/stato`, `/log`, `/deploy` e `/riavvia`, dopo una conferma dove serve e sempre con i permessi di chi scrive. Ognuno collega il proprio account da **Account › Telegram**, con un link o un QR; a chi non è collegato il bot dice solo «Non ti conosco». Il pannello ascolta con il long polling, quindi non serve un indirizzo pubblico; un canale per server, e un bot diverso per ogni server del cluster. Vedi [Il bot Telegram](notifications.md#il-bot-telegram-comandi-e-bottoni).

## Account e sicurezza

- **Verifica in due passaggi** con app di autenticazione e codici di recupero, «ricorda questo dispositivo», sessioni visibili e chiudibili.
- **Accesso con GitHub**: il proprietario configura una volta un'app OAuth di GitHub (**Impostazioni › Generale › Accesso con GitHub**, una guida passo per passo con l'URL di callback da copiare e il bottone **Verifica**); poi ogni utente collega il suo account GitHub da **Impostazioni › Account**, oppure accetta un invito con GitHub. Un account GitHub non crea mai un utente, la verifica in due passaggi viene chiesta lo stesso, e prima di spegnerlo il pannello nomina chi entra solo con GitHub e resterebbe fuori. Vedi [Accesso con GitHub](users.md#accesso-con-github).
- **`scripts/reset-owner.mjs`** reimposta dal terminale del server la password del proprietario (e, se serve, la verifica in due passaggi). Vedi [Utenti e permessi](users.md).
- **Controllo di sicurezza del server, novità**: **Salute › Sicurezza** guarda ogni 6 ore SSH (root e password), firewall, porte aperte rispetto a quelle attese, aggiornamenti di sicurezza, riavvio richiesto, fail2ban, aggiornamenti automatici, pannello in chiaro, Docker esposto e permessi della cartella dati, e dice per ognuno cosa fare: **Correggi** per i permessi, fail2ban e gli aggiornamenti automatici (solo il proprietario, dopo una conferma), comandi da incollare per SSH, firewall, aggiornamenti e riavvio, o **Accetta il rischio** con una nota. I comandi non chiudono mai fuori: gli `allow` di SSH e del pannello vengono prima dell'`enable` del firewall, la password di SSH si spegne solo con una chiave trovata, sshd si ricarica senza riavviarlo. Senza root le voci che lo richiedono sono «non verificabili», mai verdi. La Diagnostica ha una riga **Sicurezza**, e la notifica **Un problema grave di sicurezza del server** (spenta di default) avvisa quando qualcosa diventa rosso. Vedi [Controllo di sicurezza](operations.md#controllo-di-sicurezza).
- **Registro attività** filtrabile per utente, risorsa e azione, ed esportabile in CSV.
- **AI e API › API**: il riferimento di tutte le API con esempi `curl`.

## Primo avvio

La schermata di configurazione dice dove trovare il token di setup in base a come gira il pannello (systemd, Docker, PM2, terminale), e il login avvisa quando la connessione non è HTTPS.
