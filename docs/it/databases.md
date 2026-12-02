[← RunPanel](../../README.it.md) · **Italiano** · [English](../en/databases.md)

---

# Database e servizi

Un *servizio* è un database gestito dal pannello: un container etichettato, con il proprio volume e le credenziali cifrate. Vive sul server su cui è stato creato (con [più server](multi-server.md), quello selezionato nella barra).

| Motore | Versioni offerte | Porta di default | Variabile di default |
|---|---|---|---|
| PostgreSQL | 18, 17, 16, 15, 14 | 5432 | `DATABASE_URL` |
| MySQL | 9, 8 | 3306 | `DATABASE_URL` |
| Redis | 8, 7, 6 | 6379 | `REDIS_URL` |
| MongoDB | 8.0, 7.0 | 27017 | `MONGODB_URL` |
| MariaDB | 11.8, 11.4, 10.11 | 3306 | `DATABASE_URL` |
| Valkey | 9, 8 | 6379 | `REDIS_URL` |

Le versioni sono le major supportate dall'immagine ufficiale; per MariaDB solo le versioni LTS, con la minor, perché il tag `11` segue l'ultima 11.x. La versione è salvata per servizio: quando l'elenco cambia, un servizio esistente non viene toccato.

Alla creazione il nome viene proposto dal progetto (`mio-sito-db`, `mio-sito-cache` per Redis e Valkey) e la porta è la prima libera sul server, già verificata; porta, utente, password e reti stanno in **Avanzate**. Utente e database sono `runpanel` e `runpanel_db`, con una password casuale; si possono cambiare. Redis e Valkey hanno solo una password. Vedere le credenziali richiede il livello Gestione sul servizio.

### MariaDB e Valkey

In **Database › Nuovo** stanno sotto **Altri motori**, chiuso di default e già aperto in modalità esperto.

- **MariaDB** è compatibile con MySQL: le app scritte per MySQL di solito funzionano senza modifiche. L'app riceve `DATABASE_URL` con lo schema `mysql://`, che i driver MySQL accettano. Console, Dati, Database interni e Backup funzionano come per MySQL, con i programmi `mariadb`, `mariadb-dump` e `mariadb-admin`. Il container si aggiorna da solo quando cambi versione (`MARIADB_AUTO_UPGRADE`).
- **Valkey** è compatibile con Redis ed è open source con licenza BSD. L'app riceve la stessa `REDIS_URL`; Console, Dati e Backup funzionano come per Redis, con `valkey-cli`.
- Il wizard del nuovo progetto propone MariaDB solo se il repository usa il driver `mariadb`, e Valkey solo se usa `iovalkey` o Valkey GLIDE.
- In un cluster ogni server crea i suoi database: un server con un pannello più vecchio non conosce i motori nuovi, e il form chiede di aggiornarlo.
- In modalità esperto la Panoramica del database mostra l'immagine e i programmi che il pannello usa dentro il container.

La porta viene pubblicata su tutte le interfacce. Per limitarla a certi indirizzi, già alla creazione o dopo, vedi [Accesso di rete](network.md).

## La pagina del database

