[← RunPanel](../../README.it.md) · **Italiano** · [English](../en/operations.md)

---

# Operatività

Tutto quello che segue riguarda il server selezionato nella barra: con [più server](multi-server.md) ognuno ha il proprio avvio automatico, la propria pulizia e il proprio aggiornamento.

## Avvio automatico

**Salute › Avvio automatico** dice cosa la macchina fa già al boot e genera quello che manca:

- una **unit systemd** con percorsi assoluti, dopo `docker.service` e dipendente da esso. Se il pannello gira da root la installa, altrimenti mostra un blocco da incollare;
- dove systemd non c'è, uno **script `@reboot`** supervisionato, che il pannello aggiunge al crontab dell'utente da solo. Il suo output va in `logs/autostart.log`.

Il pannello non esegue mai `systemctl start`, che metterebbe un secondo pannello sulla stessa porta. La unit ha `KillMode=process`, così `systemctl stop runpanel` non ferma PM2 né le app native che supervisiona; i container Docker non sono coinvolti.

La pagina controlla anche ciò che serve davvero al riavvio: Docker abilitato all'avvio (pulsante **Abilita**) e la lista di PM2 salvata (pulsante **pm2 save**), quando PM2 fa girare almeno un'app. Senza, dopo un riavvio il pannello torna e le app no.

Dopo un riavvio torna su quello che era acceso e quello che si era fermato da solo. Un progetto o un servizio fermato a mano resta fermo, e un'[app dormiente](domains.md#app-dormienti) resta addormentata: si sveglia alla prima visita.

Ogni progetto e servizio ha un interruttore, un ordine, un ritardo e se aspettare che sia pronto prima di passare al successivo, al massimo un minuto: un servizio quando il motore risponde, un progetto quando passa l'health check del suo ultimo deploy (o, con l'health check spento, quando il processo è acceso). Di default i servizi ripartono e vengono attesi, i progetti no; i servizi partono sempre prima dei progetti. Al boot il pannello aspetta 20 secondi che Docker riavvii da sé quello che sa, poi avvia solo quello che è ancora giù, a 2 secondi di distanza, senza mai lanciare un build. **Simula** mostra cosa farebbe, **Esegui ora** lo fa subito.

Lo stato negli elenchi viene ricontrollato ogni mezzo minuto e dopo la riconciliazione: un progetto può passare a **Fermo** senza che nessuno l'abbia spento in quel momento, vuol dire che era già giù. Il controllo non avvia né ferma niente, e per segnare fermo qualcosa che risultava acceso vuole due letture d'accordo.

## Riavvio programmato

La sezione **Riavvio programmato** sta nelle impostazioni del progetto e nella pagina del servizio. Si sceglie un intervallo pronto (ogni notte alle 04:00, ogni domenica, ogni 6 ore, ogni ora) o un'espressione cron a cinque campi, con l'anteprima dei prossimi tre riavvii.

L'ora è nel **fuso orario del pannello** (**Impostazioni › Pannello**, lo stesso dei backup); finché non lo imposti è UTC, e la pagina lo dice. Cambiarlo ricalcola subito i riavvii in attesa.

Al momento stabilito:

- **In esecuzione**: lo riavvia. Un progetto riparte dall'ultimo deploy riuscito, con le variabili dei servizi collegati.
- **Fermato da te**: lo lascia fermo.
- **Caduto da solo**: fa **un solo tentativo** di rimetterlo su, e ci riprova solo se torna su e cade di nuovo.
- **Deploy in corso** o **ultimo deploy fallito**: lo salta.
- **Dormiente**: lo salta, senza svegliarlo. Lo sveglia la prima visita.

La pagina mostra l'ultima occorrenza e cosa ha fatto. Se il pannello era spento all'ora prevista, il riavvio avviene una volta sola appena torna su, anche se nel frattempo ne sono saltati più d'uno. Con le notifiche attive arriva un messaggio per ogni riavvio eseguito o fallito, non per i salti.

## Liberare spazio

