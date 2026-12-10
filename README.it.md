# m-ai-a

[English](README.md) · **Italiano**

Un assistente basato sull'intelligenza artificiale, da installare sui propri server, che si aggiunge a **qualsiasi** sito o applicazione web con un solo tag script: centro assistenza, guida a un prodotto, accompagnamento dei nuovi utenti, strumento interno o qualunque altro ambito a cui lo dedichi.

È pensato per essere generico e semplice da gestire, senza sorprese:

- **Qualsiasi sito, qualsiasi tecnologia.** Un tag `<script>` (oppure `window.MAiAConfig`). L'interfaccia vive in uno Shadow DOM, quindi non entra mai in conflitto con i CSS o con il framework del sito. Nessun adattatore da mantenere.
- **Qualsiasi modello.** Claude tramite l'SDK ufficiale di Anthropic, qualsiasi endpoint compatibile con OpenAI (OpenAI, Azure OpenAI, vLLM, LiteLLM, LM Studio, Ollama…) e una modalità offline integrata che risponde citando i tuoi documenti. Gli assistenti usano degli *alias* con subentro automatico di un altro modello in caso di errore, così puoi cambiare fornitore senza toccare altro.
- **Risposte basate sulle fonti, con citazioni.** Legge un sito web o una sitemap, oppure riceve via HTTP i documenti di qualsiasi sistema. Ricerca ibrida: per parole chiave in più lingue, vettoriale se configuri un modello di embedding, con un reranker facoltativo. Le **risposte verificate** scritte dalla tua redazione hanno la precedenza, e una risposta sbagliata si corregge direttamente dalla conversazione in cui è comparsa.
- **Sa chi sta chiedendo, in modo sicuro.** Il tuo backend firma un JWT di breve durata; l'assistente cerca solo nei contenuti che quell'utente può leggere. Il filtro avviene in SQL, prima che il modello veda qualsiasi cosa.
- **Una sola dipendenza.** Oltre al server Node.js serve solo Postgres (con pgvector). Niente Redis, niente servizi di code. Funziona correttamente anche con più istanze.
- **Agisce, non si limita a rispondere.** Richiama le tue API HTTP come strumenti (richieste firmate, conferma facoltativa del visitatore), esegue funzioni nella pagina del visitatore (`MAiA.registerTool`) e passa la conversazione a una persona con un riepilogo. Puoi scrivere delle **procedure** in linguaggio semplice, che l'assistente segue passo per passo, e sceglierne il tono e la lunghezza delle risposte. Vedi [docs/tools.md](docs/tools.md).
- **Una persona può intervenire in diretta.** Le conversazioni passate a un operatore attendono nella console, in **Richieste all'operatore**; un operatore le prende in carico (se vuole, con una bozza di risposta scritta dall'IA da modificare), il visitatore vede subito le sue risposte e alla fine la conversazione torna all'assistente. Gli helpdesk possono fare lo stesso tramite API e webhook.
- **Parla MCP in entrambe le direzioni.** Altri strumenti di IA (agenti negli IDE, assistenti desktop) possono cercare nei tuoi contenuti e ottenere risposte basate sulle fonti tramite `/mcp`; gli assistenti possono usare gli strumenti di qualsiasi server MCP remoto. Vedi [docs/mcp.md](docs/mcp.md).
- **Si integra con i tuoi sistemi.** [Standard Webhooks](https://www.standardwebhooks.com/) per conversazioni, risposte, valutazioni, inoltri a un operatore, aggiornamenti delle fonti e voci del registro delle attività; chiavi API con permessi limitati; esportazione in NDJSON.
- **Protezioni e test di qualità.** Rifiuta termini e argomenti bloccati, richieste dannose e tentativi di manipolare le istruzioni (prompt injection), e sostituisce le risposte che contengono ciò che non devono. Le serie di test danno un punteggio alle risposte (frasi obbligatorie, citazioni, comportamento atteso, giudizio di un modello rispetto a risposte di riferimento) e segnalano i peggioramenti dopo ogni modifica. Accanto al modulo dell'assistente, la chat **Prova** risponde con le impostazioni non ancora salvate, così una modifica si verifica prima che la vedano i visitatori. Ogni salvataggio di un assistente è una versione che si può confrontare, sottoporre ai test e ripristinare, e ogni risposta si può esaminare nel dettaglio (brani, strumenti, tempi, token). Vedi [docs/quality.md](docs/quality.md).
- **Mostra dove non basta.** La console si apre sui risultati che contano (conversazioni, risolte dall'assistente, passate a un operatore, domande senza risposta, valutazioni positive), confrontati con il periodo precedente, e su ciò che richiede l'intervento di una persona. La pagina **Analisi** mostra la quota di conversazioni che l'assistente ha risolto da solo, le domande più frequenti, le lacune nei contenuti, le ricerche senza risultati, le risposte valutate non utili, gli inoltri a un operatore e l'uso degli strumenti. Gli **Argomenti** raggruppano le domande per esigenza, mettono in cima i gruppi che vanno peggio e suggeriscono l'articolo da scrivere o da correggere; un riepilogo settimanale può inviare tutto questo al tuo team.
- **Accesso del personale con single sign-on o con account della console.** Le persone accedono alla console con qualsiasi provider OpenID Connect (Entra ID, Google, Okta, Auth0, Keycloak…), oppure con e-mail, password e verifica in due passaggi (app di autenticazione o passkey), e ricevono un ruolo: proprietario, amministratore, redattore, analista, operatore oppure visualizzatore (solo statistiche). Vedi [docs/access.md](docs/access.md).
- **Pronto per la gestione operativa.** Docker Compose oppure un chart Helm per Kubernetes con impostazioni di sicurezza rafforzate, rotazione della `SECRET_KEY` senza fermare il servizio, un'API di piattaforma per creare, sospendere ed eliminare i tenant, registro delle attività con ogni modifica amministrativa (inoltrabile a un SIEM), tracciamento OpenTelemetry secondo le convenzioni GenAI, metriche Prometheus, identificativi delle richieste e log strutturati in JSON. Vedi [docs/operations.md](docs/operations.md).
- **Ricorda gli utenti autenticati, se lo desideri.** La memoria a lungo termine, da attivare esplicitamente, conserva da una conversazione all'altra le informazioni che gli utenti condividono (lingua, abbonamento, preferenze); gli utenti la vedono e la cancellano dal widget. Vedi [docs/identity.md](docs/identity.md#long-term-memory).
- **Legge file e screenshot.** Con il pulsante «+» (facoltativo) i visitatori possono allegare un file PDF, Word o di testo, oppure incollare lo screenshot di un errore. I file vengono letti come testo, quindi qualsiasi modello linguistico può usarli; le immagini vanno ai modelli che supportano le immagini (Claude, GPT o modelli locali come Qwen-VL).
- **Schede del centro assistenza.** Se vuoi, la finestra della chat si arricchisce delle schede Inizio, Conversazioni e Aiuto: Inizio porta a una conversazione nuova o a quella in corso, Conversazioni elenca quelle passate e Aiuto permette ai visitatori di sfogliare, cercare e leggere i tuoi contenuti come articoli. Per impostazione predefinita resta una semplice chat.
- **Domande a voce.** Un pulsante microfono facoltativo permette di dettare le domande con il riconoscimento vocale del browser.
- **Ricerca senza chat.** `POST /v1/search` (oppure `MAiA.search()`) restituisce i brani più pertinenti per una ricerca, con le stesse regole di accesso, da usare nel campo di ricerca del tuo sito.
- **Privacy integrata.** Oscuramento facoltativo, prima del salvataggio, di indirizzi e-mail, numeri di telefono, codici fiscali, partite IVA, numeri di carta e IBAN; periodi di conservazione; cancellazione dei dati di un singolo visitatore.
- **Protocollo aperto.** API HTTP e Server-Sent Events con versioni, descritta da un documento OpenAPI. Puoi costruire la tua interfaccia, il tuo bot o la tua integrazione in qualsiasi linguaggio.

## Casi d'uso

Lo stesso server, lo stesso widget e la stessa API servono siti molto diversi: cambiano i contenuti, le impostazioni dell'assistente e l'aspetto del widget. Nella console, **Assistenti → Nuovo assistente → Modello di partenza** propone un modello di partenza collaudato per ogni uso comune (in inglese, italiano e cinese), e `GET /v1/admin/assistant-templates` li restituisce per i tuoi strumenti:

| Modello di partenza | Per | Domande tipiche |
|---|---|---|
| Assistenza clienti | prodotti SaaS, app, abbonamenti | piani e fatturazione, accesso all'account, soluzione di un problema |
| Negozio online | negozi e marketplace | spedizioni, resi, taglie, stato dell'ordine |
| Documentazione per sviluppatori | API, SDK, progetti open source | autenticazione, limiti, esempi di codice |
| Helpdesk IT | IT interno, servizi self-service per i dipendenti | VPN, dispositivi, password, richieste di software |
| Risorse umane | uffici del personale, manuali per i dipendenti | ferie, note spese, benefit, inserimento dei nuovi assunti |
| Servizi pubblici | enti pubblici, aziende di servizi pubblici, trasporti, organizzazioni non profit | orari di apertura, come presentare una domanda, costi, scadenze |
| Istruzione | università, scuole, corsi online | iscrizioni, esami, scadenze, servizi agli studenti |

Un modello di partenza compila solo istruzioni, testi, stile delle risposte, inoltro a un operatore, argomenti bloccati e, dove l'uso lo richiede, l'oscuramento dei dati personali e la protezione dalla manipolazione delle istruzioni; in seguito si può cambiare tutto, oppure si può partire da zero per qualsiasi altro uso.

**Provali tutti:** `docker compose exec server node dist/cli/seed.js --demo-gallery` (`pnpm seed --demo-gallery` dai sorgenti; l'avvio rapido lo esegue già) aggiunge sette siti fittizi, uno per modello di partenza, ciascuno con contenuti, assistente, tema del widget e domande di prova propri, e stampa un unico link a `/demo` da cui passare dall'uno all'altro. Esegui le loro serie di test nella console per vedere che punteggio ottiene ogni caso d'uso con il tuo modello di IA.

> Stato: 1.0. L'API `/v1` si limita ad aggiungere campi, senza mai toglierne. Vedi il [CHANGELOG](CHANGELOG.md).

## Avvio rapido (Docker, circa 2 minuti)

```bash
git clone https://github.com/Kukutx/m-ai-a.git
cd m-ai-a
./scripts/quickstart.sh
```

Lo script crea il file `.env` con una `SECRET_KEY` casuale, avvia Postgres e il server e stampa:

- una **chiave di amministrazione** per la console, all'indirizzo `http://localhost:8787/admin/`
- una **pagina di prova** all'indirizzo `http://localhost:8787/demo?widget=wgt_…` e il link a una **galleria di esempi** con sette siti fittizi tra cui passare (assistenza clienti SaaS, negozio online, documentazione per sviluppatori, helpdesk IT, risorse umane, servizi pubblici, istruzione)
- il **codice da inserire** nel tuo sito

Funziona anche senza chiavi API (modalità offline, con sole citazioni). Per avere risposte complete dall'IA, collega un modello nella console in **Modelli di IA** (una chiave Claude o OpenAI, oppure un tuo server Ollama o vLLM), oppure aggiungi `ANTHROPIC_API_KEY`, `OPENAI_API_KEY` o `OLLAMA_BASE_URL` al file `.env` ed esegui `docker compose up -d`.

Per configurare il tuo sito, accedi alla console e premi **Configurazione rapida**: scegli a che cosa serve l'assistente, inserisci l'indirizzo del sito e copia il codice che ti viene proposto.

Devi aggiungerlo a un sito già pubblicato? Segui passo per passo la [guida all'adozione](docs/rollout.md): contenuti, test di qualità, il tag script e che cosa tenere d'occhio ogni settimana.

Devi gestirlo ogni giorno? I [manuali del prodotto](docs/guide/README.md), in italiano e in inglese, sono scritti per amministratori, operatori, gruppi web e responsabili della privacy, e non richiedono competenze tecniche. La documentazione per sviluppatori e sistemisti, a cui rimandano gli altri link di questa pagina, è in inglese.

## Inserire il widget nel sito

```html
<script src="https://assistant.example.com/widget/loader.js" data-widget-id="wgt_…" async></script>
```

Aggiungi l'origine del tuo sito (ad esempio `https://www.example.com`) ai **Siti autorizzati** del widget, nella console. Nelle impostazioni del widget si configura anche la schermata iniziale: un avviso facoltativo in alto (un disservizio, gli orari di apertura nei giorni festivi) e fino a sei link (centro assistenza, pagina sullo stato del servizio, modulo di contatto) sotto le domande suggerite. Il loader pesa circa 7,5 KB compresso con gzip; l'interfaccia della chat (circa 57 KB compressa) si carica al primo utilizzo.

| Attributo | Significato |
|---|---|
| `data-widget-id` | Obbligatorio. |
| `data-locale` | Lingua dell'interfaccia (sono incluse `en`, `zh`, `it`, `es`, `fr`, `de`, `ja`, `pt`; qualsiasi altra con i tuoi `strings`, vedi più avanti). Se manca, si usa la lingua predefinita del widget, poi quella della pagina (`<html lang>`), poi quella del browser del visitatore. Le risposte seguono sempre la lingua dell'utente. Con le lingue che si scrivono da destra a sinistra (arabo, ebraico, persiano, urdu...) la finestra si dispone a specchio. |
| `data-position` | `bottom-right` (in basso a destra) o `bottom-left` (in basso a sinistra). |
| `data-accent-color` | Colore esadecimale, ad esempio `#0f766e`, oppure `auto` per usare il colore istituzionale del sito (`--ga-brand`, `--bs-primary`, `--primary`, un pulsante `.btn-primary`, `<meta name="theme-color">`). |
| `data-accent-probe` | Elemento da cui leggere il colore istituzionale, nella forma `tag.class.class` (predefinito `.btn.btn-primary`; vuoto = nessuno). |
| `data-preset` | Stile grafico: `default`, `institutional` (pubblica amministrazione, aspetto Bootstrap Italia), `minimal` o `rounded`. Ogni dettaglio si regola con le variabili CSS: vedi [docs/theming.md](docs/theming.md). |
| `data-mode` | `light` (chiaro), `dark` (scuro) o `auto`. |
| `data-icon` | Icona del pulsante e dell'intestazione della chat: `chat` (predefinita), `help`, `support` o `sparkle`. |
| `data-icon-url` | Un'icona o un logo quadrato tuo (indirizzo https) al posto di un'icona integrata. |
| `data-launcher-label` | Testo accanto all'icona sul pulsante, ad esempio `Chiedi a noi`, perché i visitatori lo notino. |
| `data-teaser` | Un breve messaggio che compare accanto al pulsante dopo qualche secondo, una volta per visita, ad esempio `Hai domande sul tuo ordine? Chiedi pure.` |
| `data-teaser-delay` | Secondi prima che compaia il messaggio (predefinito 8). |
| `data-launcher="false"` | Nasconde il pulsante fluttuante: la chat si apre da un elemento della tua interfaccia. |
| `data-open` | Apre la chat al caricamento della pagina. |
| `data-page-context="false"` | Non invia l'indirizzo e il titolo della pagina insieme alle domande. In ogni caso vengono inviati solo origine e percorso, mai la query string. |
| `data-message-content="false"` | Esclude il testo della risposta dall'evento `message` (statistiche senza contenuti). |
| `data-target="#help"` | Modalità integrata: la chat compare dentro quell'elemento (ne prende le dimensioni, è sempre aperta, non c'è il pulsante fluttuante), ad esempio in una pagina di assistenza o nella barra laterale di un'applicazione. |
| `data-z-index` | Livello di sovrapposizione del pulsante (da `0` a `2147483647`). Predefinito: l'impostazione del widget, poi quella dello stile (`institutional`: 1035, sopra le barre fisse di Bootstrap, sotto le sue finestre modali), altrimenti 2147483000. |
| `data-z-index-open` | Livello di sovrapposizione della chat aperta (da `0` a `2147483647`). Predefinito: l'impostazione del widget, altrimenti 2147483646, sopra gli strumenti per l'accessibilità e i banner dei cookie. |
| `data-offset-x`, `data-offset-y` | Distanza in pixel (da `0` a `400`) dal lato e dal fondo della finestra, ad esempio `data-offset-y="96"` per non coprire il pulsante «Torna su». Predefinito: l'impostazione del widget, altrimenti 20. |
| `data-launcher-shape` | Pulsante fluttuante `circle` (rotondo) o `square` (quadrato, con angoli di 4px). Predefinito: l'impostazione del widget, poi quella dello stile (rotondo). |
| `data-storage` | `session` conserva la conversazione del visitatore solo fino alla chiusura della scheda (computer condivisi di biblioteche e uffici); `local` (predefinito) la conserva da una visita all'altra. Predefinito: l'impostazione del widget. |
| `data-nonce` | Nonce per gli elementi `<style>` del widget nei browser che non supportano i «constructed stylesheets», nelle pagine la cui CSP lo richiede. Predefinito: il `nonce` dello script del loader. Vedi [docs/security.md](docs/security.md#host-pages-and-content-security-policy). |
| `data-api-base` | Origine dell'API, se è diversa dal server che fornisce `loader.js`. |

L'API JavaScript è disponibile non appena il loader è in esecuzione (le chiamate restano in coda finché l'interfaccia non è caricata). Il codice che potrebbe essere eseguito prima del loader può accodare le chiamate in un array, che vengono eseguite appena il loader è installato: `window.MAiA = window.MAiA || []; MAiA.push(["on", "ready", fn], ["open"]);` (`push` continua a funzionare anche dopo).

```js
MAiA.open();                       // also: close(), toggle()
MAiA.ask("How do I export my data?");
const hits = await MAiA.search("export data"); // knowledge search, no AI answer
MAiA.showHelp({ query: "export" });  // help center tabs: search, or { articleId: hits[0].documentId }
MAiA.setContext({ attributes: { plan: "pro", page: "billing" } });
MAiA.identify(async () => (await fetch("/api/assistant-token")).text());
MAiA.on("message", (m) => analytics.track("assistant_answer", m));
MAiA.on("handoff", ({ conversationId }) => openSupportChat(conversationId));
MAiA.on("feedback", (f) => analytics.track("assistant_feedback", f)); // also: "reset" (new conversation)

// Let the assistant use something only the page knows or can do.
MAiA.registerTool({
  name: "get_cart",
  description: "Items in the visitor's shopping cart.",
  handler: async () => store.cart.items(),
});
```

`MAiA.on("error", ({ code, message, requestId }) => …)` segnala gli errori; `requestId` corrisponde a quello registrato nei log del server.

Mentre un amministratore tiene sospeso il widget, `MAiA.open()` e `MAiA.ask()` aprono la chat sulla schermata di sospensione (nessuna domanda viene inviata) e `MAiA.search()` fallisce con un errore il cui `code` è `widget_paused` ([sospendere un widget](docs/api.md#pausing-a-widget)).

Le single-page application (React, Vue, Svelte, Angular…) possono impostare `window.MAiAConfig = { widgetId: "wgt_…" }` e inserire lo script una sola volta. Vedi [examples/](examples/).

`MAiAConfig.strings` sostituisce qualsiasi testo del widget, per una lingua non inclusa o per usare una formulazione tua, ad esempio `{ locale: "ar", strings: { askQuestion: "اطرح سؤالاً", searchHelp: "ابحث في المساعدة" } }`. Le chiavi sono quelle dei testi inglesi integrati ([packages/widget/src/i18n/en.ts](packages/widget/src/i18n/en.ts)); quelle mancanti vengono prese dalla prima lingua inclusa nello stesso ordine (`data-locale`, lingua predefinita del widget, pagina, browser), altrimenti dalla lingua dei testi del widget, altrimenti dall'inglese. L'etichetta IA sotto ogni risposta non si può modificare. Messaggio di benvenuto, domande suggerite, testo segnaposto e avvertenza si impostano per ciascun assistente nella console.

## Utenti autenticati

I visitatori anonimi vedono solo i contenuti con il tag `public`. Per riconoscere un utente, il tuo **backend** firma un JWT HS256 con il segreto di identità del widget:

```json
{ "sub": "user-123", "exp": 1767225600, "name": "Ada", "groups": ["staff"] }
```

`exp` deve cadere al massimo un'ora dopo. Gli utenti ricevono i tag di accesso `public`, `users` e ogni gruppo indicato in `groups`. Va bene qualsiasi linguaggio con una libreria JWT; in [docs/identity.md](docs/identity.md) ci sono esempi per Node.js, Python, Go, Java, C#, Ruby e Rust.

Ogni widget stabilisce anche **chi può usare l'assistente**: tutti (impostazione predefinita) oppure solo gli utenti autenticati (`access: "signed-in"`, con una pagina di accesso e un messaggio facoltativi). Nel secondo caso le sessioni anonime vengono rifiutate (403 `sign_in_required`) e chi non ha effettuato l'accesso vede, al posto della chat, una breve schermata che lo invita ad accedere: così si contengono il traffico e i costi del modello. Vedi [docs/identity.md](docs/identity.md#who-can-use-the-assistant-access-mode).

## Base di conoscenza

- **Sito web, sitemap o [llms.txt](https://llmstxt.org)**: letti in background con un sistema di download protetto contro gli attacchi SSRF (le reti private sono bloccate, salvo `INGEST_ALLOW_PRIVATE_NETWORKS=true`; per modelli, webhook, server MCP, azioni e single sign-on vale `OUTBOUND_ALLOW_PRIVATE_NETWORKS`, vedi [configurazione](docs/configuration.md)), su richiesta o a intervalli regolari (ogni 6 ore, ogni giorno, ogni settimana…). Una fonte di tipo sito web segue i link a partire da una pagina iniziale, restando sullo stesso sito e nella stessa cartella, e rispetta `robots.txt` e `noindex`/`nofollow`. Vengono lette pagine HTML, Markdown, di testo, PDF e Word; le pagine che spariscono vengono rimosse, mentre una pagina che non risponde solo questa volta (un timeout, un errore del server) conserva ciò che aveva. Negli aggiornamenti successivi vengono rimandati `ETag`/`Last-Modified` della pagina, così le pagine che il sito indica come invariate (304) non vengono né scaricate né rilette.
- **File**: carica file PDF, Word (.docx), Markdown, HTML o di testo dalla console oppure con `POST /v1/admin/sources/{id}/files` (multipart). Se carichi di nuovo un file con lo stesso nome, sostituisce quello precedente.
- **API JSON**: una fonte di tipo `api` legge a intervalli regolari un'API REST (notizie, eventi, servizi, prodotti…) e salva ogni elemento come documento. Nelle sue impostazioni si indicano dove si trova l'elenco, quali campi formano titolo, testo, indirizzo e date, e come si passa da una pagina all'altra (numero di pagina, offset, cursore o URL della pagina successiva); le intestazioni della richiesta, come una chiave API, vengono salvate cifrate. Gli elementi tolti dall'API vengono rimossi dopo un aggiornamento che ha letto tutte le pagine. Vedi [docs/knowledge.md](docs/knowledge.md#api-sources-json).
- **Invio dai tuoi sistemi**: `PUT /v1/admin/sources/{id}/documents` su una fonte manuale, con `{ title, content, url?, externalId? }`, da un CMS, da un sistema di ticketing, dalla generazione della documentazione o da uno script. Se il contenuto non è cambiato non succede nulla; `DELETE /v1/admin/sources/{id}/documents?externalId=...` rimuove un documento in base al tuo identificativo.
- **Risposte verificate**: domande con la risposta controllata dalla tua redazione (una FAQ, un importo fissato da un regolamento, la formulazione corretta su un tema delicato). Quando la ricerca associa la domanda di un visitatore a una di esse, l'assistente risponde a partire da quella, le dà la precedenza sulle altre fonti e il widget indica la fonte come verificata. Si scrivono nella console, si importano ed esportano in CSV, si salvano direttamente da una conversazione (**Correggi questa risposta**) o da una lacuna nei contenuti nella pagina **Analisi**, oppure con `PUT /v1/admin/sources/{id}/answers`. L'associazione avviene tramite la ricerca: aggiungi come righe in più gli altri modi in cui le persone fanno la domanda; con un modello di embedding vengono riconosciute anche le domande formulate in modo diverso.
- **Tag di accesso**: su ogni fonte stabiliscono chi può ricevere risposte basate su di essa. Se li cambi, vengono riapplicati a tutto ciò che è già salvato.

## Strumenti e inoltro a un operatore

- **Azioni HTTP**: descrivi una volta un endpoint (metodo, URL con segnaposto, JSON Schema dei suoi argomenti, intestazioni segrete) e collegalo agli assistenti. Le richieste sono firmate con HMAC, così la tua API può verificarle; l'identità degli utenti autenticati viene trasmessa; le azioni rischiose chiedono prima conferma al visitatore.
- **Strumenti della pagina**: funzioni registrate dalla pagina che ospita il widget ed eseguite nel browser del visitatore.
- **Ricerca in più passaggi**: prima di rispondere, il modello può cercare di nuovo nella base di conoscenza con query migliori.
- **Inoltro a un operatore**: un pulsante «Parla con un operatore» e uno strumento a disposizione del modello. La conversazione attende nella console, in **Richieste all'operatore**, che una persona la prenda in carico; un webhook può inviare la trascrizione e un riepilogo al tuo helpdesk, e il widget può mostrare un link alla tua pagina di assistenza.
- **Server MCP**: collega server MCP remoti e scegli quali strumenti può usare ciascun assistente. Un assistente usa uno strumento solo dopo che un proprietario o un amministratore, con il suo accesso alla console, lo ha approvato in *Server MCP → Strumenti* (**Approva** su ogni strumento, oppure **Approva tutti i … in attesa**), e di nuovo ogni volta che il server lo modifica; una chiave di amministrazione vede gli strumenti ma non può approvarli.

Guida completa, con il codice di verifica: [docs/tools.md](docs/tools.md). MCP: [docs/mcp.md](docs/mcp.md).

## Modelli

Con le sole variabili d'ambiente gli alias vengono creati automaticamente (`standard`, `fast`, `private`), ciascuno con la modalità offline come ultima possibilità. Per il pieno controllo, indica in `MODELS_CONFIG` un file JSON come [config/models.example.json](config/models.example.json). Un altro modello subentra solo prima del primo token, quindi una risposta non mescola mai due modelli. Dettagli: [docs/configuration.md](docs/configuration.md).

## API

- API pubblica della chat: sessioni, conversazioni, esecuzioni (run), eventi SSE con ripresa tramite `Last-Event-ID`, annullamento, valutazioni.
- Server MCP: `POST /mcp` (ricerca nei contenuti, risposte basate sulle fonti, documenti).
- API di amministrazione: assistenti, widget, base di conoscenza, azioni, server MCP, webhook, conversazioni (con esportazione e cancellazione), panoramica, analisi, consumi, modelli, chiavi API, impostazioni, registro delle attività, utenti e single sign-on.
- Descrizione leggibile dalle macchine: `GET /openapi.json`. Introduzione: [docs/api.md](docs/api.md).

## Architettura

```
host page ── loader.js (~7.5 KB gzipped) ──lazy──> chat UI (Shadow DOM)
                │ HTTPS + SSE (/v1, versioned)
                ▼
          Node.js server (Hono)
   sessions · runs · retrieval · model router · crawler · admin
                │
                ▼
     Postgres + pgvector (data, search, rate limits, job queue, run events)
```

Ogni esecuzione scrive i propri eventi in Postgres e li annuncia con `NOTIFY`, così qualsiasi istanza può servire qualsiasi flusso e i client riprendono senza perdere nulla. Altri dettagli in [docs/architecture.md](docs/architecture.md) e nei documenti delle decisioni di progetto in [docs/adr/](docs/adr/).

## Sviluppo

Requisiti: Node.js 22.19 o successivo (provato con le versioni 22 e 26), pnpm 10 (`npm install -g pnpm@10`, oppure `corepack enable` con Node.js 24 e precedenti), Docker (per Postgres).

```bash
./scripts/dev.sh          # Postgres in Docker, build, seed, server with auto-reload on :8787
pnpm test                 # unit tests
pnpm test:db              # + API tests against Postgres (TEST_DATABASE_URL, default .../m_ai_a_test; any OS)
pnpm openapi > openapi.json
```

Struttura del repository:

```
packages/protocol   wire schemas and types (zod), the single source of truth
packages/widget     loader + chat UI, plain TypeScript, built with esbuild
apps/server         API server, admin console (static/), migrations
```

## Sicurezza

Elenco delle origini autorizzate per ogni widget, richieste degli strumenti e webhook firmati, argomenti degli strumenti validati con JSON Schema, conferma per le azioni rischiose, oscuramento facoltativo dei dati personali, conservazione e cancellazione dei dati, token di sessione di breve durata, token utente HS256 con durata massima limitata, segreti cifrati a riposo (AES-256-GCM), chiavi di amministrazione salvate come hash, limiti di frequenza delle richieste e limiti giornalieri di token, difese contro la prompt injection nei testi recuperati, visualizzazione sicura del Markdown (nessun `innerHTML` con l'output del modello), protezione dagli attacchi SSRF nella lettura dei siti. Vedi [SECURITY.md](SECURITY.md) e [docs/security.md](docs/security.md). Per una valutazione privacy (che cosa viene salvato, dove vanno i dati, conservazione, richieste di accesso e di cancellazione): [docs/privacy.md](docs/privacy.md).

## Versioni

Versionamento semantico, attualmente `1.0.x`. In tutta la serie 1.x il protocollo `/v1` resta retrocompatibile.

## Licenza

[Apache-2.0](LICENSE)
