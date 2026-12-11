# Integrazione nel sito

Come inserire la chat in un sito web e provarla prima che la vedano i visitatori. È pensata per chi gestisce il sito: il gruppo web, un redattore che può modificare i modelli di pagina, oppure il fornitore del sito. Quasi tutto si fa con un copia e incolla; le parti che richiedono uno sviluppatore sono segnalate.

Indice: [Che cosa serve](#che-cosa-serve) · [Inserire il codice](#1-inserire-il-codice) · [Siti in PHP](#siti-in-php) · [Opzioni](#opzioni-nella-pagina) · [Contesto della pagina](#contesto-della-pagina) · [Utenti autenticati](#utenti-autenticati) · [Content Security Policy](#content-security-policy) · [Banner dei cookie, livello e posizione](#banner-dei-cookie-livello-e-posizione) · [Prove prima della pubblicazione](#prove-prima-della-pubblicazione) · [Codice precedente](#pagine-con-il-codice-di-una-versione-precedente) · [Rimozione](#rimozione)

## Che cosa serve

Dall'amministratore della console ti servono:

1. **Il codice**, che trovi in **Pubblicazione → Widget → Incorpora**. Ha questo aspetto, con l'indirizzo del vostro server e l'identificativo del widget:

   ```html
   <script src="https://assistente.example.com/widget/loader.js" data-widget-id="wgt_…" async></script>
   ```

2. **L'indirizzo del sito tra i Siti autorizzati del widget** (**Widget → Modifica**). Va scritto con solo protocollo e dominio, ad esempio `https://www.example.com`, senza il percorso di una pagina. Inserisci tutti gli indirizzi in cui la chat deve comparire: con e senza `www` se il sito risponde a entrambi, e il sito di prova o di collaudo. Se l'indirizzo manca, la chat semplicemente non compare.

3. Solo se la chat è riservata agli utenti autenticati: il **segreto di identità** del widget e uno sviluppatore (vedi [Utenti autenticati](#utenti-autenticati)).

## 1. Inserire il codice

Incolla il codice subito prima di `</body>` in ogni pagina in cui deve comparire la chat. Di solito basta farlo una volta, nel piè di pagina o nel modello comune del sito. In un CMS usa l'impostazione per il «codice personalizzato», gli «script nel piè di pagina» o simili.

```html
    …
    <script src="https://assistente.example.com/widget/loader.js" data-widget-id="wgt_…" async></script>
  </body>
</html>
```

Non serve altro. Il pulsante compare in basso a destra; la finestra della chat si carica solo la prima volta che il visitatore la apre, quindi la pagina non rallenta. La chat vive in un'area separata della pagina: gli stili del sito non la modificano e la chat non modifica il sito.

Aspetto, schermata iniziale, lingua e funzioni si impostano dalla console, non nel codice: gli amministratori possono cambiarli senza toccare il sito.

## Siti in PHP

Per i siti realizzati in PHP, il file `m_ai_a.php` in [examples/php](../../../examples/php/) scrive il codice in modo sicuro e permette di prendere le opzioni dalle vostre impostazioni o dal database. Copia il file nel progetto e, nel modello di pagina, prima di `</body>`:

```php
<?php require_once __DIR__ . '/m_ai_a.php'; ?>
<?php ga_widget(
    [
        'widgetId' => 'wgt_…',
        'locale'   => 'it',
        'offsetY'  => 96,        // tiene il pulsante sopra il pulsante «Torna su»
        'storage'  => 'session', // computer condivisi: dimentica la conversazione alla chiusura della scheda
    ],
    'https://assistente.example.com/widget/loader.js',
    $cspNonce ?? null            // il nonce CSP della pagina, se il sito lo usa
); ?>
```

Le opzioni sono quelle della tabella che segue, scritte in camelCase (`data-offset-y` diventa `offsetY`). Serve PHP 7.1 o successivo.

## Opzioni nella pagina

Puoi aggiungere attributi al tag `script`. Un attributo nella pagina prevale sull'impostazione salvata nella console: usalo solo quando una pagina ha bisogno di qualcosa di diverso.

| Attributo | A che cosa serve | Esempio |
| --- | --- | --- |
| `data-locale` | Lingua di pulsanti e messaggi della chat; altrimenti si usa la lingua predefinita del widget (quella dei testi scritti nella console), poi quella della pagina (`<html lang>`), poi quella del browser del visitatore (le risposte seguono sempre la lingua in cui scrive il visitatore) | `data-locale="it"` |
| `data-position` | Lato del pulsante | `data-position="bottom-left"` |
| `data-preset` | Stile: `default`, `institutional`, `minimal`, `rounded` | `data-preset="institutional"` |
| `data-accent-color` | Colore principale, oppure `auto` per usare il colore istituzionale del sito | `data-accent-color="#0066cc"` |
| `data-z-index` | Livello di sovrapposizione del pulsante (vedi [più avanti](#banner-dei-cookie-livello-e-posizione)) | `data-z-index="1000"` |
| `data-z-index-open` | Livello di sovrapposizione della chat aperta (vedi [più avanti](#banner-dei-cookie-livello-e-posizione)) | `data-z-index-open="2000"` |
| `data-offset-x`, `data-offset-y` | Distanza in pixel dal lato e dal fondo della finestra (da 0 a 400) | `data-offset-y="96"` |
| `data-storage` | `session`: dimentica la conversazione alla chiusura della scheda (computer condivisi) | `data-storage="session"` |
| `data-open` | Apre la chat al caricamento della pagina (per una pagina di assistenza) | `data-open` |
| `data-launcher="false"` | Nessun pulsante fluttuante: la chat si apre da un vostro pulsante con `MAiA.open()` | |
| `data-target` | Mostra la chat dentro un elemento della pagina invece che in una finestra fluttuante | `data-target="#assistenza"` |
| `data-page-context="false"` | Non invia indirizzo e titolo della pagina insieme alle domande | |

L'elenco completo, per gli sviluppatori, è nel [README](../../../README.it.md#inserire-il-widget-nel-sito) principale e, in inglese, in [theming](../../theming.md).

Un vostro pulsante che apre la chat o fa direttamente una domanda:

```html
<button type="button" onclick="MAiA.open()">Chiedi all'assistente</button>
<button type="button" onclick="MAiA.ask('Come reimposto la password?')">Password dimenticata?</button>
```

## Contesto della pagina

Insieme a ogni domanda la chat invia l'**indirizzo della pagina** e il suo **titolo**, così l'assistente sa dove si trova il visitatore. L'indirizzo viene conservato senza la parte dopo il `?` (la query string), che spesso contiene numeri di pratica o codici di accesso. Evita comunque dati personali nel percorso delle pagine.

Uno sviluppatore può aggiungere alcune etichette utili all'assistente, ad esempio la sezione del sito:

```html
<script>
  window.MAiA = window.MAiA || [];
  MAiA.push(["setContext", { attributes: { sezione: "pagamenti", profilo: "imprese" } }]);
</script>
```

Al massimo 20 etichette, con valori testuali brevi. Non inserire mai nomi, indirizzi e-mail, codici fiscali o altri dati personali: vengono salvati con la conversazione e inviati al modello di IA. Per non inviare né indirizzo né titolo, aggiungi `data-page-context="false"` al tag `script`.

## Utenti autenticati

Serve in due casi:

- il widget è impostato su **Solo chi ha effettuato l'accesso** (**Widget → Modifica → Chi può usare l'assistente**), oppure
- alcuni contenuti sono riservati agli utenti autenticati o a gruppi (tag di accesso diversi da `public`).

Come funziona: il vostro sito sa già chi ha effettuato l'accesso. Una piccola funzione sul vostro **server** crea per quella persona un token firmato di breve durata; la chat lo richiede e lo invia all'assistente. Il token è firmato con il **segreto di identità** del widget, mostrato una sola volta alla creazione del widget (un amministratore può generarne uno nuovo con **Rigenera il segreto**).

**Per gli sviluppatori.** Tre regole:

1. Il segreto di identità resta sul server. Non deve mai comparire nella pagina, nel JavaScript o in un repository pubblico.
2. Il token è un JWT HS256 con `sub` (l'identificativo dell'utente, obbligatorio), `exp` (scadenza, al massimo un'ora dopo, obbligatoria) e, facoltativi, `name` e `groups` (gruppi di accesso in minuscolo).
3. La pagina indica alla chat come ottenere il token, e glielo comunica di nuovo quando l'utente esce.

Nella pagina (in tutte le pagine, dopo l'accesso dell'utente):

```html
<script>
  window.MAiA = window.MAiA || [];
  MAiA.push(["identify", async () => {
    const res = await fetch("/api/assistant-token", { credentials: "include" });
    return res.ok ? res.text() : null; // null = utente non autenticato
  }]);
</script>
```

All'uscita dell'utente chiama `MAiA.identify(null)`. Il cambio di identità avvia una nuova conversazione, così nessuno vede la chat di un altro.

Un endpoint per il token in PHP semplice, ad esempio `/api/assistant-token`, che legge l'utente dalla sessione (adatta le due righe indicate):

```php
<?php
// Restituisce il token dell'utente autenticato, oppure 401 se nessuno ha effettuato l'accesso.
session_start();
$userId = $_SESSION['user_id'] ?? null;                 // da adattare: l'identificativo utente della vostra sessione
if ($userId === null) { http_response_code(401); exit; }
$secret = getenv('ASSISTANT_IDENTITY_SECRET');          // da adattare: dove conservate il segreto di identità

function ga_b64url($data) { return rtrim(strtr(base64_encode($data), '+/', '-_'), '='); }
$now = time();
$head = ga_b64url(json_encode(['alg' => 'HS256', 'typ' => 'JWT']));
$body = ga_b64url(json_encode(['sub' => (string) $userId, 'iat' => $now, 'exp' => $now + 600]));
$sig  = ga_b64url(hash_hmac('sha256', "$head.$body", $secret, true));

header('Content-Type: text/plain');
header('Cache-Control: no-store');
echo "$head.$body.$sig";
```

Esempi per Node.js, Python, Go, Java, C#, Ruby e Rust si trovano in [identity](../../identity.md) e in [examples/token-endpoint](../../../examples/token-endpoint/).

Che cosa vedono i visitatori con **Solo chi ha effettuato l'accesso**:

- se hanno effettuato l'accesso: la chat come sempre;
- se non l'hanno effettuato: il pulsante compare comunque; aprendolo leggono «Per usare l'assistente accedi al sito.» (o il vostro messaggio) e, se l'amministratore ha indicato la pagina di accesso, un pulsante **Accedi** che la apre nella stessa scheda. Non c'è un campo in cui scrivere.

## Content Security Policy

Se il sito invia un'intestazione Content Security Policy, autorizza il server dell'assistente (sostituisci l'indirizzo con il vostro):

```text
script-src  'self' https://assistente.example.com
connect-src 'self' https://assistente.example.com
img-src     'self' blob:
```

- Se l'icona del widget è il **Logo dell'organizzazione**, aggiungi a `img-src` il server dell'assistente (`img-src 'self' blob: https://assistente.example.com`): il logo arriva da lì. Se l'amministratore ha scelto un'**Immagine da un indirizzo web**, aggiungi invece il dominio di quell'immagine, e quello dell'**Immagine animata**, se impostata. Se la policy blocca l'immagine, la chat mostra la sua icona predefinita (se blocca l'immagine animata, resta quella fissa).
- Con i browser attuali non serve nulla in `style-src` per la chat, né `'unsafe-inline'`.
- Se la policy usa i nonce, metti il nonce sul tag `script` (`nonce="…"`): la chat lo usa per ciò che carica. I browser molto vecchi, privi dei «constructed stylesheets», richiedono quel nonce anche in `style-src`.

Dettagli per gli sviluppatori: [security](../../security.md#host-pages-and-content-security-policy) (in inglese).

## Banner dei cookie, livello e posizione

- **Cookie.** La chat non imposta cookie. Nella memoria locale del browser conserva alcuni elementi, con chiavi che iniziano con `m-ai-a:` (quelli con il nome precedente del progetto, prima della 1.0.45, vengono spostati qui una volta): un identificativo casuale del visitatore, un token di sessione di breve durata, un segno di chi sono questi elementi, l'identificativo della conversazione aperta e gli avvisi mostrati in essa, la conferma di lettura dell'informativa, la lingua scelta nella chat, lo stato di una richiesta di parlare con una persona e di una risposta in corso; nella memoria della scheda, un segno che il messaggio di invito accanto al pulsante è già stato mostrato. Servono a ritrovare la conversazione; l'elenco completo, con lo scopo e la durata di ciascuno, è in [privacy e dati](privacy-e-dati.md#nel-browser-del-visitatore). Di solito i siti li indicano nella cookie policy come strumenti tecnici strettamente necessari, senza chiedere il consenso: decidilo con il vostro responsabile della protezione dei dati. Con `data-storage="session"` vengono cancellati alla chiusura della scheda (la traccia dei passaggi eseguiti nella pagina resta fino al primo caricamento della chat dopo un'ora).
- **Il banner dei cookie deve restare in primo piano.** Se il pulsante della chat copre il banner, o se un menu copre la chat, imposta il livello di sovrapposizione: **Widget → Modifica → Livello di sovrapposizione (z-index)**, oppure `data-z-index` nella pagina, con un valore inferiore a quello del banner e superiore a quello dell'intestazione fissa del sito. Lo stile `institutional` usa 1035, che nei siti basati su Bootstrap (come quelli realizzati con Bootstrap Italia) sta sopra le intestazioni fisse e sotto menu, finestre modali e banner dei cookie. Senza un valore, la chat sta sopra tutto.
- **La chat aperta resta in primo piano.** Quando il visitatore la apre, la chat sta sopra gli strumenti per l'accessibilità e i banner dei cookie, qualunque sia il livello del pulsante, così i loro pulsanti e suggerimenti non la coprono. Se un elemento del sito deve restare sopra la chat aperta, imposta **Widget → Modifica → Livello di sovrapposizione della chat aperta (z-index)**, oppure `data-z-index-open`, con un valore inferiore a quello dell'elemento.
- **Altri pulsanti fluttuanti.** Se il pulsante della chat si sovrappone a «Torna su», alla chat di un altro servizio o agli strumenti per l'accessibilità, spostalo con **Distanza dal lato** e **Distanza dal fondo** (oppure `data-offset-x` / `data-offset-y`), ad esempio 96 pixel dal fondo. La distanza dal lato vale anche sui telefoni, dove porta il pulsante verso il centro dello schermo: per usarla solo sugli schermi larghi, impostala invece nel foglio di stile del sito: `@media (min-width: 768px) { [data-m-ai-a] { --ga-offset-x: 96px } }`.
- **Stampa.** La chat viene nascosta quando si stampa la pagina.

## Prove prima della pubblicazione

Prova prima su un sito di prova o di collaudo il cui indirizzo sia tra i **Siti autorizzati**, poi sul sito pubblico. Prima ancora, l'assistenza tecnica può verificare il server dal proprio computer con il [controllo dell'installazione](../../operations.md#checking-a-deployment) (in inglese): tra l'altro conferma che il sito è tra i **Siti autorizzati** e che le risposte arrivano al browser parola per parola.

1. Il pulsante compare nelle pagine previste e solo lì.
2. Una domanda riceve una risposta che appare parola per parola, con fonti numerate che aprono le pagine giuste.
3. **Parla con un operatore** (se attivo) mostra il messaggio e la richiesta compare nella console, in **Richieste all'operatore**.
4. Il link all'informativa privacy in fondo alla chat apre la vostra informativa.
5. L'impaginazione del sito non cambia: menu, piè di pagina, banner dei cookie e altri pulsanti fluttuanti restano utilizzabili e non vengono coperti.
6. Da smartphone: la chat si apre a tutto schermo e il tasto **Indietro** del telefono la chiude.
7. Con la sola tastiera: Tab raggiunge il pulsante, Invio lo apre, Esc lo chiude. Con lo zoom al 200% resta utilizzabile.
8. La console per sviluppatori del browser (F12) non mostra errori della chat né violazioni della Content Security Policy.
9. Con **Solo chi ha effettuato l'accesso**: senza accesso compare il messaggio di accesso; dopo l'accesso si può usare la chat; dopo l'uscita il messaggio ricompare.

Comunica poi all'amministratore della console la data di pubblicazione, perché nei primi giorni segua con attenzione **Panoramica** e **Richieste all'operatore**.

## Pagine con il codice di una versione precedente

Prima della 1.0.45 i nomi erano diversi. Fino almeno alla 1.0.48 quelli vecchi funzionano ancora, tranne le classi dentro la chat (ultima riga), quindi di solito una pagina non va cambiata subito; passa ai nomi nuovi alla prossima modifica:

| Prima della 1.0.45 | Ora |
|---|---|
| `window.EmbedAssistant`, `window.EmbedAssistantConfig`, l'evento `embed-assistant:loaded` | `window.MAiA`, `window.MAiAConfig`, `m-ai-a:loaded` | <!-- alias until 1.0.48 -->
| `[data-embed-assistant]`, `data-ea-*`, `--ea-*` nel foglio di stile del sito | `[data-m-ai-a]`, `data-ga-*`, `--ga-*` ([temi](../../theming.md)) | <!-- alias until 1.0.48 -->
| `embed_assistant.php` e `ea_widget(...)` | `m_ai_a.php` e `ga_widget(...)` | <!-- alias until 1.0.48 -->
| `EA-Signature`, `EA-User-Id`... controllati dal vostro backend | `GA-Signature`, `GA-User-Id`... ([strumenti](../../tools.md)) | <!-- alias until 1.0.48 -->
| Classi dentro la chat (`ea-*`) usate da uno script o da un test end-to-end | `ga-*`, **senza alias**: vanno cambiate subito. Non erano un'interfaccia documentata; per lo stile della chat usa i token `--ga-*` e le varianti `data-ga-*` ([temi](../../theming.md)) | <!-- renamed in 1.0.45, no alias -->

Le conversazioni salvate nei browser dei visitatori passano da sole ai nomi nuovi. L'indirizzo `/widget/loader.js` e le opzioni `data-*` del tag script non sono cambiati.

## Rimozione

Per fermare la chat per un periodo senza toccare il sito (un incidente, una fonte che dà risposte sbagliate), l'amministratore della console può sospendere il widget (**Widget → Sospendi**). Con **Nascondi la chat** il pulsante non compare più nelle pagine caricate da quel momento, entro un minuto (chi aspetta ancora la risposta di una persona lo conserva), e la console del browser (F12) non mostra errori: se il pulsante manca e in F12 non c'è nulla, chiedi se il widget è sospeso. Un vostro pulsante che chiama `MAiA.open()` apre la chat sul messaggio di sospensione. Con **Mostra un avviso** la chat dice «L'assistente è sospeso per il momento. Riprova più tardi.» Lascia il codice nel sito: **Riprendi** riporta la chat entro un minuto ([Sospendere la chat](guida-amministratori.md#sospendere-la-chat)).

Per toglierla del tutto, elimina il tag `script` (o la chiamata `ga_widget(...)`). La chat sparisce al successivo caricamento della pagina. Le conversazioni restano nella console finché non scade il periodo di conservazione.
