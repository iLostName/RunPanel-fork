[← RunPanel](../../README.it.md) · **Italiano** · [English](../en/domains.md)

---

# Domini

Ogni progetto con una porta può essere servito su un indirizzo in HTTPS: `app.esempio.it` invece di `203.0.113.7:3001`. Il pannello scrive i server block per l'**nginx** che hai già sulla macchina e chiede a **certbot** un certificato Let's Encrypt per ogni indirizzo; i blocchi scritti da te non vengono mai toccati.

## Cosa serve

- Linux, con nginx e certbot installati (per esempio `sudo apt install nginx certbot`).
- Un dominio tuo e, presso il suo provider DNS, un record per ogni indirizzo — oppure **un solo record wildcard**, `*.esempio.it` → l'indirizzo pubblico del server (`A`, più `AAAA` se ha IPv6), che copre in una volta tutti i sottodomini. Ogni indirizzo ha il suo certificato. Il dominio intero (`esempio.it`) vuole un record suo: la wildcard non lo copre. Non serve saperlo prima: quando aggiungi un indirizzo, il progetto mostra i record esatti da creare e li verifica.
- Le porte 80 e 443 che arrivano a nginx: sulla 80 Let's Encrypt verifica il nome, per il primo certificato e a ogni rinnovo. Per i domini su [Cloudflare](#domini-su-cloudflare) la verifica passa invece dal DNS.

## Preparare nginx

