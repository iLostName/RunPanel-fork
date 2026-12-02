[← RunPanel](../../README.it.md) · **Italiano** · [English](../en/multi-server.md)

---

# Più server

Un RunPanel può gestire altri RunPanel. Ogni installazione resta completa e autonoma: progetti, database, backup e aggiornamenti girano lì, con il suo Docker e la sua cartella `data/`. Si condivide il pannello: gli account sono gli stessi ovunque, e da qualunque pannello si vedono e si comandano tutti i server collegati.

L'insieme dei server collegati è un **cluster**. Non serve niente di raggiungibile da internet: i server si parlano su una rete privata con richieste firmate. La rete deve essere cifrata (Tailscale o WireGuard lo sono già) oppure i server vanno messi dietro HTTPS: al collegamento e alla rotazione viaggia il segreto del cluster, e con gli account viaggiano il token GitHub e quello del bot Telegram.

## Collegare un server

1. Sul pannello esistente: **Impostazioni › Server collegati › Collega un server**. Il pannello genera un token valido un'ora e una volta sola, e mostra il proprio indirizzo (preso da **Impostazioni › Generale › Indirizzo pubblico**, o dalla richiesta). Il primo token crea anche il cluster.
2. Sul server nuovo: installa RunPanel come sempre e apri la sua porta. Nella pagina di primo avvio scegli **Collega a un RunPanel** invece di creare il proprietario, e inserisci il token di setup (stampato nel log, come sempre), l'indirizzo del pannello, il token di collegamento, un nome e l'indirizzo con cui il pannello raggiunge questo server.
3. Scegli il ruolo: **Pannello** se anche questo server deve mostrare l'interfaccia, **Solo nodo** se deve solo essere gestito.

Il server nuovo contatta il pannello, riceve il segreto del cluster e gli account, e da quel momento il pannello lo chiama. Compare subito in **Impostazioni › Server collegati** con stato, versione e ultimo contatto.

L'indirizzo del server nuovo è quello con cui lo raggiunge il **pannello**, non quello del tuo browser: con un tunnel SSH o `localhost` il collegamento riesce ma il server risulta irraggiungibile (il form lo segnala).

Si collega solo un'installazione al primo avvio, con una `data/` vuota. Un progetto già su un server si sposta su un altro con **Sposta su un altro server…**: vedi [Spostare un progetto](#spostare-un-progetto-su-un-altro-server).

## Ruoli

- **Pannello**: mostra l'interfaccia, accetta gli account del cluster e gestisce tutti i server, compreso collegarne e revocarne altri.
- **Nodo**: nessun accesso diretto. Chi apre la sua porta vede "Questo server è gestito da …" con i link ai pannelli.

Il ruolo si cambia da **Impostazioni › Server collegati** e vale per tutti. Un pannello che diventa nodo chiude le sessioni aperte.

## Tutti i server nel pannello

Il server di una pagina sta nel suo indirizzo (`?server=…`): un link a un progetto di or apre sempre or, chiunque lo apra. Il selettore in alto a destra (nel menu, su telefono) cambia quel parametro.

- **Liste di tutti i server.** **Panoramica**, **Progetti**, **Servizi**, **Backup**, **Monitor**, **Diagnostica**, **Sicurezza**, **Aggiornamenti** e **Cestino** mostrano tutti i server insieme, ogni riga con il nome del suo server; il filtro "Tutti i server" li restringe a uno. Un server che non risponde compare come "non raggiungibile" e non blocca la lista.
- **Panoramica.** Una scheda per server con CPU, memoria, disco, Docker, versione, progetti attivi e avvisi (disco quasi pieno, versione diversa, cose da sistemare, aggiornamento disponibile). Sotto, le cartelle, comuni a tutti i server, e poi quello che ogni server tiene fuori dalle cartelle. Le stesse schede sono in **Impostazioni › Server collegati**.
- **Cartelle.** Una cartella vale per tutti i server: contiene progetti e servizi di qualunque server, ognuno con il nome del suo. Si crea, si rinomina e si elimina da qualunque pannello; il server di un progetto ricorda dove è archiviato, quindi la scelta resta anche se il pannello cambia o si riavvia. Se un server non risponde, i suoi progetti restano nella loro cartella come **Non raggiungibile**, con gli ultimi dati visti da questo pannello e per questo account: non si aprono e non si spostano finché il server non torna. Eliminare una cartella riporta fuori il contenuto su ogni server; un server spento lo fa quando torna.
- **Azioni.** Avviare un servizio, eseguire un backup, scaricare un archivio, applicare una correzione della diagnostica o aggiornare un server partono sempre dal server della riga.
- **Creare.** Nuovo progetto, nuovo database e nuova pianificazione di backup chiedono su quale server.
- **Pagine di un server.** La pagina di un progetto o di un servizio, Avvio automatico, Pulizia Docker, Impostazioni e Registro attività riguardano un server alla volta: il nome del server compare nel percorso in alto. Un link a un progetto che sta su un altro server porta lì da solo.
- **Palette dei comandi** (Ctrl+K) cerca progetti e servizi su tutti i server, le **notifiche** inviate a un canale iniziano con il nome del server che le manda, e il banner degli aggiornamenti dice su quale server ce n'è uno.

