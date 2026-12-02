[← RunPanel](../../README.it.md) · **Italiano** · [English](../en/notifications.md)

---

# Notifiche

Il pannello dice cosa è successo in tre posti:

- la **campanella** nella barra in alto, e la pagina **Notifiche** che apre: ogni account ha la sua, e ci vede solo quello che può vedere;
- le **notifiche push**, sul telefono o sul computer, anche a pannello chiuso: ogni account le attiva per sé, sui propri dispositivi, e riceve solo quello che può vedere;
- i **canali**, che mandano gli stessi eventi fuori dal pannello: email, Telegram, Discord, Slack, ntfy, o un webhook firmato verso un tuo servizio.

Campanella e canali riguardano il server selezionato nella barra: con [più server](multi-server.md) ognuno tiene le sue notifiche e i suoi canali. Le notifiche push riguardano il pannello che hai aperto (vedi sotto).

## La campanella

Qui finisce ogni evento, comunque siano impostati i canali. Chi lo vede:

- se riguarda un **progetto** o un **servizio** (un crash, un deploy, un riavvio programmato): chi può vedere quel progetto o quel servizio, deciso quando la lista viene letta, quindi un accesso dato o tolto dopo vale anche per le notifiche vecchie;
- se riguarda la **macchina** o il **pannello**: chi ha il permesso della pagina che mostra la stessa cosa (Backup per i backup, Aggiornamenti per gli aggiornamenti, Storage per il disco, Diagnostica per Docker e per la sicurezza del server; Monitor per quello che non ne ha una);
- il **proprietario** vede tutto.

Lette e da leggere sono per account. Aprire una notifica la segna come letta; **Segna tutte come lette** azzera il conteggio in ogni scheda in cui l'account è aperto. La campanella si aggiorna in tempo reale (Server-Sent Events, una connessione per scheda, chiusa mentre la scheda è in secondo piano); se un proxy trattiene lo stream, ricontrolla da sola ogni minuto.

La pagina **Notifiche** filtra per da leggere, argomento e gravità. Le notifiche restano 30 giorni, e mai più delle ultime 5000.

## Sul telefono e sul computer

In **Account › Notifiche push**, a cui portano anche **Su questo dispositivo** nella pagina Notifiche e, per chi non gestisce i canali, il link in fondo alla campanella. Ogni account le attiva per sé, qualunque permesso abbia, su ognuno dei suoi dispositivi: dal browser o dall'app installata premi **Attiva le notifiche**, rispondi **Consenti** al browser, e arriva subito una prova. Il dispositivo compare in **I tuoi dispositivi** con un nome che puoi cambiare (per esempio «iPhone di Marco»).

- **Cosa arriva.** Per ogni dispositivo scegli gli eventi e cosa inviare, come per un canale, da **Modifica** nel suo menu. Arriva solo quello che quell'account può vedere, con le regole della campanella, controllate quando l'evento succede e di nuovo quando la notifica parte.
- **Cosa dice.** Un titolo e una frase semplice: «Deploy fallito — api», «Il motivo e il log sono nella pagina del progetto». Mai un errore, una riga di log, un messaggio di commit o un percorso, perché una notifica si legge anche sullo schermo bloccato: i dettagli restano nel pannello. Toccandola si apre la sua pagina, nella finestra del pannello già aperta se c'è, e la notifica diventa letta.
- **Una per progetto.** Una notifica nuova sullo stesso progetto o servizio prende il posto della vecchia, senza suonare di nuovo se la vecchia ha meno di due minuti. Gli avvisi ravvicinati si uniscono come nei canali, e a un telefono rimasto spento il servizio push consegna, dove lo permette, solo l'ultima di ogni progetto.
- **Il numero sull'icona.** Sull'icona dell'app installata compare quante notifiche hai da leggere, lo stesso della campanella: si aggiorna con la campanella e a ogni notifica push, e sparisce quando hai letto tutto. Lo mostrano Chrome ed Edge sul computer, Safari sul Mac e l'app sulla schermata Home di iPhone e iPad; su Android l'icona ha il pallino delle notifiche.
- **Invia una prova** su ogni riga; **Spegni** ferma un dispositivo senza toglierlo; **Rimuovi** lo toglie. Anche **Esci** toglie il dispositivo da cui esci, così chi entra dopo in quel browser non riceve le tue notifiche. Un browser riceve le notifiche di un solo account: se ci entra un altro account, quelle del precedente smettono di arrivare lì.