Stesso header della pagina progetto (nome rinominabile sul posto, stato, Avvia/Riavvia/Ferma con conferma) e schede: **Panoramica** (stato, chi lo usa e quale variabile riceve), **Connessione**, **Console**, **Database interni**, **Backup**, **Impostazioni** (riavvio pianificato, cartelle montate, permessi ed eliminazione: **Sposta nel cestino**, oppure **Elimina subito per sempre** con il nome da scrivere; vedi [Il cestino](operations.md#il-cestino)).

## La console

Tre modalità: **Motore** (il client già autenticato: `psql`, `mysql`, `mariadb`, `redis-cli`, `valkey-cli`, `mongosh`), **Shell** dentro il container e **Log** del container in diretta.

- Motore e Shell richiedono il servizio acceso e il permesso del terminale sul servizio; a ogni apertura della pagina c'è un avviso da accettare, perché da lì si cancellano dati senza copia.
- Il Log mostra le ultime 200 righe, funziona anche a servizio fermo e non viene salvato.
- Una sessione per persona e per servizio, chiusa dopo 10 minuti di inattività.
- Non è un terminale completo: si manda una riga alla volta.

## I database dentro un servizio

Nella scheda **Database interni** un server ne ospita più d'uno: si creano e si eliminano, ognuno con la sua connection URL. L'elenco unisce quello che riporta il motore con quello che conosce il pannello, e segnala i database creati fuori dal pannello e quelli che il motore non ha più.

- Nomi in minuscolo, cifre e trattino basso, al massimo 63 caratteri.
- I database di sistema non si eliminano; quello principale se ne va solo eliminando il servizio. Un database Postgres con connessioni aperte viene rifiutato invece di essere chiuso a forza.
- Redis e Valkey non hanno database con nome: la pagina spiega come usare `/0`, `/1` e così via.

## Il collegamento a un progetto

Un servizio collegato a un progetto gli fornisce la propria connection URL in una variabile d'ambiente. Il collegamento si fa alla creazione o dopo, e si può staccare o spostare su un altro progetto. La variabile arriva all'app al deploy successivo e a ogni riavvio.

Un **interruttore** decide se iniettarla:

- **acceso**: il valore iniettato vince su una variabile con lo stesso nome definita a mano, e il log del deploy lo dice;
- **spento**: il progetto usa le proprie variabili.

Il nome della variabile si può cambiare. Se due servizi dello stesso progetto userebbero lo stesso nome, alla creazione il secondo prende `<NOME>_DATABASE_URL`; modificando un collegamento esistente, il pannello rifiuta e propone un nome libero.

**L'host dipende dal runtime del progetto:**

- un progetto **Docker** o **Compose** riceve il nome del container e la porta *interna* (`runpanel-svc-<slug>-<nome>:5432`), perché RunPanel aggancia l'app alla rete `runpanel-net-<slug>` a ogni deploy. Per Compose genera un file di override accanto ai dati del pannello, senza toccare il compose del repository; un servizio con `network_mode` non può essere agganciato e il log lo dice;
- un progetto **nativo** (sotto PM2) o un container su `network: host` riceve `localhost` e la porta pubblicata.

La pagina del servizio mostra la URL per ogni punto di vista e quale viene iniettata, la scheda **Variabili** del progetto mostra l'host che arriverà all'app, e il log del deploy stampa la URL con la password mascherata.

Un servizio può anche essere **autonomo**, senza progetto: non inietta niente.

**Eliminare il progetto non elimina i suoi servizi.** Restano autonomi, con container e dati, nella cartella del progetto. La finestra di eliminazione li elenca: ognuno va nel cestino a parte, scegliendo se quando si elimina per sempre se ne va anche il volume, oppure una spunta (spenta di default) li manda nel cestino con il progetto. **Rimuovi app** toglie solo l'app e lascia progetto e servizi.

**Un database nel cestino** si ferma e tiene container, volume, nome e porta per 7 giorni; intanto il suo progetto non riceve più la sua variabile dal prossimo avvio, come se fosse stato eliminato. Un database nuovo con lo stesso nome viene rifiutato con «C'è un database con questo nome nel cestino: ripristinalo o eliminalo per sempre». **Ripristina** lo riavvia se era acceso; se intanto un altro database del progetto ha preso la sua variabile, torna collegato senza, e l'esito lo dice. Vedi [Il cestino](operations.md#il-cestino).

## Cartelle condivise con l'host

Una cartella del container può comparire dove vuoi sull'host: configurazione, log, upload, la directory dati. Se ne possono aggiungere più d'una, ognuna attivabile e, se serve, in sola lettura. Vale per i servizi e per i progetti Docker, con la stessa interfaccia, e richiede il permesso **Accesso all'host**.

Un bind **sostituisce** la cartella del container. Per questo, la prima volta, il pannello **semina**: ferma il servizio, copia il contenuto attuale sull'host conservando proprietari e permessi, e ricrea il container. Per la **directory dati del motore** controlla anche, prima e dopo, che i database ci siano ancora. Se qualcosa va storto, torna da solo alla configurazione precedente; se il pannello si spegne a metà, al riavvio ricostruisce l'ultima configurazione funzionante.

- Se la cartella dell'host non è vuota il pannello si ferma e lo dice, con una casella per adottarne il contenuto senza copiarci sopra.
- Sono rifiutati: la directory dati in sola lettura, due bind sullo stesso percorso del container, la cartella dei dati del pannello o una che la contiene, e una copia senza almeno il 5% di spazio libero in più.
- Togliere il bind della directory dati va confermato: il motore tornerebbe al volume di prima, fermo a quando avevi aggiunto il bind.

## Rinominare un servizio

**Rinomina** cambia subito il nome mostrato ovunque: liste, notifiche, backup. Il **nome tecnico** scelto alla creazione non cambia mai, perché è nel nome del volume (per esempio `runpanel-pg-<slug>-<nome>`; `mysql`, `mariadb`, `redis`, `valkey` e `mongo` per gli altri motori; senza `<slug>` per un servizio autonomo) e Docker non rinomina i volumi.

Il **container** prende il nome nuovo al prossimo deploy del progetto collegato. Il database si riavvia per qualche secondo sugli stessi volumi, e il vecchio nome resta un alias sulla rete del progetto, così l'app ancora accesa continua a raggiungerlo. Se il nome nuovo è già di un altro container il rinomina viene saltato e il log lo spiega. Un servizio autonomo cambia solo il nome mostrato.