**Salute › Spazio disco** mostra quanto occupa Docker e cosa si può recuperare. **Pulisci ora** toglie solo ciò che si può ricreare, mai volumi o dati:

- le versioni vecchie delle immagini dei progetti, oltre quelle tenute per il rollback (2 per progetto di default);
- le immagini senza nome che nessun container usa, avanzi delle build compreso compose;
- container, immagini e reti orfani di RunPanel, comprese le immagini compose di un progetto eliminato;
- la cache di build: tutta, oppure solo quella più vecchia di una settimana. Tutta libera più spazio, ma il prossimo build di ogni progetto riparte da zero.

Un'opzione spenta di default toglie **tutte le immagini che nessun container usa**, anche quelle non create da RunPanel (database vecchi, immagini di base, altri progetti Docker). Si riscaricano quando servono, ma un'immagine costruita a mano e mai pubblicata andrebbe persa: per questo chiede conferma. Le versioni tenute per il rollback restano.

Il totale liberato è misurato sull'occupazione di Docker prima e dopo. I volumi orfani si tolgono solo dal riquadro **Risorse orfane**, perché contengono dati.

Ogni 6 ore il pannello fa da sé la parte sicura: applica la retention delle immagini, toglie le proprie immagini senza nome e la cache di build più vecchia di una settimana. Eliminare un progetto Compose toglie anche le immagini che compose ha costruito, e ogni container avviato dal pannello ha il log limitato a tre file da 10 MB (dal deploy o dalla ricreazione successivi; per Compose decide il tuo file).