Cosa serve, e la sezione lo dice quando manca:

- **HTTPS.** I browser mandano notifiche solo a un indirizzo con il lucchetto (o a `localhost`). Su `http://<ip>:3000` la sezione spiega perché e porta a **Impostazioni › Generale › Metti il pannello su HTTPS**.
- **Su iPhone e iPad** arrivano solo all'app aggiunta alla schermata Home, da iOS 16.4 in poi; nel browser no. La sezione mostra i tre passi per aggiungerla, poi si attivano dall'app.
- **Il permesso.** Se l'hai negato, il browser non lo chiede più: la sezione dice dove sbloccarlo in quel browser (le impostazioni del sito, o su iPhone Impostazioni › Notifiche › RunPanel).

Come funziona: il pannello usa Web Push (firma VAPID e cifratura `aes128gcm`, RFC 8292 e 8291) senza nessun servizio esterno oltre a quello del browser — Google per Chrome e Android, Mozilla per Firefox, Apple per Safari, Microsoft per Edge su Windows — che inoltra il messaggio cifrato senza poterlo leggere. Le chiavi del pannello si creano la prima volta e sono salvate cifrate con la sua chiave, come l'iscrizione di ogni dispositivo. Un dispositivo che il servizio push non conosce più (risposta 404 o 410) sparisce dall'elenco. Se la chiave del pannello cambia (un backup ripristinato altrove), i dispositivi risultano **Da riattivare** e si riattivano da soli la prima volta che il pannello si apre su di essi. Il pannello manda solo ai servizi push conosciuti; un browser con un servizio suo si aggiunge con `RUNPANEL_PUSH_SERVICES` (vedi [Configurazione](configuration.md)).

**Con più server**, ogni pannello manda le notifiche push dei suoi eventi ai dispositivi che le hanno attivate al suo indirizzo, e il numero sull'icona conta la sua campanella. Per un server collegato con il ruolo Pannello, attivale anche aprendolo dal suo indirizzo. Un nodo non ha un'interfaccia: i suoi eventi restano nella sua campanella (con quel server selezionato) e nei suoi canali, quindi per riceverli sul telefono aggiungi un canale, per esempio ntfy, con quel server selezionato.

## Agire da una notifica

Alcune notifiche hanno dei bottoni, per fare la prima cosa senza aprire il pannello. Li vede solo chi può usarli, con i permessi di sempre: riavviare e fare un deploy vogliono almeno il livello *Operatore* sul progetto.

| Notifica | Bottoni |
|---|---|
| Un progetto si è fermato da solo, un'app non risponde, CPU o memoria di un progetto sopra il 90% | **Riavvia**, **Apri** |
| Deploy fallito | **Rollback**, **Apri**. Rollback manca se la versione precedente è già tornata online da sola, se il progetto non viene da GitHub o se prima non c'è un deploy riuscito |
| Deploy non eseguito perché la CI non è passata | **Deploy comunque**, **Apri** |
| Un cron non si fa sentire, un'app dormiente non si è svegliata, un errore nuovo o tornato in un'app | **Apri** |

Sulle **notifiche push** i bottoni compaiono con Chrome ed Edge, sul computer e su Android; Safari e Firefox non li mostrano, e il tocco apre la pagina come sempre.

