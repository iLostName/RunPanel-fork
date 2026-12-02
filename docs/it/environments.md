[← RunPanel](../../README.it.md) · **Italiano** · [English](../en/environments.md)

---

# Staging e anteprime delle pull request

Un progetto da GitHub può avere degli **ambienti**: progetti fratelli che eseguono il suo codice da un altro branch. Lo **Staging** segue un branch suo, e ogni pull request aperta può avere la sua **anteprima**. Ogni ambiente è un progetto a tutti gli effetti — il suo container, la sua cartella, la sua porta, il suo indirizzo, le sue risorse — collegato alla produzione:

- **segue i permessi della produzione**: chi può gestire la produzione gestisce i suoi ambienti, e un permesso dato sull'ambiente stesso non conta ([Utenti e permessi](users.md));
- **eredita le variabili della produzione**, sotto le sue;
- **non riceve mai i database della produzione**, a meno di sceglierli esplicitamente; i loro **dati** li riceve solo con [Copia i dati da produzione](#copiare-i-dati-della-produzione), anonimizzati;
- **non cambia mai la produzione**: il codice passa dallo staging alla produzione solo con **Promuovi in produzione**.

La pagina del progetto mostra gli ambienti come un selettore in alto: **Produzione**, **Staging** e una voce per anteprima (**PR #12**), ognuna con il suo stato.

## Staging

### Crearlo

Dalla pagina della produzione, **Altro › Crea staging** (serve poter gestire la produzione, più i permessi **Creare progetti** e **Accesso all'host**, come per Duplica). In un solo passo il pannello crea `<nome> (staging)` con:

- lo stesso repository, tipo di app, contratto di deploy e risorse, e lo stesso accesso di rete, avvio automatico, riavvio pianificato e deploy automatico della produzione;
- un altro branch: `staging` o `develop`, quello che il repository ha (mai quello della produzione: due ambienti sullo stesso branch distribuirebbero ogni push due volte);
- una sua porta (la prima libera) e, quando si può proporre, un suo indirizzo: `negozio-staging.esempio.it` accanto a `negozio.esempio.it` sullo stesso dominio, oppure un indirizzo di prova sslip.io;
- un suo webhook, registrato se la produzione ha il deploy automatico.

Non vengono copiati: le cartelle montate (due container non devono scrivere nella stessa cartella dell'host), le attività pianificate, i database collegati.

### Variabili

Lo staging riceve le variabili e i gruppi condivisi della produzione, e **vince quello che imposti sullo staging**: le sue variabili, poi i gruppi che collega, sopra tutto ciò che eredita. **Variabili › Cosa riceve l'app** dice da dove arriva ognuna (*produzione «Negozio»*, *gruppo «smtp» di «Negozio»*).

Una variabile ereditata che legge un **database della produzione** (`${{ db.negozio.main.url }}`, direttamente o attraverso un gruppo) **non arriva**: la scheda Variabili la elenca con il motivo, e il deploy dello staging prosegue senza. Nemmeno i collegamenti ai database della produzione vengono ereditati. Per dare dati allo staging collegagli un database suo; per usare davvero quelli della produzione, spunta **Usa i database di produzione** quando lo crei (il dialog spiega cosa comporta) oppure scrivi il riferimento nelle variabili dello staging.

### Promuovi in produzione

Sulla pagina dello staging, **Promuovi in produzione** apre una conferma con:

- il commit che lo staging **esegue** (il suo deploy attivo, non l'ultimo commit del branch), con autore e data;
- le variabili che i due ambienti non hanno in comune, solo per nome: prima quelle che mancano in produzione — le più pericolose per un'app promossa — poi quelle con un valore diverso, poi quelle solo della produzione;
- come la produzione lo riceverà.

Confermando, quel commit esatto viene distribuito in produzione con il deploy della produzione: le sue impostazioni, le sue variabili, il ritorno automatico alla versione precedente e il deploy senza interruzioni. La produzione resta poi **ferma su quel commit** (*Fermo su …*), così il prossimo push sul suo branch non annulla la promozione; **Torna all'ultimo commit** la sblocca. Se lo staging è cambiato tra la conferma e il clic, la promozione viene rifiutata e il dialog lo rilegge.

### Eliminare

Eliminare lo staging (Impostazioni › Zona pericolosa) non tocca la produzione. La produzione non si può eliminare finché ha ambienti: il dialog li elenca e chiede di spuntare una casella per eliminarli insieme (`DELETE /api/projects/{id}?environments=delete`).

Eliminare porta nel [cestino](operations.md#il-cestino): la produzione ci va con il suo staging, nella stessa voce, e **Ripristina** li riporta insieme; uno staging già nel cestino da solo entra nella voce della produzione. Le anteprime invece si eliminano davvero, come prima, e tornano al prossimo push. Finché uno staging è nel cestino ne tiene il posto: per crearne uno nuovo va prima ripristinato o eliminato per sempre.

## Anteprime delle pull request

### Attivarle

**Impostazioni › Anteprime**, sulla produzione (serve poterla gestire, più **Creare progetti**, **GitHub** e **Accesso all'host**: le anteprime creano progetti da sole). Spente di default, e solo per un repository GitHub i cui eventi arrivano al pannello:

- con il **webhook**, il pannello lo riscrive per ricevere anche le pull request, e non le attiva se GitHub non lo accetta;
- con il **Controllo nuovi commit** chiede a GitHub le pull request aperte con lo stesso intervallo; serve un token GitHub collegato.

Impostazioni: quante anteprime possono essere accese insieme (3 di default), dopo quanti giorni senza attività si fermano (7), l'indirizzo, se scrivere lo stato del commit sulla pull request, e **Le anteprime dormono dopo 15 minuti senza visite**: si fermano e si risvegliano alla prima visita, come un'[app dormiente](domains.md#app-dormienti). È già spuntata quando accendi le anteprime per la prima volta; le configurazioni che c'erano restano come sono.

### Cosa succede

- **Una pull request aperta, riaperta o con un nuovo push** verso il branch della produzione: la sua anteprima viene creata o ridistribuita, ferma sul commit di testa della pull request, come `<nome> · PR #12`.
- **Indirizzo**: `pr-12.<dominio>` su un dominio del pannello con il record jolly (vedi [Domini](domains.md)), altrimenti un indirizzo di prova `pr-12-<progetto>.<ip>.sslip.io` (solo HTTP).
- **Variabili**: quelle dello staging se la produzione ne ha uno, altrimenti quelle della produzione, più le **Variabili delle anteprime** (nella stessa sezione), sopra tutto ciò che è ereditato. Mai i database della produzione, come sopra. Le Variabili delle anteprime hanno la loro **Cronologia**, come quelle di un progetto (vedi [Cronologia delle variabili](deploy.md#cronologia-delle-variabili)).
- **Chiusa o unita**: l'anteprima viene eliminata con i suoi container, le sue cartelle, il suo indirizzo e i suoi database.
- **Limiti**: oltre il massimo si ferma l'anteprima inattiva da più tempo, e l'elenco lo dice. Un'anteprima che dorme non conta nel massimo. Quella senza attività per i giorni impostati viene fermata da un controllo orario. Le anteprime girano su questo server accanto alla produzione: l'elenco mostra quante sono accese e quanta memoria e CPU usano in tutto.
- **Le pull request da un fork non partono mai da sole**: eseguirebbero codice di altri su questo server, con le variabili delle anteprime. L'elenco le mostra come **Da approvare**; **Approva** distribuisce esattamente il commit mostrato, e ogni nuovo push va approvato di nuovo.
- **Stato del commit** (facoltativo): `runpanel/preview` con l'indirizzo, in attesa durante il deploy, poi riuscito o non riuscito. Solo se il token salvato può scrivere lo stato dei commit ("Commit statuses: Read and write", o lo scope classico `repo:status`); altrimenti si salta e l'elenco dice perché.

La pagina del progetto elenca le anteprime sotto la **Panoramica** della produzione con numero, titolo, autore, commit, stato e indirizzo, e **Apri**, **Ridistribuisci**, **Ferma**, **Elimina**. Eliminare un'anteprima a mano non chiude la pull request: il suo prossimo push la ricrea. Spegnere le anteprime le elimina tutte.

## Copiare i dati della produzione

Sullo staging e su ogni anteprima, **Altro › Copia i dati da produzione** (o **Copia da produzione** nella scheda *Database collegati* della Panoramica) porta i dati veri di un database della produzione in un database dell'ambiente, con le **regole di anonimizzazione** applicate mentre passano: nello staging arrivano solo dati già cambiati. La produzione viene **solo letta**, mai scritta.

Serve poter gestire la produzione, la **console** sul suo database (si leggono i suoi dati) e poter gestire i database dell'ambiente (vengono sostituiti).

Quattro passi:

1. **Da dove a dove**: un database della produzione e uno dell'ambiente, dello stesso tipo e alla stessa versione o più nuova (un Redis va anche in un Valkey). La destinazione è sempre un database dell'ambiente: mai uno della produzione o senza progetto, e il pannello lo rifiuta anche via API. Se l'ambiente non ne ha uno, il dialog propone di crearlo con lo stesso motore e la stessa versione. Se l'app dello staging legge ancora il database della produzione con un riferimento nelle Variabili, il dialog lo dice: la copia non cambierebbe niente finché non lo togli.
2. **Regole**: tabella, colonna e cosa fare. **Email finta** (`u3f9a…@esempio.invalid`: nessuna email arriva a un cliente vero), **Nome finto** (da un elenco fisso), **Hash**, **Vuota**, **Valore fisso**, **Rimuovi righe** (tutte, o quelle dove una colonna è uguale o diversa da un testo). **Suggerisci** propone le colonne che sembrano personali: email, telefono, nome, cognome, indirizzo, IBAN, codice fiscale, IP, token, password. Le regole sono della produzione: valgono per lo staging e per tutte le anteprime.
3. **Anteprima**, che non scrive niente: quante righe tocca ogni regola, gli errori (una colonna che non c'è più, «Email finta» su un numero, «Vuota» su una colonna NOT NULL, «Nome finto» su una colonna unica), le chiavi esterne che si romperebbero rimuovendo righe, le colonne che sembrano personali e restano in chiaro — da confermare con **Va bene così** — e una stima: *Circa 1.8 GB, 4–6 minuti. Lo staging resta fermo durante la scrittura.*
4. **Conferma**: si scrive il nome dell'ambiente.

La Panoramica dell'ambiente segue la copia: **Leggo la produzione → Anonimizzo → Scrivo nello staging → Riavvio lo staging**, con **Annulla la copia**. Alla fine dice cosa hanno fatto le regole: *12.400 email sostituite, 380 righe rimosse.*

Come funziona:

- **Lo stesso valore diventa lo stesso finto** in ogni tabella e in ogni copia (un HMAC con una chiave della produzione): le relazioni reggono, e senza la chiave non si torna al valore vero. I valori vuoti (NULL) restano vuoti.
- **Una regola cambia una colonna intera**: un testo libero o un JSON che contiene dati personali non lo vede. Per questo l'anteprima elenca le colonne che sembrano personali e chiede conferma.
- **O tutto o niente**: se la copia non riesce o la annulli mentre scrive, il database dell'ambiente viene svuotato, mai lasciato a metà. Se la annulli prima, resta com'era; quando è già tutto scritto e controllato non c'è più niente da annullare. Anche un riavvio del pannello a metà scrittura lo svuota, e l'app dell'ambiente resta ferma. Finché la copia è in corso, i due database non si spostano su un altro progetto e non si eliminano.
- **Una copia alla volta** per server, mai durante un ripristino. Il limite è 10 GB, e servono libero sul disco circa il doppio della stima più 2 GB. I file temporanei sono leggibili solo dal pannello, e quello con i dati in chiaro si cancella appena letto.
- **MongoDB, Redis e Valkey si copiano così come sono**: le regole non valgono, e serve la casella **Copia senza anonimizzazione**. Per Redis e Valkey è sconsigliato: spesso contengono sessioni e token degli utenti. Redis e Valkey si leggono con `--rdb -`, senza mai far scrivere niente alla produzione: una versione che non lo conosce non si copia.
- **Chi vede cosa**: l'anteprima la apre chi gestisce l'ambiente; le righe che una condizione di «Rimuovi righe» trova, e gli esempi di valori, solo chi ha anche la console sul database della produzione, perché dicono cosa contiene.
- **PostgreSQL**: le chiavi esterne si controllano alla fine, quindi rimuovere righe a cui altre puntano blocca la copia già nell'anteprima. **MySQL e MariaDB** le copierebbero lo stesso: l'anteprima avvisa. MySQL e MariaDB non si mescolano tra loro.
- Le regole sono nella **configurazione del progetto** salvata dai backup: ripristinarla le rimette.

**Modalità esperto**: tre valori di esempio per regola, prima e dopo (solo a chi ha la console sul database della produzione), i comandi del dump, il log completo della copia (senza i valori), il limite in GB del server.

## Cosa non c'è ancora

- Gli ambienti sono di un solo livello: staging e anteprime della produzione, non ambienti di un ambiente.
- Lo staging serve una sorgente GitHub: un archivio ZIP non ha branch.
- Le anteprime sono per numero di pull request: un branch senza pull request non ne ha.

## API

`GET/POST /api/projects/{id}/environments`, `GET/POST /api/projects/{id}/promote`, `GET/POST /api/projects/{id}/data-copy`, `PUT /api/projects/{id}/data-copy/rules`, `POST /api/projects/{id}/data-copy/preview`, `GET/DELETE /api/projects/{id}/data-copy/{copyId}`, `GET/PUT /api/projects/{id}/previews`, `GET/PUT /api/projects/{id}/previews/env`, `GET/DELETE /api/projects/{id}/previews/env/history`, `GET /api/projects/{id}/previews/env/history/{versionId}`, `POST /api/projects/{id}/previews/env/history/{versionId}/restore`, `POST/DELETE /api/projects/{id}/previews/{previewId}`. I dettagli sono nel catalogo che legge un client MCP ([AI e MCP](mcp.md)).