I permessi sono quelli dell'account anche sull'altro server: chi può leggere un progetto lo legge ovunque esso stia.

Ogni server ha il suo [cestino](operations.md#il-cestino) e la sua pulizia: un progetto eliminato resta nel cestino del suo server, e si ripristina o si elimina per sempre da lì, anche attraverso questo pannello. L'eliminazione per sempre inoltrata a un altro server passa solo se parte da un browser: un server con una versione precedente del pannello non lo dice, e l'altro la rifiuta finché non viene aggiornato.

Restano del pannello che stai usando, qualunque server sia selezionato: **Accessi › Utenti**, il tuo account e le sessioni, il colore d'accento e la frequenza di aggiornamento delle pagine.

## Cosa si condivide

Utenti, permessi, accessi e cartelle sono replicati su tutti i server e si modificano da qualunque pannello. Ogni modifica viene spinta subito agli altri, nodi compresi, e un controllo al minuto ripara quello che non è arrivato (un server spento, per esempio). Se due server modificano lo stesso account o la stessa cartella, vince la modifica più recente; l'eliminazione di una cartella vince sempre, anche su una rinomina fatta dopo. Un account o una cartella cancellati lasciano una traccia per 30 giorni, perché una copia vecchia non li faccia tornare.

Si condividono anche gli account GitHub: ogni server clona con le stesse credenziali, e le cifra con la propria chiave. Un account collegato o scollegato su un server lo è su tutti; un server con una versione precedente del pannello riceve solo il token dell'account predefinito, come prima. I canali di notifica no: ogni server ha i suoi, da configurare con quel server selezionato (un bot Telegram configurato prima che esistessero i canali è stato copiato nell'elenco di ogni server con l'aggiornamento).

Restano di ogni server: le sessioni (si entra su ogni pannello separatamente), i link di invito (si aprono sul pannello che li ha generati), il registro attività, backup e destinazioni, registry, i gruppi di [variabili condivise](deploy.md#variabili-condivise) (un progetto usa quelli del suo server, e lì si risolvono i suoi riferimenti), indirizzo pubblico, intervallo del controllo periodico, impostazioni di aggiornamento, i canali di notifica e le notifiche della campanella, i dispositivi con le [notifiche push](notifications.md#sul-telefono-e-sul-computer) (ogni pannello manda le sue), il [bot Telegram con i comandi](notifications.md#il-bot-telegram-comandi-e-bottoni) e gli account collegati a lui (un bot diverso per ogni server), la [pagina di stato pubblica](operations.md#pagina-di-stato-pubblica), che però può mostrare progetti di tutti i server.

## Backup da un server all'altro

Un server collegato può tenere la copia fuori sede dei backup di un altro: sul server da proteggere aggiungi la destinazione **Server RunPanel collegato** e scegli l'altro. È fatta per due server che si fanno da copia a vicenda, senza un account esterno. Le copie viaggiano con le stesse richieste firmate del resto del cluster, in pezzi firmati da 8 MB, e il server che le riceve le tiene in `data/peer-backups`, una cartella per ogni server che le manda, separata dai suoi backup. Su ogni server, **Backup › Copie per altri server** mostra cosa tiene per gli altri e quanto spazio occupa; lì il proprietario dà un limite a ogni server, o ne rifiuta le copie, e da lì scarica un archivio per ricostruire un server perso. Un server spento o con una versione vecchia fa fallire solo la sua copia, dicendo perché. Vedi [Un altro server RunPanel](backups.md#un-altro-server-runpanel).

## Spostare un progetto su un altro server

Dalla pagina del progetto, **Altro › Sposta su un altro server…** lo porta su un altro server del cluster con il codice, i database, i volumi, le variabili e la loro cronologia, gli indirizzi, gli appunti, i badge, le impostazioni del sonno e degli errori. Il sito resta in manutenzione per qualche minuto. Il progetto arriva con **lo stesso id**, quindi gli stessi permessi e la stessa cartella; quello di partenza finisce nel [cestino](operations.md#il-cestino) per 7 giorni, come punto a cui tornare. Serve il permesso di eliminare il progetto, e sul server di arrivo quello di creare progetti (più **Accesso all'host** per un progetto nativo, da ZIP o con un dominio da aggiungere).

1. **Dove**: gli altri server del cluster.
2. **Controllo**: cosa va bene, cosa va confermato, cosa blocca. Per esempio lo spazio («Su «or» servono 3,4 GB: liberi 120 GB»), la porta o il nome interno già presi lì (il progetto ne prende altri), un gruppo di variabili che lì manca (bloccante: crealo prima), un database letto da un progetto che resta qui, una cartella dell'host montata (non viene copiata), un controllo dei cron che resta qui, un dominio su Cloudflare qui ma senza il suo token lì (il certificato arriva solo dopo il cambio del DNS; con la nuvola arancione blocca finché non aggiungi il token in **Domini** sul server di arrivo), come cambierà il DNS e quanto durerà la manutenzione, misurata con un pezzo di prova da 8 MB.
3. **Conferma**: il nome del progetto da scrivere e, se vuoi, una pianificazione di backup del server di arrivo in cui inserirlo.

Poi la pagina del progetto mostra i passi (Preparo «or» · Manutenzione accesa · Copia dei dati · Ripristino · Deploy · Controllo · DNS · Fine) e i minuti di manutenzione. In ordine:

- **Preparo**: sul server di arrivo il progetto con lo stesso id, le variabili (cifrate di nuovo con la sua chiave), i database avviati vuoti, i volumi vuoti, gli indirizzi non ancora serviti, le attività spente. Il sito è ancora acceso.
- **Manutenzione**: qui la pagina di manutenzione per tutti («Stiamo spostando il sito», anche per chi ha il link segreto), l'app ferma, avvio automatico, deploy automatico, riavvio pianificato e attività sospesi. Da qui conta il tempo di manutenzione.
- **Copia dei dati**: un backup del progetto e dei suoi database, cifrato con una password usata solo per questo, viaggia in pezzi firmati da 8 MB e resta qui come punto a cui tornare: compare in **Backup** come «Trasloco su «or»», fissato finché il progetto di partenza è nel cestino. Quando quella voce del cestino viene eliminata o ripristinata, o il trasloco annullato, non è più fissato ma non viene cancellato: come un backup fatto a mano, resta finché non lo elimini da lì.
- **Ripristino** e **Deploy**: il server di arrivo controlla l'archivio, ripristina dati, volumi e codice nei nuovi oggetti e distribuisce lo stesso commit che girava qui, senza aspettare la CI. Un'app ferma resta ferma, senza deploy; un'app dormiente riparte lì e torna a dormire da sola.
- **Controllo**: il nginx del server di arrivo deve rispondere per ogni nome prima che un visitatore ci venga mandato. Gli indirizzi sslip.io si rifanno con l'IP del server di arrivo.
- **DNS**: per un dominio sul tuo account Cloudflare il pannello cambia da sé il record A (e AAAA) con un TTL di un minuto, lasciando il proxy com'era. Altrimenti ti dice il record esatto: «Cambia il record A di shop.esempio.it da 203.0.113.7 a 198.51.100.9», e se il nome passa da un record jolly ti dice di aggiungerne uno solo per lui. Il controllo DNS si aggiorna da solo; **Ho cambiato il DNS** non aspetta oltre. Intanto chi ha ancora l'indirizzo vecchio vede la pagina di manutenzione.
- **Fine**: sul server di arrivo tornano avvio automatico, deploy automatico, riavvio pianificato, attività e manutenzione com'erano, il webhook di GitHub punta lì (senza un indirizzo pubblico il pannello controlla i commit da solo), e il progetto entra nella pianificazione scelta. Qui il progetto va nel cestino con «spostato su «or»».

**Annulla e riaccendi** c'è fino al cambio del DNS. Prima che il server di arrivo serva i nomi, lì si elimina davvero quello che era stato preparato (sono copie) e qui il sito torna com'era: manutenzione spenta, impostazioni rimesse, app riaccesa. Dopo, il record Cloudflare torna com'era (senza Cloudflare il pannello dice quale rimettere), e la copia sul server di arrivo si ferma e va nel suo cestino: i dati scritti lì dopo il cambio restano lì.

Un passo che non riesce viene riprovato; se non riesce ancora, prima del cambio il trasloco si annulla da solo, dopo si ferma e aspetta che tu decida. Un riavvio del pannello mette il trasloco **in pausa**, con una notifica: **Riprendi** riparte dal passo dov'era. Se era nella finestra di manutenzione e nessuno decide entro 10 minuti, torna indietro da solo: il sito è giù.

Mentre si sposta, il progetto si legge ma non si comanda: ogni modifica risponde «Il progetto si sta spostando», qui e sul server di arrivo, dove compare come «In arrivo da «pa»». Un trasloco alla volta per server; non parte durante un backup o un ripristino, e le pianificazioni di backup aspettano mentre il sito è in manutenzione.

Cosa resta qui, nel cestino con il progetto: lo storico dei deploy e i loro log, le metriche, l'uptime, il traffico, gli errori raccolti e il registro attività. I controlli dei cron restano su questo server senza progetto, così continuano ad avvisare: dalla pagina Cron si ricollegano a un altro progetto, oppure se ne crea uno nuovo sul server di arrivo, con il suo indirizzo. Restano di ogni server e vanno scelti o creati su quello di arrivo: destinazioni e pianificazioni di backup, registry, gruppi di variabili (per nome), canali di notifica, domini e token Cloudflare. Il badge del README ha un indirizzo nuovo, che la pagina del progetto ridà, e il DSN degli errori cambia numero solo se lì è già usato (`SENTRY_DSN` si aggiorna al primo avvio).

Ripristinare dal cestino la copia rimasta qui chiede una conferma in più: «Negozio gira già su «or»: ripristinarlo qui lo fa girare in due posti». Un link alla pagina del progetto su questo server porta a quello sul server nuovo. L'eliminazione per sempre della copia non tocca i permessi, che valgono per lo stesso id anche sull'altro server.

Per ora non si spostano progetti con staging o anteprime, e non c'è un ponte tra i due server mentre il DNS cambia: conviene abbassare il TTL dei record il giorno prima.

## Diagnostica

**Diagnostica**, accanto a ogni server in **Impostazioni › Server collegati**, lo interroga e confronta: raggiungibile, stesso segreto (la firma viene accettata), stesso cluster, versione, orologio e account allineati. Una versione diversa è evidenziata anche nell'elenco. L'orologio diventa rosso oltre i due minuti e mezzo di differenza; oltre i cinque le richieste vengono rifiutate, perché la firma scade.

Un nodo non ha un pannello suo: i suoi aggiornamenti si gestiscono da **Impostazioni › Aggiornamenti** del pannello, che elenca tutti i server. Per ognuno ci sono la versione, i commit in arrivo, **Controlla**, **Aggiorna** e la frequenza del controllo automatico (ogni 1, 6 o 24 ore), che il server esegue da sé e notifica su Telegram con il suo nome. **Controlla tutti** e **Aggiorna tutti** agiscono su ogni server insieme, con il pannello per ultimo. **Dettagli** apre commit e log in diretta di quel server. Un server che si aggiorna si riavvia da solo e per qualche secondo risulta irraggiungibile; il controllo non applica mai niente da solo.

## Revoca e segreto

**Revoca** scollega un server: viene avvisato (se risponde), rimosso ovunque e torna indipendente, con la copia degli account che aveva e i suoi progetti. Un pannello revocato tiene le sue sessioni; un nodo no.

Il server revocato conosce ancora il segreto, quindi la revoca propone di **rigenerare il segreto** (c'è anche un pulsante a parte, **Rigenera il segreto**). I server rimasti ricevono quello nuovo in una richiesta firmata con il vecchio, con un secondo tentativo per chi non risponde. Il vecchio resta valido dieci minuti: in quel tempo, a un server rimasto fuori si può dare il segreto con **Reinvia il segreto** (accanto al server, o nella sua diagnostica quando la firma viene rifiutata). Passati i dieci minuti non c'è più un segreto in comune: va revocato e reinstallato con una `data/` vuota.

## Sicurezza

- Ogni chiamata tra server porta una firma HMAC-SHA256 su metodo, percorso, corpo, utente e orario, con il segreto del cluster. Vale cinque minuti e **una volta sola**: una richiesta catturata non si può rigiocare né puntare su un'altra route.
- Il segreto è cifrato a riposo su ogni server e non compare nei log. Viaggia solo al collegamento e alla rotazione: per questo la rete tra i server va cifrata.
- Un nodo non risponde senza firma: la sua porta mostra solo la pagina "gestito da".
- L'ingresso nel cluster è limitato a 10 tentativi ogni 15 minuti, e il token vale una volta.

## Limiti

- Lo stato "invitato" di un utente non è replicato: su un altro pannello compare come "invito scaduto" finché non imposta la password.
- Le cartelle create prima di questa versione restano separate anche se hanno lo stesso nome su due server: compaiono entrambe, e per unirle si sposta il contenuto in una e si elimina l'altra. Lo stesso succede quando due pannelli creano o rinominano una cartella con lo stesso nome prima di essersi sincronizzati. Due cartelle omonime si distinguono dalle prime cifre dell'id, aggiunte al nome.
- Creare una cartella richiede un accesso a **tutto**: una cartella vale per tutto il pannello, e un accesso su di essa raggiunge quello che chiunque ci archivia.
- Chi ha accesso solo a singoli progetti vede una cartella per quello che contiene: un progetto di un altro server ci entra solo con un accesso alla cartella.
- Un server con una versione più vecchia non riceve le cartelle degli altri: i suoi progetti si spostano solo nelle sue finché non viene aggiornato.