- **Riavvia** agisce subito, senza aprire niente: la notifica diventa «Riavvio di shop in corso…», poi «shop riavviato» oppure «Riavvio non riuscito: apri il pannello».
- **Rollback** apre il progetto con la domanda già aperta: «Tornare a abc1234 («fix login»)?». Il ritorno è un deploy nuovo di quel commit, quindi dura quanto un deploy, e il progetto resta su quel commit finché non scegli di nuovo di seguire il branch, come con **Scegli la versione**.
- **Deploy comunque** apre la stessa domanda per il commit che la CI ha fermato, e fa quello che fa **Deploy comunque** nella scheda Deploy.

Un bottone vale 60 minuti e una volta sola, ed è dell'account del dispositivo: serve anche la sua sessione, quindi chi legge lo schermo bloccato non può usarlo. Il permesso si controlla quando lo premi, non quando la notifica è partita. Dalle notifiche ognuno fa al massimo 10 azioni ogni 10 minuti. Nel registro attività un riavvio o un deploy fatto così è quello di sempre, con il tuo nome e «da una notifica push».

### Il bot Telegram: comandi e bottoni

Un canale Telegram può anche ascoltare: nel suo dialogo accendi **Comandi e bottoni**. Il bot risponde solo a chi ha collegato il proprio account, e ognuno può fare dal bot solo quello che può fare nel pannello. Sotto l'interruttore c'è lo stato: «In ascolto · ultimo contatto 12 s fa», o il motivo per cui non ascolta.

- **Un canale per server.** Il pannello chiede a Telegram i messaggi per il bot tenendo aperta una richiesta (long polling): come per gli avvisi, non serve un indirizzo raggiungibile da internet. Spento l'interruttore, il pannello non chiede più niente a Telegram. Con l'interruttore acceso, **Rileva** mostra le chat che hanno scritto al bot da quando ascolta.
- **Collegarsi.** In **Account › Telegram** premi **Collega**: compaiono un link `t.me/<bot>?start=…` e il suo QR, validi 10 minuti. Su Telegram premi **Avvia**, e la pagina diventa «Collegato come @mario». Ci si scollega dalla stessa sezione, scrivendo /scollega al bot, oppure lo fa chi gestisce gli utenti, dalla pagina dell'utente. Il collegamento si scioglie anche da solo quando cambi o reimposti la password, esci da tutti gli altri dispositivi, attivi o disattivi la verifica in due passaggi, o quando l'account viene disattivato. La sezione compare solo dove il bot ascolta, o finché il tuo account resta collegato, per poterlo scollegare.
- **I bottoni sotto gli avvisi** del canale, negli stessi casi delle notifiche push: **🔄 Riavvia**, **⏪ Torna a abc1234**, **🚀 Deploy comunque** e **Apri**, che c'è solo con l'indirizzo pubblico del pannello (**Impostazioni › Generale**). **Riavvia** agisce subito: sotto l'avviso compare «⏳ Riavvio di shop chiesto da @mario», poi «✅ shop è di nuovo attivo». **Torna a…** e **Deploy comunque** chiedono prima a chi ha premuto, e solo lui può rispondere: «Sì, torna indietro» o «Annulla», per 2 minuti. In un gruppo decide chi preme, con i suoi permessi, e un rifiuto lo vede solo lui. Un messaggio che unisce più avvisi ha solo **Apri**.
- **I comandi**, solo in chat privata con il bot; in un gruppo risponde «Scrivimi in privato», perché la risposta la leggerebbero tutti.

| Comando | Cosa fa |
|---|---|
| `/stato` | Quanti progetti sono attivi, fermi e in errore tra quelli che vedi, e quelli in errore per nome. Con il permesso Monitor anche CPU, memoria e disco del server |
| `/log shop` | Le ultime 20 righe del log dell'app, per chi può leggere il progetto |
| `/deploy shop` | Un deploy, dopo una conferma. Il bot lo segue e dice com'è finito |
| `/riavvia shop` | Un riavvio, dopo una conferma |
| `/scollega` | Il bot dimentica questo account Telegram |