Una volta per server, dalla pagina **Domini** oppure direttamente dal dialog che aggiunge un indirizzo a un progetto, che mostra lo stesso passaggio (serve il permesso *Accesso all'host*):

- **Manca nginx**: il pannello lo dice e dà il comando per installarlo; poi premi **Li ho installati**.
- **Pannello che gira da root**: premi **Prepara nginx**.
- **Altrimenti**: i comandi da incollare in un terminale con sudo, poi **Ho eseguito i comandi**. I comandi sudo compaiono solo per questo passaggio, e solo quando il pannello non può farlo da sé.
- **Manca certbot**: gli indirizzi sono serviti solo in HTTP finché non lo installi.

La preparazione aggiunge un solo file alla configurazione di nginx, `/etc/nginx/conf.d/runpanel.conf`, che include `/var/lib/runpanel-proxy/sites/*.conf`. Quella cartella, il webroot di certbot e i certificati stanno in `/var/lib/runpanel-proxy`, dell'utente del pannello, così certbot gira senza root. Testare e ricaricare nginx è l'unica cosa che richiede root, e il pannello ci arriva in uno di tre modi:

| Come gira il pannello | Come ricarica nginx |
|---|---|
| da root | esegue da sé `nginx -t` e `nginx -s reload` |
| sotto systemd (anche con la unit di RunPanel) | scrive un file di richiesta; due path unit di root lanciano `/usr/local/sbin/runpanel-nginx`, che testa, ricarica e lascia l'esito in `/run/runpanel-proxy` |
| senza systemd | una regola sudo che consente solo `nginx -t` e `nginx -s reload` |

La strada systemd non è un giro inutile: la unit di RunPanel imposta `NoNewPrivileges=yes`, con cui sudo non può funzionare — ed è un'impostazione da tenere, perché impedisce anche a ogni progetto nativo sotto il pannello di usare sudo.

Cancellare `/etc/nginx/conf.d/runpanel.conf` e ricaricare spegne in un colpo tutti i nomi gestiti — anche il nome HTTPS del pannello, mentre il pannello resta sulla sua porta.

## Dare un indirizzo a un progetto

Nel progetto, **Impostazioni › Indirizzi › Aggiungi**:

1. Scegli il dominio — se non ce n'è ancora uno, lo aggiungi lì (`esempio.it`); compare anche nella pagina **Domini**.
2. Scegli **un sottodominio** (`app`, con l'anteprima `https://app.esempio.it`) oppure **il dominio intero**. Quello che si può sapere mentre scrivi viene detto subito: un indirizzo che il progetto ha già, l'indirizzo del pannello, un'etichetta che il DNS rifiuterebbe. Un nome che appartiene a un altro progetto lo segnala il server quando premi **Aggiungi**.
3. Per il dominio intero o per il suo `www`, spunta **Anche www.esempio.it, che rimanda qui** (o il contrario): vedi [www](#www).

Poi il dialog mostra quello che viene dopo, in ordine: il server (la preparazione di nginx, se manca ancora), **il record DNS da creare** — tipo, nome e valore con i bottoni per copiarli, dove il valore è l'indirizzo pubblico di questo server — e il certificato. Finché il record non è giusto viene ricontrollato ogni pochi secondi, quindi puoi tenerlo aperto accanto al pannello del provider DNS; quando il record punta qui il certificato viene richiesto, e dopo qualche secondo l'indirizzo risulta *HTTPS attivo*. Lo stesso dialog si apre da **Verifica**, accanto a ogni indirizzo che non è ancora a posto.

Il certificato viene chiesto **solo quando il record DNS punta qui**. Let's Encrypt concede pochi controlli falliti per nome e per ora, quindi una richiesta fatta mentre il record manca è una richiesta sprecata. Se chiudi il dialog il pannello continua a guardare da solo — ogni 2 minuti nella prima ora, ogni 10 nel primo giorno, poi ogni ora — e lo chiede appena il record è giusto. **Richiedi il certificato** lo chiede subito, qualunque cosa dica il controllo.

Accanto a ogni indirizzo c'è il suo stato, a parole: *HTTPS attivo*, *In attesa del DNS*, *Certificato in arrivo*, *Il certificato scade tra N giorni* (sotto i 14 giorni, cioè quando i rinnovi non riescono da tempo), *Certificato scaduto*, *Certificato non ottenuto* con cosa fare (manca il record, la porta 80 non è raggiungibile, ha risposto un altro server, troppi tentativi…). In modalità esperto compare anche il messaggio originale di Let's Encrypt.

I certificati li rinnova il pannello, che controlla due volte al giorno come fa certbot: il rinnovo avviene solo negli ultimi 30 giorni. Let's Encrypt non manda più email di scadenza, quindi **Email per Let's Encrypt** (in **Domini › Avanzate**) è facoltativa: è solo il contatto dell'account.

## La verifica del DNS

Il controllo chiede a **server DNS pubblici**, 1.1.1.1 e poi 8.8.8.8, con un resolver nuovo ogni volta: quello del server è spesso una cache, che continuerebbe a rispondere "questo nome non esiste" per minuti dopo che il record è stato creato. Dove la rete fa uscire il DNS solo dal proprio resolver, il controllo ripiega su quello del server, e in modalità esperto lo dice.

La risposta viene confrontata con **gli indirizzi pubblici di questo server**: quelli delle sue interfacce oppure — dietro NAT, e sui cloud che danno l'indirizzo pubblico con un NAT 1:1, come EC2 — l'IPv4 che si vede da fuori, chiesto a OpenDNS (`myip.opendns.com`, una query DNS, tenuta per cinque minuti). Cosa può dire:

| Cosa dice la pagina | Significato |
|---|---|
| *Punta a questo server* | ogni record A/AAAA punta a questo server (il record AAAA è facoltativo) |
| *Non ancora trovato* | il record non c'è ancora, o non si è ancora propagato |
| *Punta altrove* | un record punta a un'altra macchina, che viene nominata — per esempio un `AAAA` vecchio, che manda altrove anche Let's Encrypt, perché prova prima IPv6 |
| *Dietro Cloudflare* | gli indirizzi sono quelli del proxy di Cloudflare (nuvola arancione), che nasconde dove porta il nome: va bene per un dominio collegato a Cloudflare; altrimenti collegalo, o metti la nuvola grigia finché il certificato non arriva |
| *Da confermare* | il record risolve, ma l'indirizzo pubblico di questo server non è noto |
| *DNS non raggiungibile* | i resolver non hanno risposto, il che non dice nulla del record |

Quando gli indirizzi non coincidono con quelli che il server conosce di sé, il pannello li interroga uno per uno — sulla porta 80, con il nome, come fa Let's Encrypt — per un token a cui risponde solo questo nginx: se tornano tutti, il nome arriva davvero a questo server (un NAT, un indirizzo flottante) e l'indirizzo conta come giusto. Uno che non risponde, come un `AAAA` vecchio verso un altro server, lo lascia sbagliato; un indirizzo privato o di loopback non conta mai.

## www

Il dominio intero può avere anche il suo `www` (o `www` il dominio intero): un secondo indirizzo del progetto che **rimanda** al primo con un 301, mantenendo percorso e query, in un solo passaggio. Ha il suo certificato e il suo record DNS, quindi può arrivare dopo quello principale senza bloccarlo. Il progetto non lo mostra da lì: le regole di rete e la password valgono sull'indirizzo a cui rimanda. Rimuovendo l'indirizzo principale se ne va anche il suo gemello; il gemello da solo si toglie dal suo menu e si rimette dal menu dell'indirizzo principale.

## Domini su Cloudflare

Se il DNS di un dominio sta su Cloudflare, il pannello può chiedere i certificati tramite la sua API: funzionano anche con il record in proxy (nuvola arancione) e con la porta 80 chiusa.

1. Su Cloudflare, **My Profile › API Tokens › Create Token**, con i permessi **Zone · Zone · Read** e **Zone · DNS · Edit** sulle zone che vuoi usare.
2. In **Domini › Avanzate** incolla il token e premi **Collega**: il pannello lo prova elencando le zone, e lo rifiuta con il motivo di Cloudflare se non basta. Un token che Cloudflare smette di accettare viene segnalato fuori da Avanzate.
3. La pagina mostra i domini del tuo account: **Aggiungi** li porta fra i domini del pannello. Quelli già aggiunti la cui zona è attiva su Cloudflare prendono l'etichetta *Cloudflare*, e i nomi che aspettavano un certificato, o se l'erano visto rifiutare sulla porta 80, lo richiedono da soli.

Per un dominio su Cloudflare certbot fa la verifica DNS-01: un hook del pannello pubblica il record TXT `_acme-challenge` tramite l'API, aspetta che i nameserver di Cloudflare lo restituiscano e lo cancella a verifica finita. Il token è cifrato nello store del pannello e arriva a certbot solo nell'ambiente di ogni esecuzione: non finisce mai in un file né nelle impostazioni di rinnovo.

**Con la nuvola arancione.** In Cloudflare metti **SSL/TLS** su **Full (strict)**: con *Flexible* Cloudflare parla HTTP al server, che una volta in HTTPS lo rimanda su HTTPS, e la pagina gira in tondo. Dietro il proxy ogni connessione arriva da Cloudflare, quindi nei blocchi di questi domini nginx prende l'indirizzo del visitatore da `CF-Connecting-IP`, e solo dagli [indirizzi di Cloudflare](https://www.cloudflare.com/ips/): le regole d'accesso dei progetti continuano a valere, e chi aggira Cloudflare non può scegliersi l'indirizzo.

Se scolleghi Cloudflare, i certificati già emessi restano e al rinnovo i loro nomi tornano alla verifica sulla porta 80. Allo stesso modo, un dominio che entra o esce dall'account cambia verifica al primo rinnovo.

## Come un nome arriva all'app

nginx inoltra alla porta su cui l'app ascolta davvero, in loopback, passando `Host`, `X-Forwarded-For`, `X-Forwarded-Proto` e i WebSocket, con un limite di 100 MB per richiesta. Se cambi la porta del progetto o le sue regole d'accesso il blocco si riscrive da solo; mettendo il progetto nel [cestino](operations.md#il-cestino) i suoi nomi si liberano subito (al ripristino tornano quelli ancora liberi), e i loro certificati se ne vanno quando si elimina per sempre.

**Progetti limitati.** Un indirizzo segue le [regole di rete](network.md) del progetto: nginx consente gli stessi indirizzi IP (e questa macchina) e rifiuta gli altri. Per esporre un progetto **solo** in HTTPS, limita la sua porta con la lista vuota ("solo questa macchina") e spunta **Raggiungibile da tutti tramite l'indirizzo**: la porta resta chiusa all'esterno, l'indirizzo è aperto.

**Password.** Spunta **Chiedi una password** sotto un indirizzo e scegli utente e password (almeno 8 caratteri): nginx li chiede (`auth_basic`) prima che qualsiasi richiesta arrivi all'app, che non li vede mai. Il pannello tiene solo l'hash (SHA-512 crypt), quindi una password dimenticata si sostituisce, non si recupera. Vale solo per l'indirizzo — la porta non cambia — e con una lista di IP devono passare entrambi. Finché non arriva il certificato l'indirizzo è servito in HTTP e la password viaggia in chiaro.

Gli indirizzi su cui risponde un progetto compaiono anche sotto il suo titolo, così si apre con un clic senza passare dalle Impostazioni; un lucchetto segna quelli protetti da password.

## Deploy senza interruzioni

Un progetto Docker con il [deploy senza interruzioni](deploy.md#deploy-senza-interruzioni) acceso non viene inoltrato alla sua porta: il suo container è pubblicato su `127.0.0.1` su una porta che il pannello sceglie a ogni deploy (21000–21999), e il `proxy_pass` del blocco punta lì. A ogni deploy la nuova versione parte su una porta nuova e, quando risponde, il pannello sposta nginx con una modifica a parte, non con un'applicazione normale:

- copia i blocchi che nginx sta usando e cambia **solo** la porta di `proxy_pass` dei nomi del progetto — ogni altra riga e ogni altro nome restano identici, qualunque altra modifica sia in attesa;
- il nuovo insieme passa da `nginx -t` e da un ricaricamento, come ogni applicazione (le unit systemd, sudo, o direttamente da root). Se nginx lo rifiuta torna l'insieme di prima, non si ricarica niente e la vecchia versione continua a servire: nessun nome viene messo da parte, come farebbe invece un'applicazione normale con un blocco rifiutato;
- la nuova porta viene scritta nello store nello stesso passo, dentro la coda delle applicazioni, così un'applicazione che arriva subito dopo scrive lo stesso upstream e non quello vecchio;
- il vecchio container resta acceso per l'attesa: i vecchi worker di nginx finiscono le richieste che avevano, poi viene fermato.

Dopo un riavvio del pannello a metà deploy, prima si sistemano i container e poi nginx viene riapplicato dallo store, che a quel punto indica la porta dell'unico container rimasto.

## Pagina di manutenzione

Quando l'app non risponde — ferma, in errore, che si riavvia durante un deploy, o bloccata — chi apre uno dei suoi indirizzi vede una pagina di manutenzione invece del «502 Bad Gateway» di nginx. È accesa di serie per ogni progetto con un indirizzo, con un aspetto e dei testi già pronti; si cambia da **Impostazioni › Manutenzione**, con un'anteprima dal vivo su computer e telefono, chiara e scura.

- **Aspetto**: otto temi, i tre colori (sfondo, testo, colore principale) e una versione scura per chi ha il dispositivo sul tema scuro, cinque sfondi (aurora animata, sfumato, tinta unita, puntini, griglia), quattro caratteri, dieci illustrazioni animate o nessuna, un logo e il contenuto su una scheda in rilievo. Il pannello avvisa quando un testo si legge male sul suo sfondo.
- **Testi**: titolo, messaggio, fino a tre pulsanti (un indirizzo web, un'email o un telefono: il link lo compone il pannello, e la pagina di stato pubblica si aggiunge con un clic quando elenca il progetto) e una riga in fondo. Lasciati vuoti valgono quelli pronti; la lingua è italiano, inglese o automatica, che sceglie in base al browser di chi visita.
- **Quando il sito torna**: la pagina controlla da sola, ogni 10–60 secondi con un po' di scarto casuale, se l'app risponde di nuovo, e allora si ricarica. Il controllo si ferma mentre la scheda non è in vista.
- **Per esperti**: CSS aggiuntivo sopra il modello, oppure una pagina HTML tutta tua, servita esattamente come la scrivi (si parte dal modello attuale).

La pagina è un unico file — stile, illustrazione, logo e script dentro — scritto accanto al blocco di ogni nome e cambiato insieme a lui, perché un sito che non risponde non può servire nient'altro. Non carica caratteri, immagini o script da nessuna parte e non dice niente del progetto che tu non abbia scritto: non il nome nel pannello, non la porta, non il server.

**Come la serve nginx.** Nel `location /` di ogni nome c'è `error_page 502 503 504 =503`: solo gli errori di nginx stesso — connessione rifiutata, tempo scaduto, risposta interrotta — diventano la pagina. Le pagine di errore che manda l'app passano com'erano. La risposta è `503` con `Retry-After: 120` e `Cache-Control: no-store`, così i motori di ricerca capiscono che è temporanea e non tolgono il sito dai risultati, e nessun browser o CDN la tiene in cache. Vale anche per un `POST` o un `PUT`, che ricevono la pagina invece di un errore. La pagina sta in una `location` interna: aprirne il percorso dall'esterno dà `404`.

**Modalità manutenzione.** **Metti in manutenzione** chiude il sito a tutti i visitatori anche con l'app accesa — per una migrazione, un aggiornamento dei dati — con una nota facoltativa e un rientro previsto, che la pagina mostra nel fuso di chi la visita con il tempo che manca. L'app non viene fermata. Per vedere il sito vero nel frattempo c'è un **link segreto** per ogni indirizzo: chi lo apre riceve un cookie (`HttpOnly`, una settimana) che nginx confronta e lascia passare; **Nuovo link** invalida quelli dati prima. La lista di IP e la password dell'indirizzo restano valide anche durante la manutenzione: chi non è nella lista riceve `403` e la pagina non la vede, e la password viene chiesta prima. Avviarla e terminarla richiede il permesso di avviare e fermare il progetto, il link segreto lo vede chi ha quel permesso; l'aspetto della pagina lo cambia chi gestisce le impostazioni. Finché è attiva, il titolo del progetto mostra **In manutenzione**. Ogni modifica arriva su nginx prima della risposta (verificata con `nginx -t`), e il registro attività segna l'inizio, la fine e i cambi di link.

Spenta, chi visita un'app ferma torna a vedere l'errore di nginx; la modalità manutenzione mostra comunque la pagina. Lo staging, le anteprime e i progetti duplicati partono con l'aspetto e i testi del progetto da cui nascono, mai con la sua manutenzione in corso. La pagina va nei backup della configurazione del progetto.

La pagina esiste solo sugli indirizzi serviti da nginx: chi apre l'app direttamente dalla sua porta (`http://IP:porta`) vede l'errore del browser, come prima.

## Statistiche del traffico

Quante persone visitano i tuoi indirizzi, quali pagine aprono, da dove arrivano, quanti errori ricevono e quanto risponde l'app. I numeri vengono dal log di nginx: **niente cookie e niente script nei tuoi siti**, e nessun indirizzo IP finisce nel database.

**Si accendono per server**, da **Domini › Statistiche del traffico › Conta le visite dei tuoi indirizzi** (serve il permesso *Accesso all'host*). Sono spente di default, anche sui server che si aggiornano: spente, i blocchi di nginx restano identici a prima. Accese, ogni indirizzo che serve un'app scrive un log suo e il pannello lo legge ogni 15 secondi: una visita compare nella scheda entro mezzo minuto. Il cambio arriva su nginx prima della risposta, verificato con `nginx -t`, e finisce nel registro attività.

**La scheda Traffico** di ogni progetto con una porta, accanto a Panoramica, mostra le ultime 24 ore, 7 giorni o 30 giorni: visitatori, pagine viste, la percentuale di errori, il grafico delle richieste con gli errori, le pagine più viste e i siti da cui arrivano le persone (solo il nome del sito). La Panoramica la riassume in una riga, e ogni indirizzo nella pagina Domini dice quante richieste ha avuto in 24 ore. In modalità esperto ci sono anche le richieste per classe (2xx, 3xx, 4xx, 5xx), i tempi di risposta dell'app (p50 e p95) con il loro grafico, i dati inviati, la quota di bot, una tabella per indirizzo, le richieste servite dalla pagina di manutenzione e lo stato della lettura dei log.

**Come si conta.**

- Una **pagina vista** è una `GET` a cui l'app risponde con HTML e un codice 2xx, da una persona. I file (`.js`, `.css`, immagini…) non sono pagine.
- I **bot** sono riconosciuti dallo user agent: motori di ricerca, anteprime dei link, strumenti SEO, scanner. curl, python-requests e gli altri client delle API contano come persone: sono il modo in cui un'API si usa.
- I **visitatori** sono stimati (±2%) e contati giorno per giorno: la stessa persona in due giorni conta due volte. Per contarli il pannello fa un hash di indirizzo e browser con un sale che cambia a mezzanotte (nel fuso del pannello) e tiene solo uno sketch HyperLogLog del giorno, che a fine giornata diventa un numero.
- Gli **errori** sono le risposte 5xx dell'app. Le risposte della pagina di manutenzione non sono né errori né visite: si vedono a parte.
- I percorsi delle pagine perdono la query string, e i pezzi che sembrano id, token, uuid o email diventano `:id`, `:token`, `:email`: `/ordini/1234` e `/ordini/1235` sono una riga sola, e un link segreto non viene mai scritto.
- Non contano la verifica di Let's Encrypt, la verifica del percorso del pannello e gli altri percorsi del pannello (`/.well-known/runpanel-…`, `/_runpanel/`).
- Contano solo le visite che passano dagli indirizzi, non quelle da `IP:porta`. Dietro la cache di Cloudflare arrivano solo le richieste che la cache non serve, e la scheda lo dice. Una WebSocket conta quando si chiude.

**Cosa resta sul server.** Nel database solo numeri: per 5 minuti (48 ore), per ora (35 giorni), per giorno (400 giorni), più le pagine e i siti più frequenti di ogni giorno (35 giorni). Il log grezzo di nginx, con l'IP intero, sta in `/var/lib/runpanel-proxy/logs`, una cartella che leggono solo il pannello e root, e ci resta al massimo 24–48 ore: il pannello lo ruota da solo quando passa 64 MB o un giorno, con un solo ricaricamento di nginx all'ora al massimo. Se un logrotate tuo li rinomina o li copia e tronca, il pannello se ne accorge e non perde né conta due volte una riga. Spegnendo le statistiche, i numeri restano e i log grezzi vengono letti fino in fondo e poi cancellati.

**fail2ban e il log di nginx.** Un indirizzo con il suo log non scrive più in `/var/log/nginx/access.log`. Se fail2ban o un altro strumento lo leggono, accendi **Scrivi anche nel log di nginx** (modalità esperto, nella stessa sezione).

**Se nginx rifiuta i log** — per esempio con SELinux attivo, che può negare a nginx la cartella dei log — il pannello spegne da solo le statistiche, rimette la configurazione di prima e la pagina Domini dice perché. Servono nginx 1.11.8 o più recente, per i log in JSON. Ogni lettura legge al massimo 4 MB per log; un log rimasto indietro di oltre 512 MB (un pannello spento per giorni) si legge dagli ultimi 64 MB, e il salto si vede nello stato della lettura e in **Diagnostica**.

**Più server.** Ogni server legge il suo nginx e tiene i suoi numeri; la scheda chiede al server del progetto, come il resto della pagina. Non si sommano i numeri di server diversi.

## App dormienti

Un progetto può addormentarsi dopo qualche minuto senza visite: l'app si ferma e restituisce al server memoria e CPU. La prima visita la sveglia: chi apre il sito vede la pagina di manutenzione con «Sto svegliando l'app…», e la pagina si ricarica da sola appena l'app risponde. Spento di default, si accende per progetto da **Impostazioni › Risorse › Mettila a dormire quando nessuno la usa**, scegliendo dopo quanti minuti: 5, 15, 30 (di default), 60, 120 o 240. Sotto, il pannello dice quanto ha impiegato l'ultimo risveglio.

**Cosa serve.** Un indirizzo servito da nginx, perché solo una visita a un indirizzo può svegliarla; le [statistiche del traffico](#statistiche-del-traffico) accese sul server, che dicono quando è arrivata l'ultima visita; nginx pronto. Un sito statico consuma pochissimo e non ne ha bisogno. Quando manca qualcosa l'interruttore resta spento e dice perché, con **Attiva le statistiche** per chi ha il permesso *Accesso all'host*.

**Quando si addormenta.** Il pannello guarda ogni minuto e la addormenta solo se:

- nessuna persona l'ha visitata per i minuti scelti — i bot e i motori di ricerca non contano — e da allora non c'è stato un deploy, un avvio o un risveglio;
- non c'è una connessione aperta verso l'app: una WebSocket, uno stream o un download lungo la tengono sveglia;
- non è in corso un deploy o un'altra operazione sul progetto, un'attività pianificata o una manutenzione programmata;
- la lettura dei log è aggiornata. Senza dati freschi non dorme mai: se il pannello non ha ancora letto le ultime visite, aspetta il giro dopo.

Addormentata, l'app è **Dormiente** (con la luna) nell'intestazione, negli elenchi, nella Panoramica e nel Monitor; la Panoramica offre **Sveglia ora**. Per l'API resta `stopped`, con in più `asleepSince`: nessun client si rompe.

**Quando si sveglia.** Se nginx non trova l'app, passa la richiesta al pannello su questa macchina, da una `location` interna che ripete la lista di IP e la password dell'indirizzo e non porta al pannello né i cookie dell'app né la password. Il pannello rimette su l'ultimo deploy riuscito, come **Avvia**, e aspetta che risponda al controllo di salute, al massimo due minuti:

- un browser riceve subito la pagina di risveglio, `503` con `Retry-After: 5`, nel design della tua pagina di manutenzione. La pagina controlla ogni 3 secondi, anche se nel design il controllo è spento, e si ricarica quando l'app risponde. Una pagina HTML tutta tua viene sostituita dal modello, con i tuoi colori e il tuo logo, perché potrebbe non ricaricarsi mai;
- un'API o un webhook aspettano fino a 25 secondi e ricevono un `307` verso lo stesso indirizzo, che il client ripete con lo stesso metodo e lo stesso corpo; se l'app non è ancora pronta, `503` con `Retry-After: 10`.

Se il risveglio non riesce, l'app torna a dormire e il pannello riprova alla visita successiva, dopo 1, 5, 15 e poi 30 minuti; intanto chi visita vede la pagina di manutenzione. Arriva una sola notifica **Un'app dormiente non si è svegliata**, e una quando torna a svegliarsi. Le visite possono svegliarla al massimo 12 volte l'ora. Con il pannello spento non si sveglia: si vede la pagina di manutenzione.

**Da sapere.**

- Con Compose si fermano tutti i container dello stack, anche i worker. I database creati dal pannello restano accesi.
- Chi apre l'app da `IP:porta` non la sveglia: lo fanno solo gli indirizzi.
- Se l'app fa lavori al suo interno (cron, code), mentre dorme non li fa. Usa le [attività pianificate](automation.md#attività-pianificate): un'app in container la svegliano loro prima di partire, e lo scrivono nel log dell'esecuzione.
- Un webhook che arriva mentre dorme può fallire la prima volta: chi lo manda di solito riprova.
- Per un sito che vive dei motori di ricerca il sonno non è consigliato. Un `503` breve con `Retry-After` non toglie le pagine dall'indice, ma la prima visita di un crawler aspetta.

**Il resto del pannello.** Il controllo di uptime non la interroga mentre dorme, e il tempo di sonno non conta nell'uptime. La pagina di stato pubblica la mostra **Operativo**. Il riavvio programmato la salta. Dopo un riavvio del server resta addormentata, e l'avvio automatico lo dice: «Dormiente: si sveglia alla prima richiesta». Un deploy la sveglia. **Ferma** è uno stop vero: dopo, nessuna visita la sveglia. Un duplicato o uno staging non eredita il sonno; le anteprime dormono come dice **Impostazioni › Anteprime** della produzione (vedi [Anteprime](environments.md#anteprime-delle-pull-request)). Con più server ogni server addormenta e sveglia i suoi progetti; un server con una versione precedente li mostra come **Fermo**.

In modalità esperto la sezione mostra le connessioni aperte adesso, l'ultima visita, fra quanto si addormenterà, quante volte si è svegliata oggi, e i pulsanti **Addormenta ora** e **Sveglia ora**. Il registro attività segna il cambio dell'interruttore e i pulsanti; i sonni e i risvegli automatici no, che lo riempirebbero.

Via API: `GET`, `PUT` e `POST /api/projects/{id}/sleep` (dettagli nel catalogo di [AI e MCP](mcp.md)); `control_project` con `start` sveglia un'app dormiente.

## Il pannello stesso in HTTPS

Il pannello può aprirsi da un tuo nome, con il lucchetto — `https://pannello.esempio.it` invece di `http://203.0.113.7:3000` — con gli stessi nginx e certbot. Solo il proprietario, da **Impostazioni › Pannello › Metti il pannello su HTTPS**:

1. Con nginx e certbot pronti (la sezione mostra lo stesso passaggio di preparazione della pagina **Domini**), scegli un nome: una parola sotto uno dei domini del pannello, oppure un nome scritto per intero, per un dominio gestito altrove.
2. Il record DNS da creare viene mostrato e verificato dal vivo, come per l'indirizzo di un progetto; il certificato si chiede appena il record porta qui.
3. Con il certificato il nome viene provato due volte. Dal server: a nginx su questa macchina si chiede il nome in TLS, il certificato deve essere valido per quel nome, deve rispondere il blocco del pannello e dietro deve esserci il pannello. Dal tuo browser: deve raggiungere `https://<nome>` e trovarci il token di questo server — DNS, firewall sulla 443 e certificato, come li vede la tua rete.
4. Solo allora il pannello propone di farne il suo **indirizzo pubblico** (**Impostazioni › Pannello › Indirizzo pubblico**): i webhook GitHub collegati da lì in poi, i link nelle notifiche, l'indirizzo dato a un server che entra nel cluster.

**Non si toglie niente.** Il pannello continua ad ascoltare sulla sua porta e l'indirizzo che usi adesso continua a funzionare: il nome è un ingresso in più. I webhook già registrati su GitHub restano sul vecchio indirizzo finché non premi **Riallinea** nella sezione Webhook di ogni progetto. **Disattiva** toglie il blocco, poi il certificato, e — se il nome era l'indirizzo pubblico — rimette quello che l'impostazione conteneva prima. Se lo disattivi dal nome stesso, la pagina mostra dove il pannello resta raggiungibile: la sua porta, sugli indirizzi pubblici del server.

**Cosa fa il blocco.** La porta 80 risponde a Let's Encrypt e alla verifica del percorso e, prima del certificato, a chiunque altro dice che sta arrivando: sul nome il pannello non è mai servito in HTTP in chiaro. La 443 inoltra alla porta del pannello in loopback con il buffering spento nei due sensi (gli eventi dal vivo della pagina del progetto, un upload che passa direttamente), un'ora tra una lettura e l'altra, i WebSocket e nessun limite di dimensione di nginx: ogni route del pannello ha già il suo. Risponde solo per il suo nome (`421` per qualsiasi altro), così se diventa il server di default di nginx non consegna il pannello a ogni nome che arriva alla macchina. Il pannello deve rispondere su `127.0.0.1:<porta>`, e non sulla 80 o sulla 443: altrimenti lo dice prima di scrivere qualsiasi cosa.

**Header inoltrati.** nginx imposta `Host`, `X-Forwarded-Proto`, `X-Forwarded-Host` e `X-Forwarded-For` sostituendo quelli mandati dal visitatore — `X-Forwarded-For` è l'indirizzo di chi si collega, non aggiunto in coda — quindi passando dal nome nessuno può dare al pannello valori scelti da lui. Il pannello li usa come dietro qualsiasi proxy: `Origin` confrontato con `Host` o `X-Forwarded-Host` per il controllo dell'origine, `Origin` (o `X-Forwarded-Proto`) per il flag `Secure` del cookie di sessione, ed entrambi decidono solo della richiesta che li porta. `X-Forwarded-For`, l'indirizzo del visitatore per il limite di accessi per indirizzo, viene letto solo con `RUNPANEL_TRUSTED_PROXY_HOPS=1` (vedi [Configurazione](configuration.md#metterlo-su-internet)): lascialo a `0` finché la porta del pannello è raggiungibile da fuori, perché lì l'header lo scrive il client, e mettilo a `1` quando alla porta arriva solo nginx.

**HSTS.** L'header del pannello (due anni, `includeSubDomains`) non viene passato: su un nome come `esempio.it` obbligherebbe all'HTTPS ogni progetto del dominio, compresi quelli che aspettano ancora il certificato. nginx manda il suo, senza `includeSubDomains`, e solo quando il nome è l'indirizzo pubblico: un giorno per la prima settimana, due anni dopo (il passaggio avviene pochi minuti dopo la fine della settimana). Provare il nome non manda niente, e un nome disattivato nella prima settimana i browser lo dimenticano entro un giorno. Finché vale, i browser che hanno aperto il nome usano solo HTTPS per quel nome, su qualsiasi porta: `http://pannello.esempio.it:3000` non si apre più da quei browser; l'IP del server sì. Se l'indirizzo pubblico viene cambiato a mano, nginx si adegua entro due minuti.

**Lo stesso nome in http.** I browser tengono un solo gruppo di cookie per nome, qualunque sia la porta, e rifiutano un cookie in http che ne sostituirebbe uno sicuro. Dopo un accesso su `https://pannello.esempio.it`, quel browser non riesce ad accedere da `http://pannello.esempio.it:3000` finché non esce dall'indirizzo HTTPS o quella sessione scade (7 giorni). La sezione lo avvisa quando vede il pannello usato così; l'indirizzo IP non ne risente.

**Più server.** Ogni server ha il suo nome, impostato dalle sue impostazioni (lo scegli con il selettore dei server). Gli altri server continuano a raggiungerlo all'indirizzo con cui è stato collegato: il nome non lo cambia. Se quell'indirizzo è proprio il nome — chi si collega dopo che il nome è diventato l'indirizzo pubblico riceve quello — disattivarlo taglia fuori gli altri finché l'indirizzo non viene cambiato, e **Disattiva** lo dice prima.

## Un indirizzo di prova senza dominio

Un progetto che non ha ancora indirizzi ne può avere uno subito, da **Impostazioni › Indirizzi › Non ho un dominio: indirizzo di prova**: `app.203-0-113-7.sslip.io`. [sslip.io](https://sslip.io) risponde a ogni nome di questo tipo con l'indirizzo scritto dentro, quindi non c'è nessun record DNS da creare.

È servito **solo in HTTP**, e la finestra lo dice prima di crearlo:

- sslip.io — e nip.io, gestito dalle stesse persone — non è nella Public Suffix List, quindi Let's Encrypt conta ogni certificato di ogni suo nome su un unico limite settimanale condiviso con chiunque lo usi. Il servizio se l'è fatto alzare a mano, fino a 250.000, e nel 2026 si è esaurito comunque pochi giorni dopo un aumento. Un certificato che può arrivare o no non è una promessa che il pannello fa: non ne chiede nessuno, per nessun nome sotto quei servizi.
- Il nome mostra l'IP del server, alle ricerche DNS del nome rispondono i server di sslip.io, e tutto dipende da un servizio gratuito gestito da volontari: se sslip.io smette di rispondere, l'indirizzo smette di funzionare. Un certificato avrebbe anche pubblicato il nome nei registri pubblici di Certificate Transparency, dove gli scanner trovano i siti nuovi in pochi minuti.

Per qualsiasi cosa vera, dai al progetto un dominio suo. Un indirizzo di prova si rimuove come gli altri; se l'IP del server cambia continua a puntare al vecchio, quindi rimuovilo e creane uno nuovo. Il dominio del server (`203-0-113-7.sslip.io`) compare nella pagina **Domini**, senza record da creare. Un nome sotto sslip.io che aveva già il suo certificato prima di questa versione lo tiene e continua a rinnovarlo — un rinnovo non conta su quel limite — ma non se ne chiedono di nuovi.

## Indirizzi dello staging e delle anteprime

Allo staging viene proposto un indirizzo accanto a quello della produzione sullo stesso dominio — `negozio-staging.esempio.it` vicino a `negozio.esempio.it` — che il record wildcard copre già. Le anteprime delle pull request si chiamano `pr-<numero>.<dominio>` sul dominio scelto in **Impostazioni › Anteprime**, sempre sotto il suo record wildcard, oppure ricevono un indirizzo di prova sslip.io (`pr-12-negozio.203-0-113-7.sslip.io`, solo HTTP) se non scegli un dominio. L'indirizzo di un'anteprima se ne va con lei quando la pull request si chiude. Vedi [Staging e anteprime delle pull request](environments.md).

## Cosa viene rifiutato

- Un nome già servito da un altro blocco di nginx: nginx ne terrebbe uno solo e vincerebbe quello gestito, quindi il pannello lo lascia fuori e lo scrive sotto l'indirizzo.
- L'indirizzo del pannello stesso (**Impostazioni › Pannello › Indirizzo pubblico**) e il suo nome HTTPS, anche come gemello `www`.
- Un indirizzo assegnato due volte, un progetto senza porta (si imposta nel campo **Porta** delle impostazioni del progetto), un dominio ancora in uso — da un progetto o dal nome del pannello — un gemello `www` per un sottodominio diverso da `www`.
- Come nome del pannello: il nome di un progetto, un nome locale, un nome sotto sslip.io o nip.io.

## Limiti

- Un solo livello di sottodominio (`app.esempio.it`, non `api.app.esempio.it`) oppure il dominio intero (`esempio.it`).
- Per server: il record wildcard punta a una macchina, quindi con [più server](multi-server.md) ciascuno ha i suoi domini — per esempio `*.s1.esempio.it`.
- I nomi sconosciuti sotto la wildcard finiscono sul server di default di nginx. Se è il pannello, valuta un blocco catch-all che risponde `444`.
- L'include funziona dove `nginx.conf` carica `/etc/nginx/conf.d/*.conf` dentro `http {}`, come fanno Debian, Ubuntu e RHEL di serie. Con un `nginx.conf` scritto a mano che non lo fa, aggiungi tu quella riga.
- Con SELinux attivo (RHEL, Fedora) nginx può vedersi negare `/var/lib/runpanel-proxy` finché la cartella non ha l'etichetta giusta (`semanage fcontext` e `restorecon`).
- La verifica del DNS ha bisogno di poter interrogare 1.1.1.1 e 8.8.8.8 (e OpenDNS, per scoprire l'indirizzo di un server dietro NAT). Senza, la verifica dice che non ha avuto risposta e il certificato viene chiesto comunque, come prima che la verifica esistesse.
- Non disponibile quando il pannello gira in un container, o con `RUNPANEL_DISABLE_SCHEDULERS`, che tiene un'istanza di prova lontana dall'nginx dell'host.
