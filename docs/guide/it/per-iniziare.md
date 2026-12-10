# Per iniziare

Questa guida è per chi prende in gestione l'assistente dopo l'installazione: amministratori, redattori dei contenuti e operatori. Non servono competenze tecniche. Quando un'attività richiede l'intervento di un tecnico, la guida lo indica con «rivolgiti all'assistenza tecnica», cioè alla persona o al fornitore che ha installato e gestisce il server.

Indice: [Che cos'è](#che-cosè) · [Le parti del sistema](#le-parti-del-sistema-in-parole-semplici) · [Come nasce una risposta](#come-nasce-una-risposta) · [Ruoli](#ruoli) · [Accesso alla console](#accesso-alla-console) · [Primi passi](#primi-passi-dopo-linstallazione) · [Parole da conoscere](#parole-da-conoscere)

## Che cos'è

È una chat sul tuo sito che risponde alle domande dei visitatori **usando i tuoi contenuti**: le pagine del sito, i documenti che carichi, i dati che arrivano dai tuoi sistemi e le risposte verificate dalla tua redazione. Ogni risposta indica le **fonti**, così il visitatore può aprire la pagina da cui proviene l'informazione e controllarla.

Quando l'assistente non è in grado di aiutare, il visitatore può chiedere di **parlare con un operatore**: una persona del tuo ufficio risponde nella stessa finestra di chat.

Che cosa non fa:

- non conosce ciò che non si trova nei tuoi contenuti: per impostazione predefinita risponde solo in base alle fonti e, se non trova nulla, lo dice;
- non vede pratiche, ordini o dati personali dei cittadini o dei clienti, a meno che l'assistenza tecnica non colleghi apposta questi sistemi;
- può sbagliare, come ogni sistema di intelligenza artificiale. La chat avvisa che le risposte sono generate dall'IA e invita a verificare le informazioni importanti.

## Le parti del sistema, in parole semplici

| Parte | Che cos'è | Chi se ne occupa |
| --- | --- | --- |
| **Widget** | Il pulsante e la finestra della chat sul sito. Per farlo comparire basta una riga di codice nelle pagine. | Il gruppo web inserisce il codice; gli amministratori ne curano l'aspetto dalla console |
| **Console di amministrazione** | La pagina web da cui si configura tutto, si leggono le conversazioni e si risponde ai visitatori. Il suo indirizzo termina con `/admin/`. | Amministratori, redattori, operatori |
| **Assistente** | Le istruzioni che stanno dietro la chat: di cosa si occupa, con che tono risponde, quali fonti usa, che cosa rifiuta, quando propone un operatore. | Amministratori |
| **Base di conoscenza** | Le fonti da cui nascono le risposte: pagine del sito, file caricati, elenchi prodotti dai tuoi sistemi (notizie, servizi, eventi, prodotti), risposte verificate dalla redazione. | Redattori |
| **Modelli di IA** | Il modello linguistico che scrive le risposte. Può essere fornito da un servizio esterno che colleghi tu (ad esempio Anthropic o un servizio compatibile con l'interfaccia di OpenAI) oppure funzionare su un server dell'ente o dell'azienda («modello locale»). Senza modello l'assistente funziona lo stesso, ma si limita a citare brani delle fonti. | Amministratori, con l'assistenza tecnica |
| **Server e database** | Dove tutto questo funziona e viene conservato. Appartengono alla tua organizzazione o al fornitore che gestisce il servizio per tuo conto. | Assistenza tecnica |

## Come nasce una risposta

1. Il visitatore scrive una domanda nella chat.
2. L'assistente cerca nella base di conoscenza i brani che quel visitatore è autorizzato a leggere.
3. Il modello di IA scrive la risposta a partire da quei brani e segnala le fonti con dei numeri, come [1] e [2].
4. Il visitatore legge la risposta e le fonti, può valutarla («Utile» / «Non utile») e può chiedere di parlare con un operatore.
5. La conversazione viene salvata nel tuo database, è consultabile dalla console e viene cancellata alla scadenza del periodo di conservazione che hai stabilito.

## Ruoli

Ogni persona che usa la console ha un ruolo e vede solo le pagine che quel ruolo consente.

| Ruolo nella console | Di solito | Può |
| --- | --- | --- |
| **Proprietario** | Il responsabile del servizio | Fare tutto, compresi la gestione degli altri proprietari, il single sign-on, il periodo di conservazione e l'eliminazione di un assistente o di un widget (con le loro conversazioni) |
| **Amministratore** | L'amministratore funzionale | Fare tutto, tranne ciò che è riservato ai proprietari: gestire i proprietari e le chiavi API con accesso completo di amministrazione, il provider del single sign-on, il periodo di conservazione, eliminare assistenti e widget |
| **Redattore** | Chi cura i contenuti | Gestire la base di conoscenza (fonti, file, risposte verificate); consultare assistenti, widget, conversazioni e analisi. Non può rispondere ai visitatori |
| **Analista** | Chi si occupa di statistiche e qualità | Consultare assistenti, widget, conversazioni e analisi; esportare le conversazioni |
| **Operatore** | Il personale di front office | Rispondere ai visitatori in **Richieste all'operatore**; consultare conversazioni, assistenti e widget |
| **Visualizzatore** | Il responsabile a cui servono solo i numeri | Consultare i valori di **Panoramica** e **Analisi** e la configurazione; niente conversazioni, né gli elenchi che riportano le parole dei visitatori |

Le pagine **Utenti e accesso**, **Registro delle attività** e **Impostazioni** sono riservate a **Proprietario** e **Amministratore**.

Ognuno accede con un account personale: con e-mail e password (proprietari e amministratori usano anche la verifica in due passaggi, con un'app di autenticazione o una passkey), oppure con il **single sign-on** del sistema di autenticazione della tua organizzazione, quando è configurato (vedi la [guida per gli amministratori](guida-amministratori.md#utenti-e-accesso)). Le **chiavi di amministrazione** sono codici lunghi che iniziano con `ga_admin_` (`ea_admin_` per le chiavi create prima della versione 1.0.45) e hanno tutti i permessi: usale solo per il primo accesso dopo l'installazione, per gli script e per le emergenze, e non condividerle.

## Accesso alla console

1. Apri nel browser l'indirizzo della console, ad esempio `https://assistente.example.com/admin/` (l'indirizzo esatto te lo comunica l'assistenza tecnica).
2. Scrivi **E-mail** e **Password** e premi **Accedi**. Se usi la verifica in due passaggi (proprietari e amministratori devono usarla; gli altri possono attivarla in **Il mio account**), inserisci il **Codice dell'app di autenticazione**, oppure premi **Usa una passkey**; se hai perso il telefono, **Usa un codice di recupero**. La prima volta usa il link per impostare la password che hai ricevuto via e-mail o dall'amministratore.
3. Se la tua organizzazione usa il single sign-on, premi **Accedi con single sign-on** ed entra con il tuo solito account di lavoro.
4. La chiave di amministrazione si inserisce da **Altri modi per accedere** → **Chiave di amministrazione** → **Accedi con la chiave**. In una nuova installazione, finché nessun account ha una password e non c'è il single sign-on, la pagina mostra subito la chiave: accedi con quella, poi invita te stesso come **Proprietario** in **Utenti e accesso**.
5. L'accesso resta solo in quella scheda del browser: chiudendo la scheda esci dalla console.
6. Per cambiare la lingua della console o passare dal tema chiaro a quello scuro, apri il menu con il tuo nome in basso a sinistra: **Lingua**, **Tema** e, con un account personale, **Il mio account** (password, verifica in due passaggi, sessioni). Nello stesso menu trovi **Esci**. Finché non ne scegli una, la console usa la lingua del browser se la conosce (italiano, inglese o cinese), altrimenti quella dell'installazione, altrimenti l'inglese.

Il menu a sinistra raggruppa le pagine: **Panoramica**; **Attività** (Richieste all'operatore, Conversazioni, Analisi); **Configurazione** (Assistenti, Modelli di IA, Base di conoscenza, Azioni, Procedure, Server MCP, Test di qualità); **Pubblicazione** (Widget, Webhook); **Amministrazione** (Utenti e accesso, Registro delle attività, Impostazioni).

## Primi passi dopo l'installazione

Segui quest'ordine. Il riquadro **Primi passi** della pagina **Panoramica** segna da solo come completati i primi cinque.

1. **Guarda la Panoramica.** Il riquadro **Primi passi** mostra che cosa manca ancora.
2. **Collega un modello di IA.** **Configurazione → Modelli di IA → Collega un modello**. Ti serve una chiave API del fornitore del modello oppure l'indirizzo del vostro server di modelli, che ti fornisce l'assistenza tecnica. Fino ad allora le risposte saranno solo citazioni tratte dalle fonti. Vedi [Modelli di IA](guida-amministratori.md#modelli-di-ia).
3. **Avvia la configurazione rapida.** **Configurazione rapida** (nella Panoramica o nella pagina **Assistenti**) chiede tre cose: a cosa servirà l'assistente (scegli il modello di partenza più vicino), l'indirizzo del sito e un nome. Crea una fonte che legge fino a 200 pagine del sito e le aggiorna ogni settimana, un assistente che risponde in base a quella fonte e un widget abilitato su quel sito, poi ti mostra il codice da inserire nelle pagine.
4. **Attendi la lettura del sito.** In **Configurazione → Base di conoscenza** lo stato della fonte passa da «in coda» ad «aggiornamento in corso» e infine ad «aggiornata», con il numero di documenti letti. Servono alcuni minuti.
5. **Prova la chat.** **Pubblicazione → Widget → Prova** apre una pagina di esempio con la tua chat. Fai dieci domande che i visitatori fanno davvero e controlla che le fonti indicate siano le pagine giuste.
6. **Controlla i testi dell'assistente.** In **Configurazione → Assistenti → Modifica** verifica il **Nome** (i visitatori lo vedono come titolo della chat), il **Messaggio di benvenuto**, le **Domande suggerite**, l'**Avvertenza** (la riga che informa che le risposte sono generate dall'IA) e l'**Inoltro a un operatore**.
7. **Sistema gli aspetti di privacy prima della pubblicazione.** Stabilisci per quanto tempo conservare le conversazioni (**Impostazioni → Elimina le conversazioni dopo (giorni)**; lo imposta il **Proprietario**), aggiungi il link all'informativa (**Widget → Modifica → Informativa privacy**) e leggi la [guida su privacy e dati](privacy-e-dati.md) con il tuo responsabile della protezione dei dati (RPD/DPO).
8. **Invita i colleghi.** **Amministrazione → Utenti e accesso → Invita**: ogni persona riceve un link per impostare la password (via e-mail, o da consegnarle tu), oppure accede con il single sign-on se è configurato. Assegna a ciascuno il ruolo minimo necessario.
9. **Prepara un test di qualità.** **Configurazione → Test di qualità → Nuova serie di test**, con 10-20 domande reali. Eseguilo dopo ogni modifica.
10. **Inserisci la chat nel sito.** Consegna al gruppo web il codice e la guida all'[integrazione nel sito](integrazione-sito.md). Parti da un sito di prova.
11. **Prendi un'abitudine.** Una volta alla settimana controlla **Panoramica** e **Analisi** e correggi ciò che segnalano (vedi la [routine settimanale](guida-amministratori.md#una-routine-settimanale)).

## Parole da conoscere

| Parola | Significato |
| --- | --- |
| **Alias** | Un nome, come `standard` o `fast`, con cui un assistente chiede un modello. A ogni alias corrisponde un elenco di modelli, provati in ordine. |
| **Token** | L'unità con cui i fornitori di modelli misurano e fatturano il testo: un breve frammento di parola, per cui una parola corrisponde spesso a uno o due token. |
| **Solo citazioni** | La modalità senza modello linguistico: l'assistente risponde riportando brani delle fonti. Entra in funzione se non c'è un modello collegato, se tutti i modelli hanno dato errore o se il widget ha esaurito il limite giornaliero di token. |
| **Limite giornaliero di token** | Il numero massimo di token che un widget può usare in un giorno, contati per ciascun widget separatamente. Una volta raggiunto, fino alla mezzanotte UTC le risposte sono solo citazioni. |
| **Risposta verificata** | Una domanda con la risposta scritta e controllata dalla redazione. Ha la precedenza sulle altre fonti e nella chat è contrassegnata come «Verificata dalla redazione». |
| **Tag di accesso** | Etichette assegnate a una fonte che stabiliscono chi può ricevere risposte basate su di essa: `public` per tutti, `users` per gli utenti autenticati, altri tag per i gruppi definiti dal tuo sito. |
| **Inoltro a un operatore** | La richiesta del visitatore di parlare con una persona. Le richieste arrivano in **Richieste all'operatore**. |
| **Siti autorizzati** | Gli indirizzi dei siti in cui un widget può comparire. Altrove la chat non si carica. |
| **Conservazione** | Il numero di giorni per cui si conservano le conversazioni prima della cancellazione definitiva. |
| **Serie di test** | Un elenco di domande di prova con ciò che una buona risposta deve contenere, da eseguire dopo ogni modifica (pagina **Test di qualità**). |
| **Aggiornamento della fonte** | La nuova lettura di una fonte per recepire le modifiche, manuale o programmata. |

Per proseguire: la [guida per gli amministratori](guida-amministratori.md), la [guida per gli operatori](guida-operatori.md) oppure [problemi e soluzioni](problemi-e-soluzioni.md).