Un nome che corrisponde a più progetti fa scegliere con dei bottoni; un progetto che non vedi è «Progetto non trovato», come nel pannello. A chi non ha collegato l'account il bot risponde «Non ti conosco», una volta all'ora, poi tace. Un bottone già usato o scaduto non fa niente e dice cosa scrivere al suo posto, per esempio «scrivi /riavvia shop».

Ogni persona manda al bot al massimo 20 messaggi o bottoni al minuto, e fa al massimo 10 azioni ogni 10 minuti, contando anche le notifiche push. Nel registro attività: chi ha acceso e spento i comandi, chi si è collegato e scollegato, e ogni riavvio o deploy con il nome di chi l'ha chiesto e «da Telegram (@mario)».

**I log su Telegram.** Il bot toglie dalle righe i valori delle variabili del progetto e le password dei database collegati, ma un segreto che l'app stampa in un'altra forma resta: tienine conto prima di chiedere /log. Le risposte vanno solo nella chat privata di chi chiede.

**Con più server** ogni server ha i suoi canali e il suo bot, che agisce sui progetti di quel server. Usa un bot diverso per ogni server: lo stesso bot acceso su due server si contende i messaggi, e il canale lo dice, «Questo bot riceve già i comandi altrove: spegnili lì o usa un bot diverso per questo server». Il pannello non toglie mai da solo un webhook impostato sul bot.

## I canali

In **Impostazioni › Generale › Notifiche**, per il proprietario e per chi ha il permesso **Notifiche**. Un canale riceve gli eventi che ha scelto su *tutti* i progetti del server: avere il permesso vuol dire leggere quello che il pannello dice di tutti.

| Canale | Cosa serve |
|---|---|
| **Email** | Uno o più indirizzi, e il server di posta del pannello (vedi sotto) |
| **Telegram** | Il token di un bot creato con `@BotFather` e la chat: scrivi al bot, poi **Rileva** elenca le chat che gli hanno scritto |
| **Discord** | L'URL di un webhook del canale (impostazioni del canale › Integrazioni › Webhook) |
| **Slack** | Un URL di *Incoming Webhooks* (`https://hooks.slack.com/services/…`) |
| **ntfy** | Un argomento, a cui ti iscrivi dall'app ntfy; se vuoi, un tuo server e un token di accesso |
| **Webhook** | Un indirizzo https (http solo verso un indirizzo privato) e un segreto per la firma |

Per ognuno scegli un nome, gli **eventi** che riceve e **cosa inviare**: *Tutto*, oppure *Solo quando qualcosa va storto* — errori, crash, disco quasi pieno. È così che si imposta «avvisami su Telegram quando un deploy fallisce»: Telegram, l'evento dei deploy, solo i problemi. Un problema che si risolve (Docker che risponde di nuovo, il disco che torna sopra la soglia) arriva comunque, perché un avviso non resti mai senza il suo cessato allarme. Un evento aggiunto in una versione successiva prende il suo valore predefinito anche sui canali salvati prima che esistesse.

Un canale nuovo viene provato appena salvato; **Invia una prova** ne manda un'altra quando vuoi. I segreti (token del bot, URL dei webhook, segreto della firma, valori delle intestazioni, token di ntfy) sono cifrati a riposo con la chiave del pannello e non vengono più mostrati: in modifica il campo dice *configurato*, e lasciarlo vuoto tiene quello salvato. L'elenco mostra, per ogni canale, l'esito dell'ultimo invio — *Ultimo invio non riuscito: …* con il motivo, senza nessun segreto.

### Riepilogo settimanale