Quello che è nel [cestino](#il-cestino) occupa ancora spazio: la pagina lo dice in alto («Nel cestino: 3.2 GB») e porta al cestino, dove si svuota.

## Il cestino

Eliminare un progetto o un database non lo toglie subito dal server: lo mette nel **cestino** per 7 giorni. Si ferma e sparisce dalle liste e da nginx, ma codice, dati, volumi, immagini e backup restano, e fino alla data indicata **Ripristina** lo rimette com'era con un clic. Dopo 7 giorni lo elimina per sempre la pulizia, che gira ogni 6 ore insieme a quella di Docker.

- **Dove si trova**: la pagina **Cestino** (`/trash`), con il link «Cestino · 2» in fondo a Progetti e Database quando contiene qualcosa, dalla ricerca (**Ctrl K**) e da **Salute › Spazio disco**. Per ogni voce: nome, tipo, chi l'ha eliminata e quando, lo spazio che occupa e il giorno in cui si elimina per sempre. In modalità esperto anche cosa è tenuto, parte per parte: container, volumi e immagini con la loro dimensione, codice, porte e slug riservati.
- **Cosa succede entrando**: l'app si ferma come con **Ferma** (un'app nativa esce da PM2, così non riparte al riavvio del server); si spengono avvio automatico, deploy automatico, riavvio pianificato, attività pianificate e manutenzione pianificata; il gate della porta si chiude; i file con le variabili in chiaro si cancellano (si riscrivono all'avvio); un incidente di uptime aperto si chiude come «in pausa». Le anteprime delle pull request si eliminano davvero, come prima, e tornano al prossimo push; lo staging va nel cestino con la produzione, nella stessa voce.
- **Cosa resta riservato**: porta, slug e nome tecnico dei database. Un progetto o un database nuovo con lo stesso nome riceve «C'è un progetto con questo nome nel cestino: ripristinalo o eliminalo per sempre». Gli **indirizzi** invece si liberano subito, perché chi rifà un progetto vuole quasi sempre lo stesso nome; i certificati restano sul disco fino all'eliminazione per sempre.
- **Mentre è nel cestino** niente lo riavvia, lo distribuisce, lo controlla o lo mette nei backup: le pianificazioni di backup lo saltano dicendo «nel cestino», un push su GitHub viene ignorato, i suoi badge rispondono come spenti, un'app dormiente non si sveglia, il bot Telegram non lo vede. I controlli dei cron restano vivi (il cron gira fuori dal pannello) ma non vanno giù per lui. Un link diretto apre «Negozio è nel cestino dal 2 dicembre. Si elimina per sempre il 9 dicembre» con **Ripristina**.
- **Ripristina** rimette le impostazioni, gli indirizzi ancora liberi (con il loro dominio ancora presente), i database (prima di tutto), ricollega quelli che avevi staccato se nessuno li ha presi, e riavvia l'app dall'ultimo deploy se era accesa: niente build. L'esito dice cosa non è tornato, per esempio «shop.esempio.it ora è di «Shop nuovo»: «Negozio» torna senza quell'indirizzo», un gruppo di variabili eliminato o una cartella che non c'è più.
- **Elimina per sempre** (da una voce del cestino, o **Elimina subito per sempre** nella zona pericolosa) fa esattamente quello che faceva l'eliminazione prima del cestino, con il nome da scrivere. **Svuota il cestino** è del proprietario, e chiede di scrivere «svuota». Entrambi si fanno **solo dal pannello, con il browser**: con un token API o dall'MCP rispondono 403.
- **Avvisi**: il giorno prima che una voce si elimini per sempre arriva «Domani si elimina per sempre» (evento **Il cestino sta per eliminare qualcosa**, acceso di default), e una volta sola se la pulizia non ci riesce. L'avviso di disco pieno dice anche quanto occupa il cestino.
- **Più server**: ogni server ha il suo cestino e la sua pulizia; la pagina li mostra tutti, ognuno sotto il suo nome, e uno spento compare come non raggiungibile. Vedi [Più server](multi-server.md).
- **Spostato su un altro server**: un progetto spostato con [Sposta su un altro server](multi-server.md#spostare-un-progetto-su-un-altro-server) resta qui nel cestino con «Spostato su «or» il 2 dicembre». Ripristinarlo chiede una conferma in più, perché gira già lì; eliminarlo per sempre lascia stare i permessi, che valgono per lo stesso progetto anche sull'altro server.
- **Permessi**: vedere, ripristinare ed eliminare per sempre una voce richiede la gestione del progetto o del database; chi non lo vede riceve un 404 come per qualcosa che non esiste.

## Controllo di sicurezza

**Salute › Sicurezza** dice com'è difeso il server e cosa sistemare. Il pannello guarda da solo ogni 6 ore, la prima volta 5 minuti dopo l'avvio; **Ricontrolla** guarda di nuovo, al massimo una volta al minuto. Aprire la pagina non esegue comandi: mostra l'ultimo controllo. La vede chi ha il permesso **Diagnostica**, e la Diagnostica ha una riga **Sicurezza** con quanti punti ci sono da sistemare.

Cosa controlla:

- l'accesso SSH come root e con la password;
- il firewall (ufw, firewalld, nftables);
- le porte aperte verso l'esterno, confrontate con quelle attese: SSH, il pannello, 80 e 443 (un server web, quello del pannello o un altro), i progetti, i database con le regole d'accesso. Un database aperto a tutti è rosso, anche se l'ha creato il pannello: Docker apre la porta anche se il firewall la chiude, e si sistema da **Chi può collegarsi**, nella pagina del database;
- gli aggiornamenti di sicurezza in attesa, e un riavvio richiesto da un aggiornamento;
- fail2ban e gli aggiornamenti automatici;
- il pannello in chiaro: un indirizzo pubblico in `http://`, la porta del pannello aperta su un IP pubblico, la pagina stessa aperta in http da fuori;
- Docker esposto: in ascolto su TCP, il socket scrivibile da tutti, i progetti che montano `/var/run/docker.sock`;
- i permessi della cartella dati.

Ogni voce dice il verdetto e perché conta, poi una di tre cose:

- **Correggi**, solo per il proprietario, dopo una conferma che dice cosa succederà: permessi della cartella dati a 0700 e dei file del pannello a 0600 (anche senza root), fail2ban acceso, aggiornamenti automatici accesi (questi due da root; nessun riavvio automatico). Il registro attività lo segna.
- **Comandi da incollare**, per il proprietario, in **Avanzate**. SSH, firewall, aggiornamenti, riavvio e Docker su TCP non si correggono mai con un clic:
  - SSH: il file `/etc/ssh/sshd_config.d/00-runpanel.conf`, che viene prima del `50-cloud-init.conf` di molte immagini Ubuntu (vince il primo valore), poi `sshd -t` e `systemctl reload ssh` (`sshd` su RHEL), mai `restart`. Il pannello li propone solo se trova una chiave SSH per root o per un utente con sudo, e lascia entrare root solo con la chiave (`prohibit-password`). Prima entra con la chiave da un secondo terminale, e non chiudere quello aperto;
  - firewall: prima gli `allow` per ogni porta di SSH, per il pannello, per 80 e 443 e per le porte dei progetti, poi `enable`, sempre per ultimo. Se il pannello non sa su che porta ascolta SSH non dà comandi;
  - il riavvio è un comando, mai un pulsante: **Avvio automatico** dice cosa ripartirà;
  - la porta diretta del pannello è la via di recupero se l'indirizzo HTTPS non risponde: il pannello non la chiude mai, ma propone una regola del firewall che la lascia solo al tuo indirizzo.
- **Accetta il rischio**, solo per il proprietario, con una nota: la voce passa in **Accettati**, non conta più e non manda avvisi. **Non accettare più** la rimette tra quelle da sistemare.

Chi non è proprietario vede i verdetti, non i comandi né i pulsanti. In modalità esperto le prove (file e riga delle impostazioni di SSH, righe di `ss`, conteggi) e i comandi sono già aperti.

Senza root il pannello legge solo quello che può leggere chiunque: le voci che vogliono root sono **non verificabili**, grigie e mai verdi, e le correzioni diventano comandi da incollare. In un container i controlli guarderebbero il container, non il server, e tutte le voci sono grigie. Riconosce Debian, Ubuntu, RHEL e derivate, e Fedora; altrove aggiornamenti e riavvio sono non verificabili.

Quando un controllo diventa rosso arriva la notifica **Un problema grave di sicurezza del server**, spenta di default, al massimo una volta al giorno per controllo ([Notifiche](notifications.md)). Con [più server](multi-server.md) ogni server controlla sé stesso, e la pagina mostra un blocco per server.

## Aggiornare il pannello

RunPanel gira da un clone git del suo repository. La versione mostrata è `v0.1.0+125`, dove il numero è il conteggio dei commit sul ramo principale (su un clone shallow, lo SHA). A intervalli (1, 6 o 24 ore, si sceglie nella pagina) fa un `git fetch` e confronta; per un repository privato usa il token GitHub del pannello. **Non applica mai niente da solo**: quando il branch si è mosso compare una striscia in cima alle pagine con il pulsante **Aggiorna**, e **Impostazioni › Aggiornamenti** elenca i commit. Con più server, striscia e pagina seguono il server selezionato: per aggiornare un nodo, selezionalo.

Premuto **Aggiorna**, il pannello:

1. scarica i commit e, se l'hai attivata, verifica la firma;
2. copia lo store SQLite con `VACUUM INTO` (uno store Postgres non viene copiato);
3. allinea il checkout con `git reset --hard` e `git clean -fd`: le modifiche locali non committate si perdono, mentre i file ignorati (`data/`, `node_modules/`, `.next`) e i `.env*` restano, e il log elenca cosa viene rimosso;
4. installa le dipendenze e costruisce la nuova versione in `.next-update`, senza toccare quella in uso;
5. scambia le cartelle con due rename (la vecchia va in `.next-old`) ed esce con codice 75: a rimetterlo su pensa systemd (`Restart=always`) o lo script `@reboot`.

Un minuto dopo il riavvio riuscito, `.next-old` e la copia dello store vengono cancellati. Se qualcosa fallisce prima dello scambio, checkout e dipendenze tornano come prima e il pannello continua a girare sulla versione di prima.

L'aggiornamento viene rifiutato se il pannello non è un clone git con un remote `origin` https o ssh, se HEAD è staccato, se gira in modalità di sviluppo, in un container o su Windows, se ci sono meno di 2 GB liberi, o se è in corso un deploy, un backup o un ripristino (controllato anche dopo il build). Senza un supervisore il pulsante diventa **Prepara**: la nuova versione viene costruita, ma lo scambio e il riavvio restano due comandi da eseguire a mano.

**Firma dei commit.** Facoltativa e spenta di default: nella pagina Aggiornamenti si può richiedere che i commit siano firmati da chiavi GPG o SSH ammesse (**Firmatari ammessi**, per SSH).

Se il pannello non tornasse su, i comandi per rimettere la versione precedente sono in `<dataDir>/panel-update.json` e nel log del supervisore (journal di systemd, o `logs/autostart.log` con lo script).

## Installare il pannello come app

Il pannello si installa sul telefono e sul computer come un'app: si apre dalla sua icona, a tutto schermo e senza la barra del browser. Sul telefono le sezioni principali sono nella barra in basso, il resto (server, notifiche, account) in **Altro**.

- **Android, e Chrome o Edge sul computer**: **Installa l'app** nel menu dell'account (sul telefono in **Altro**), oppure l'icona di installazione nella barra degli indirizzi. Sul telefono la Panoramica lo propone anche una volta sola, con una scheda in basso.
- **iPhone e iPad**: in Safari tocca **Condividi**, poi **Aggiungi alla schermata Home**. **Installa l'app** mostra i passi.
- **Serve HTTPS.** Nessun browser installa un'app da un indirizzo senza lucchetto (l'eccezione è `localhost`). Aperto su `http://<ip>:3000`, **Installa l'app** spiega perché e porta a **Impostazioni › Generale › Metti il pannello su HTTPS**.

Tenendo premuta l'icona (su Android) o con il tasto destro (sul computer) ci sono le scorciatoie **Progetti**, **Backup** e **Nuovo progetto**.

**Le notifiche sul dispositivo.** In **Account › Notifiche push** ogni account le attiva sul telefono o sul computer da cui ha aperto il pannello: arrivano anche ad app chiusa, solo per quello che l'account può vedere, e toccandone una si apre la sua pagina. Sull'icona dell'app compare il numero di notifiche da leggere, lo stesso della campanella. Su iPhone e iPad arrivano solo all'app aggiunta alla schermata Home (iOS 16.4 o successivo), e servono HTTPS e il permesso del browser: la sezione spiega cosa manca. Vedi [Notifiche](notifications.md#sul-telefono-e-sul-computer).

L'app mostra sempre dati dal vivo: pagine e API arrivano ogni volta dal server, e restano in memoria solo i file del pannello, che cambiano nome a ogni versione, e le icone, perché si apra in fretta. Senza rete, o con il server che non risponde (per esempio mentre si riavvia dopo un aggiornamento), compare una pagina che lo dice e che si ricarica da sola appena il server torna. Quando il pannello viene aggiornato, l'app aperta mostra **Nuova versione del pannello** con **Aggiorna**: ricarica solo quando lo premi, così un modulo compilato a metà non si perde. I link ad altri siti si aprono nel browser.

## Notifiche

La campanella nella barra in alto raccoglie tutto quello che succede sul server, per ogni account e solo su quello che può vedere. Mandare gli stessi eventi fuori dal pannello — email, Telegram, Discord, Slack, ntfy o un webhook firmato — si imposta in **Impostazioni › Generale › Notifiche**: cosa viene notificato, i canali, la firma dei webhook e come gli avvisi ravvicinati non diventano rumore sono in [Notifiche](notifications.md).

## Pagina di stato pubblica

Ogni minuto il pannello chiede a ogni app con una porta e il controllo di salute acceso se risponde: due risposte mancate di fila aprono un'interruzione, e la Panoramica del progetto mostra uptime e incidenti. La **pagina di stato pubblica** fa vedere le stesse cose a chi usa le app, senza dargli un accesso al pannello. È facoltativa e resta spenta finché non la accendi.

Si imposta in **Impostazioni › Generale › Pagina di stato pubblica**, ed è del solo proprietario (come le altre preferenze del pannello). Diversamente dal resto di questa pagina, riguarda il pannello che hai aperto, non il server selezionato nella barra.

- **Indirizzo**: `<indirizzo del pannello>/status/<percorso>`. Il percorso proposto è casuale, dodici lettere e cifre, così la pagina la trova solo chi riceve il link. Puoi sceglierne uno facile da ricordare, per esempio `stato`, ma allora chiunque può arrivarci provando. **Nuovo indirizzo** ne genera un altro: quello vecchio smette di funzionare quando salvi. La pagina risponde ovunque risponda il pannello, anche al suo indirizzo HTTPS, e il link da copiare usa l'indirizzo pubblico del pannello, se l'hai impostato.
- **Titolo** e **messaggio**: il messaggio è facoltativo e compare in cima alla pagina così com'è, per esempio per annunciare una manutenzione.
- **Progetti**: quali compaiono, in che ordine e con che nome. Il nome proposto è quello del progetto nel pannello: lo confermi o lo cambi, e da lì resta quello che hai scritto, anche se il progetto viene rinominato. Accanto a un progetto che il controllo non interroga (controllo di salute spento, nessuna porta, app ferma) il pannello dice cosa comparirà sulla pagina. Un'[app dormiente](domains.md#app-dormienti) compare **Operativo**: la prima visita la sveglia.
- **Motori di ricerca**: spento di default; la pagina chiede di non essere indicizzata.

La pagina dice in una frase come vanno le cose e, per ogni progetto, lo stato (**Operativo**, **Non risponde**, **In aggiornamento** durante un deploy o un riavvio, **Nessun dato** quando non ci sono controlli recenti), l'uptime delle ultime 24 ore e degli ultimi 30 giorni, una barra per ogni giorno e le interruzioni degli ultimi 30 giorni, con l'inizio, la fine e la durata. Gli orari sono nel fuso orario del pannello, che la pagina indica. Non mostra mai il nome interno dei progetti, porte, percorsi, indirizzi, server né il motivo tecnico di un'interruzione: solo il titolo, il messaggio e i nomi che hai scritto. Funziona su telefono, in chiaro e in scuro, e anche senza JavaScript.

Spenta, o a un percorso sbagliato, risponde **Pagina non trovata**, esattamente come un indirizzo che non esiste: chi tira a indovinare non scopre che la pagina c'è. Se sei il proprietario e hai fatto l'accesso, il link di una pagina spenta ti apre un'anteprima, segnata come tale, che vedi solo tu. I dati vengono ricalcolati al massimo ogni 30 secondi, per quanti visitatori ci siano, e una pagina aperta si aggiorna da sola ogni minuto. Accendere, spegnere e modificare la pagina finisce nel registro attività. Il link si copia anche dalla scheda del controllo, nella Panoramica di ogni progetto di questo server che compare sulla pagina.

Con [più server](multi-server.md) la pagina può mostrare anche progetti dei server collegati: ognuno controlla le proprie app, e il pannello chiede a ciascuno, con una richiesta firmata e al massimo ogni 30 secondi, il solo stato pubblico dei progetti scelti. Se un server non risponde, i suoi progetti compaiono come **Nessun dato**; un progetto eliminato sparisce dalla pagina. Per i progetti degli altri server il link non compare nella loro scheda: si copia dalle impostazioni.

## Badge e link «Deploy su RunPanel»

Due badge da mettere nel README di un repository: come è andato l'**ultimo deploy** (`deploy | riuscito`, `fallito`, `in corso` o `nessuno`) e l'**uptime** degli ultimi 30 giorni (`uptime 30g | 99,95%`, `n/d` senza dati). Il colore dell'uptime segue le soglie della pagina di stato: verde dal 99,95%, giallo dal 99%, rosso sotto. Sono spenti finché non li accendi, progetto per progetto, in **Impostazioni › Badge e link**; serve il permesso di cambiare le impostazioni del progetto. Chi può solo vedere il progetto vede se sono accesi, non gli indirizzi.

- **Copia per il README** copia il Markdown dei badge accesi. Chi ha l'indirizzo vede solo lo stato o la percentuale: né il nome del progetto, né il server, né il commit.
- Un deploy che aspetta la CI o che è stato saltato non conta: il badge mostra l'ultimo deploy vero. Un'[app dormiente](domains.md#app-dormienti) non abbassa l'uptime.
- In modalità esperto: la lingua dei badge (italiano o inglese, quella di chi legge il README), l'uptime a 24 ore o a 30 giorni, gli indirizzi, il Markdown e l'HTML, e **Rigenera l'indirizzo**, che fa smettere subito di funzionare i badge già pubblicati. Se il progetto è sulla pagina di stato pubblica, il badge dell'uptime porta lì.
- Un badge spento, un indirizzo sbagliato e un progetto eliminato rispondono allo stesso modo: un badge grigio «non disponibile». GitHub tiene un badge in cache per qualche minuto.
- Se l'indirizzo del pannello è privato (localhost, rete locale) GitHub non lo raggiunge e il badge non si vede: imposta l'indirizzo pubblico del pannello in **Impostazioni › Generale**.
- Con [più server](multi-server.md) l'indirizzo di un badge passa sempre dal pannello da cui l'hai copiato, che chiede il valore al server del progetto con una richiesta firmata: un server collegato non deve essere raggiungibile da fuori. Se quel server non risponde il badge è grigio.

Nella stessa sezione, sotto **Link «Deploy su RunPanel»**, c'è un pulsante per il README che apre il nuovo progetto di questo pannello con repository, branch e runtime già scritti (si parte da quelli del progetto e si possono cambiare). Chi lo apre deve avere un account sul pannello, e il link non crea niente: apre il wizard da controllare, vedi [Creare un progetto](deploy.md#creare-un-progetto). In un README pubblico rende noto l'indirizzo del pannello.

Accendere o spegnere i badge e rigenerarne l'indirizzo finisce nel registro attività; le richieste dei badge no, e non scrivono niente.

Il backup della configurazione del progetto porta con sé le impostazioni dei badge, mai il loro indirizzo. Un ripristino che li riaccende, su un progetto che li aveva tutti spenti, crea un indirizzo nuovo; se un badge è già acceso, l'indirizzo resta quello.

## Errori delle app

Le app mandano i loro errori al pannello con l'SDK di Sentry che usano già (Node, Python, il browser e gli altri SDK ufficiali), e il pannello li raggruppa nella scheda **Errori** del progetto, tra Log e Variabili. Niente servizi esterni: gli errori restano su questo server. La raccolta è spenta finché chi gestisce il progetto non preme **Attiva la raccolta**, e fino ad allora la scheda la vede solo lui.

- **Passa SENTRY_DSN all'app**, spento di serie: dal prossimo deploy o riavvio l'app riceve `SENTRY_DSN`, `SENTRY_RELEASE` (il commit, o l'id del deploy per un progetto da ZIP) e `SENTRY_ENVIRONMENT` (`production`, `staging` o `preview-<numero>`). Gli SDK di Node e Python le leggono da soli: basta `Sentry.init()`. Una `SENTRY_DSN` scritta nelle variabili del progetto o di un gruppo vince sempre, e la scheda lo dice. Per il browser si sceglie la variabile della build (`NEXT_PUBLIC_SENTRY_DSN`, `VITE_SENTRY_DSN`, `PUBLIC_SENTRY_DSN`), proposta dal framework: serve l'indirizzo pubblico del pannello in HTTPS (**Impostazioni › Generale**).
- Finché non arriva niente, la scheda mostra il codice da incollare per Node, Python e browser, e **Manda un errore di prova**, che passa per la stessa strada degli SDK.
- Gli errori uguali sono una riga sola: stesso tipo e stessi punti del codice dell'app, senza numeri di riga e senza gli hash dei bundle, oppure il `fingerprint` che sceglie l'app. Ogni riga dice dove succede (`checkout() · src/cart.ts`), quanti eventi in tutto e nelle ultime 24 ore, con una barra per ora, quando è comparso e l'ultima volta, e la versione. Filtri **Da guardare**, **Risolti**, **Ignorati**, **Tutti**, l'ambiente e la ricerca nel testo.
- Il dettaglio mostra il messaggio, le eccezioni concatenate, lo stack con i punti del codice dell'app e le righe di codice se l'SDK le manda, quello che è successo prima (gli ultimi 50 breadcrumb), la richiesta, l'utente (solo id e nome), i tag e «Comparso con il deploy abc1234». Si scorre tra gli eventi salvati.
- **Risolvi**, **Risolvi al prossimo deploy** (torna una regressione solo dopo un deploy riuscito), **Ignora** (conta senza avvisare) e **Riapri** li usa anche chi può solo avviare e fermare il progetto. **Crea un appunto** apre negli [Appunti](mcp.md#appunti) un appunto da sistemare, firmato da chi lo crea e pronto per l'assistente AI; **Elimina** toglie l'errore.
- Un errore nuovo e uno risolto che torna (**Regressione**) mandano una notifica, solo per la produzione e solo per gli errori veri, non per gli avvisi. Una raffica di errori diversi è un messaggio ogni 15 minuti, con quanti altri ne sono arrivati.
- Staging e anteprime mostrano gli errori della produzione, filtrati sul loro ambiente.

Prima di salvare, il pannello toglie cookie, corpo della richiesta, intestazioni di accesso, IP ed email, le variabili locali dello stack, i valori con nomi come password, token, secret, chiave o carta, le credenziali negli indirizzi, i token, le chiavi private, i numeri di carta e i valori delle variabili del progetto. Anche **Scarica JSON**, l'appunto e l'MCP leggono l'evento già ripulito.

In modalità esperto, o aprendo **Avanzate**: il DSN intero e la chiave, l'indirizzo usato dall'app (**Automatico** usa l'indirizzo pubblico se è in HTTPS, sennò la porta del pannello su questa macchina, raggiunta da un container come `host.docker.internal`), le origini da cui un browser può mandare oltre ai nomi del progetto, la conservazione (7, 30 o 90 giorni), **Nuova chiave**, che fa smettere subito quella vecchia, e **Svuota**.

**Tunnel sul nome dell'app**, spento di serie, sempre in **Avanzate**: ogni nome del progetto riceve in nginx l'indirizzo `/_runpanel/errors`, che passa gli errori al pannello su questa macchina senza cookie né password. Nell'app si aggiunge `tunnel: "/_runpanel/errors"` a `Sentry.init`: il browser manda gli errori allo stesso sito che sta guardando, quindi niente CORS, meno blocchi degli ad-blocker, e il pannello può restare privato, senza un indirizzo pubblico in HTTPS. Queste richieste non contano nelle statistiche del traffico e non svegliano un'app dormiente.

Limiti: 100 eventi al minuto per progetto, 600 per tutto il pannello, 1 MB per evento; oltre, l'SDK riceve un 429 e rallenta da solo, e la scheda dice quanti ne sono stati scartati. Si tengono 50 eventi per errore oltre al primo, 50 MB di eventi per progetto e 500 errori per ambiente: quando è pieno vanno via prima i risolti e gli ignorati più vecchi. Prestazioni, sessioni, replay, profili e log non si tengono, e l'SDK smette di mandarli. Le source map non ci sono ancora: un errore del browser mostra il codice minificato.

Le impostazioni finiscono nel registro attività e nel backup della configurazione del progetto, mai la chiave né gli errori raccolti. Con [più server](multi-server.md) ogni server riceve gli errori dei suoi progetti.
