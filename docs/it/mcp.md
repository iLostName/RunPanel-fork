[← RunPanel](../../README.it.md) · **Italiano** · [English](../en/mcp.md)

---

# AI e MCP

RunPanel espone un server [MCP](https://modelcontextprotocol.io) su `/api/mcp`: Claude (o un altro client MCP) può leggere lo stato del pannello, fare deploy, riavviare, cambiare variabili e in generale usare ogni endpoint dell'API, con i permessi di chi ha creato il token. Gli stessi token valgono anche per l'API REST da uno script.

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

Ogni utente gestisce i propri token. Un token non può elencare, creare o revocare token: si fa solo dal pannello con una sessione, così un token rubato non può crearsi un successore. Creazione, revoca e interruttore finiscono nel registro attività.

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
- L'upload di ZIP e l'inoltro `/api/nodes/…` del browser non accettano token.
- Su un server con ruolo **nodo** non si creano token: si usano quelli del pannello che lo gestisce.