Nel dialogo di ogni canale, **Riepilogo settimanale**, spento di serie: una volta a settimana, il giorno e all'ora che scegli (lunedì alle 09:00 se non cambi niente), un messaggio con com'è andata la settimana. Sotto c'è quando arriva il prossimo, per esempio «Prossimo invio: lunedì 8 dicembre alle 09:00». Giorno e ora sono quelli del fuso del pannello (**Impostazioni › Generale**). L'elenco dei canali lo segna con **Riepilogo settimanale**.

Cosa dice, degli ultimi sette giorni:

| Riga | Cosa |
|---|---|
| **Deploy** | Quanti, e i progetti di quelli falliti. Non conta i push in attesa della CI né quelli saltati: non sono deploy |
| **Disponibilità** | Le app con il controllo di salute: tutte al 100%, o le peggiori con le interruzioni e quanto sono durate. Il tempo in cui un'[app dormiente](domains.md#app-dormienti) dorme non conta come interruzione |
| **Backup** | Riusciti, parziali, falliti (con la pianificazione) e quanto pesano |
| **Disco** | Quanto è occupato e quanto è cresciuto (dallo storico del Monitor), quanto resta da scrivere, e, se cresce, tra quanto si riempie a questo ritmo |
| **Allarmi** | CPU o memoria alte, app o database fermati da soli, Docker irraggiungibile, disco basso, attività non riuscite: quante volte |
| **Cron** | I [controlli dei cron](automation.md#controllo-dei-cron) che non si sono fatti sentire |
| **Traffico** | Richieste e visitatori, rispetto alla settimana prima, e il progetto con più richieste, se le [statistiche del traffico](domains.md#statistiche-del-traffico) sono accese |
| **Sicurezza** | Quanti punti del [controllo di sicurezza](operations.md#controllo-di-sicurezza) sono da sistemare |

- **Una riga che non ha niente da dire sparisce.** Una settimana tranquilla è una riga sola, «Settimana tranquilla: nessun deploy fallito, nessuna interruzione, backup tutti riusciti.», con sotto quella del traffico se c'è.
- **Il colore**: rosso se un backup è fallito o un'app è rimasta giù più di un'ora; ambra se un deploy è fallito, un backup è riuscito solo in parte, un'app si è interrotta, un cron non si è fatto sentire, è scattato un allarme o restano punti di sicurezza da sistemare (quelli accettati non contano); verde altrimenti.
- **Elenchi corti**: al massimo cinque nomi, poi «e altri 3»; tutto sotto i 2.500 caratteri, così arriva intero anche su Slack.
- **Vedi l'anteprima** mostra nel dialogo il riepilogo di adesso, senza inviarlo; in modalità esperto anche i numeri grezzi, compresi i push saltati. **Invia ora un'anteprima**, per un canale già salvato, lo manda subito su quel canale (al massimo 5 al minuto) e dice com'è andata; il riepilogo programmato parte comunque nel suo giorno. Nel registro attività: *Riepilogo settimanale inviato a mano*.
- **Se il pannello è spento** all'ora dell'invio, il riepilogo parte appena torna, se il ritardo è entro 12 ore; oltre, salta alla settimana dopo. Non arriva mai due volte nella stessa settimana: spostare giorno o ora subito dopo un invio vale dalla settimana successiva.
- Non passa dalla campanella né si unisce agli altri avvisi: è del canale. Un canale con *Solo quando qualcosa va storto* lo riceve lo stesso, anche verde. Un webhook lo riceve con `event` uguale a `weekly.summary` e i numeri in `data` (vedi sotto).
- **Con più server** ogni server manda il suo riepilogo sui suoi canali, con il suo nome nel titolo.

### Il server di posta

**Impostazioni › Generale › Server di posta**, solo per il proprietario: lo stesso server porterà inviti e recupero della password, e chi lo controlla li legge. Scegli un servizio (Gmail, Outlook, Microsoft 365, iCloud, Aruba, Brevo, Mailgun) o scrivi il tuo; server, porta e sicurezza sono in *Avanzate*.

- **STARTTLS** sulla 587, **TLS** sulla 465; *Nessuna* solo per un server dentro la tua rete.
- Gmail, Outlook e iCloud vogliono una **password per le app**, non quella dell'account.
- *Accetta certificati non verificati* è per un server interno con un certificato tuo; su internet lascialo spento.
- **Invia una prova** manda un'email di prova. Gli errori sono spiegati: sicurezza che non corrisponde alla porta, password rifiutata, porta bloccata dal provider (molti bloccano la 25).

### ntfy

Su `ntfy.sh` chiunque conosca il nome di un argomento può leggerlo, quindi il pannello ne propone uno difficile da indovinare. Con un tuo server, mettine l'indirizzo in *Avanzate*, con un token di accesso se l'argomento è protetto. I messaggi partono con l'API JSON di ntfy: gli errori hanno priorità alta, mai *max*, che scavalca il «non disturbare».

### Webhook

Ogni notifica è una `POST` con un corpo JSON:

```json
{
  "id": "Xq2…",
  "event": "deploy.finished",
  "level": "danger",
  "title": "Deploy fallito — api",
  "text": "Commit: 4d480c7 …\nErrore: exit code 1",
  "url": "https://panel.esempio.it/projects/abc",
  "server": null,
  "at": "2026-11-18T10:00:00.000Z",
  "data": { "slug": "api", "ok": false, "trigger": "webhook", "…": "…" }
}
```

`event` è la chiave dell'evento (`test` per una prova, `weekly.summary` per il [riepilogo settimanale](#riepilogo-settimanale), con in `data` i numeri della settimana: deploy, disponibilità per app, backup, disco, allarmi, cron, traffico e sicurezza); `level` è `ok`, `info`, `warn` o `danger`; `url` c'è quando è impostato l'indirizzo pubblico del pannello (**Impostazioni › Generale**); `server` è il nome del server in un cluster. `data` porta i campi dell'evento e può crescere da una versione all'altra. Un webhook riceve ogni evento da solo, mai raggruppato, fino a 30 ogni 10 minuti.

Intestazioni:

| Intestazione | Valore |
|---|---|
| `X-RunPanel-Event` | la chiave dell'evento |
| `X-RunPanel-Delivery` | un id per consegna, lo stesso nel suo nuovo tentativo: serve a ignorare i doppioni |
| `X-RunPanel-Timestamp` | i secondi Unix dell'invio |
| `X-RunPanel-Signature` | `v1=` seguito dall'HMAC-SHA256 esadecimale, con il segreto della firma, di `<timestamp>.<corpo>` |

Per verificare, calcola l'HMAC sul **corpo così com'è arrivato** (non sul JSON riserializzato), confronta in tempo costante e rifiuta un timestamp lontano più di **5 minuti** dal tuo orologio: visto che il timestamp è firmato, è questo che impedisce di rigiocare più tardi una richiesta intercettata.

```js
// Node.js
import { createHmac, timingSafeEqual } from "node:crypto";

function verify(secret, headers, rawBody) {
  const timestamp = headers["x-runpanel-timestamp"];
  const signature = headers["x-runpanel-signature"] ?? "";
  if (!/^\d+$/.test(timestamp ?? "") || Math.abs(Date.now() / 1000 - Number(timestamp)) > 300) return false;
  const expected = "v1=" + createHmac("sha256", secret).update(`${timestamp}.${rawBody}`).digest("hex");
  const a = Buffer.from(expected), b = Buffer.from(signature);
  return a.length === b.length && timingSafeEqual(a, b);
}
```

```python
# Python
import hashlib, hmac, time

def verify(secret: str, headers, raw_body: bytes) -> bool:
    timestamp = headers.get("X-RunPanel-Timestamp", "")
    signature = headers.get("X-RunPanel-Signature", "")
    if not timestamp.isdigit() or abs(time.time() - int(timestamp)) > 300:
        return False
    mac = hmac.new(secret.encode(), timestamp.encode() + b"." + raw_body, hashlib.sha256).hexdigest()
    return hmac.compare_digest("v1=" + mac, signature)
```

Qualsiasi 2xx è un successo. Un reindirizzamento non viene seguito (conta come errore: usa l'indirizzo finale), e la risposta del destinatario non compare nel pannello, solo il suo codice. Le intestazioni in più (un `Authorization`, una chiave API) sono in *Avanzate*; i loro valori sono salvati con i segreti.

## Cosa viene notificato

| Evento | Quando |
|---|---|
| **Un progetto si è fermato da solo**, **Un servizio si è fermato da solo** | Il processo non c'è più e non l'ha fermato il pannello (due interruttori separati, conferma su due letture) |
| **Riavvio programmato** | Un riavvio programmato eseguito, o il tentativo dopo un crash fallito |
| **Docker non risponde** | Il daemon diventa irraggiungibile, e quando torna (non se era già giù all'avvio del pannello) |
| **Un'app dormiente non si è svegliata** | Una visita ha provato a svegliare un'[app dormiente](domains.md#app-dormienti) e non è ripartita: una sola volta per serie di tentativi, e di nuovo quando torna a svegliarsi |
| **Deploy concluso** | Sempre per i deploy automatici; per quelli manuali solo se falliscono, o se hanno aspettato la CI. Anche «Deploy non eseguito», un avviso, quando un push viene saltato perché la CI è rossa, non finisce in tempo o il token non la legge ([Aspettare la CI](automation.md#aspettare-la-ci)) |
| **Backup concluso** | Riuscito, parziale o fallito, con artefatti, dimensione e durata |
| **Copia dei dati di produzione in uno staging** | Una [copia dei dati della produzione](environments.md#copiare-i-dati-della-produzione) in uno staging o in un'anteprima non è riuscita, o si è interrotta con un riavvio del pannello. Una riuscita solo se l'ha avviata un token (un assistente AI, uno script): quella avviata dalla pagina la stai guardando. Acceso di default |
| **Aggiornamento del pannello disponibile** | Il controllo ha trovato commit nuovi |
| **Il pannello è ripartito** | Dopo un riavvio o un aggiornamento; spento di default |
| **Spazio su disco in esaurimento** | Vedi sotto. Se il [cestino](operations.md#il-cestino) occupa spazio, lo dice: svuotarlo lo libera subito |
| **Il cestino sta per eliminare qualcosa** | Il giorno prima che un progetto o un database nel [cestino](operations.md#il-cestino) si elimini per sempre, una volta; e una volta sola se la pulizia non riesce a eliminarlo (riprova da sola ogni 6 ore). Acceso di default |
| **Un progetto si sposta su un altro server** | Quando un [trasloco](multi-server.md#spostare-un-progetto-su-un-altro-server) finisce, con i minuti di manutenzione; quando serve cambiare un record DNS a mano, con il record; quando si annulla; quando si ferma a metà e aspetta che tu decida. Acceso di default |
| **Un problema grave di sicurezza del server** | Il [controllo di sicurezza](operations.md#controllo-di-sicurezza) trova qualcosa di rosso che prima non c'era, per esempio un database aperto a tutti o Docker raggiungibile dalla rete: al massimo una volta al giorno per controllo, mai per un rischio accettato. Spento di default; sul telefono dice solo che c'è un problema, il dettaglio è nel pannello |
| **Un'app non risponde** | Due controlli di salute mancati di fila (uno al minuto, per ogni app con una porta), e di nuovo quando risponde da qualche minuto |
| **CPU o memoria sopra il 90%** | Del server o di un progetto, per almeno 5 minuti; di nuovo quando torna sotto l'80% per altri 5 |
| **Un'attività pianificata non riesce** | Un'attività a orario che fallisce o supera il tempo massimo, al massimo ogni 12 ore finché continua, e di nuovo quando torna a riuscire ([attività pianificate](automation.md#attività-pianificate)) |
| **Un cron non si fa sentire** | Un controllo dei cron che non riceve la chiamata entro la tolleranza, la riceve con un errore o non vede mai la fine di un `/start`, e un'attività con **Avvisami anche se non parte** che salta un giro: una volta per interruzione, e di nuovo quando torna regolare ([controllo dei cron](automation.md#controllo-dei-cron)) |
| **Un errore nuovo in un'app**, **Un errore risolto è tornato** | Un'app con la [raccolta degli errori](operations.md#errori-delle-app) accesa manda un errore mai visto, o uno segnato risolto che si ripresenta: solo in produzione (salvo **Avvisami anche per staging e anteprime**) e solo per gli errori veri. Gli errori nuovi di un progetto fanno un messaggio ogni 15 minuti, con quanti altri ne sono arrivati; sul telefono la notifica non riporta il testo dell'errore |

Viene notificato il momento in cui una soglia viene attraversata, non lo stato.

### Lo spazio su disco

- **Basso**: sotto il 10% o i 4 GB liberi, o sotto il 5% degli inode. Funziona ancora tutto, ma il prossimo build o la copia di un volume grande possono riempire il resto.
- **Critico**: sotto i 2 GB (la riserva sotto cui un backup non parte), sotto il 3%, o sotto il 2% degli inode. Backup rifiutati, build che falliscono, database che non scrivono.

Il controllo gira ogni cinque minuti, il primo 90 secondi dopo l'avvio, sul disco dei dati e, se è un altro, su quello di Docker. Ogni policy di backup pianificata viene confrontata con lo spazio che le servirà (il doppio dell'ultimo archivio più la riserva): se non ci sta, l'avviso arriva prima dell'esecuzione. Le soglie hanno un margine prima di dirsi rientrate, e il rientro viene notificato.

## Perché non diventi rumore

- **Una volta ogni quarto d'ora** per lo stesso evento sullo stesso soggetto (un progetto, un disco, una policy): un progetto che continua a cadere non copre un altro, e il messaggio dopo dice quante volte è successo nel frattempo. Deploy, backup e riavvii programmati non vengono mai trattenuti, e nemmeno i due avvisi sulla salute delle app, che aspettano già da soli prima di avvisare e prima del cessato allarme. La campanella conta le ripetizioni sulla notifica che le ha annunciate.
- **Gli avvisi ravvicinati si uniscono**, canale per canale e dispositivo per dispositivo: il primo parte subito, quelli che arrivano entro un minuto (due per l'email) arrivano insieme, in un messaggio solo che li elenca. Quando si ferma Docker, venti servizi che si fermano con lui sono un messaggio, non venti.
- **Un nuovo tentativo** dopo un errore temporaneo (timeout, 5xx, 429 rispettando l'attesa richiesta).

## Se la notifica non parte

Non si blocca niente: un deploy non fallisce perché un canale non risponde. Il motivo compare sulla riga del canale e nel log del pannello, spiegato dove il servizio è criptico: con Telegram, `chat not found` di solito vuol dire che non hai ancora scritto al bot; con l'email, vedi il server di posta qui sopra. Per una notifica push lo dice la riga del dispositivo in Account; se non arriva niente nonostante «Ultimo invio riuscito», controlla che le notifiche del browser non siano spente nelle impostazioni del sistema o in «Non disturbare».

## Dalla versione con il solo Telegram

Il bot configurato prima che esistessero i canali diventa il primo canale, *Telegram*, con gli stessi eventi, la prima volta che il pannello legge i suoi canali. In un cluster il bot era condiviso: ogni server che lo aveva ne fa una copia sua, e da lì in poi i canali di ogni server sono suoi. Un server aggiunto al cluster dopo l'aggiornamento parte senza canali.
