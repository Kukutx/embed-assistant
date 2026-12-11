# Problemi e soluzioni

Sintomo, causa probabile, che cosa fare. Per amministratori e operatori. Parti da ciò che vedi; se le indicazioni non bastano, leggi [quando rivolgersi all'assistenza tecnica](#quando-rivolgersi-allassistenza-tecnica).

Due punti della console aiutano in quasi tutti i casi:

- **Panoramica → Stato e previsioni**: avvisi in parole semplici, con l'indicazione di che cosa fare.
- **Conversazioni → (una conversazione) → Dettagli** accanto a una risposta: quale modello ha risposto, quanto tempo ha impiegato, quali estratti ha letto, eventuali errori.

Indice: [Risposte](#risposte) · [Modelli e costi](#modelli-e-costi) · [Base di conoscenza](#base-di-conoscenza) · [La chat nel sito](#la-chat-nel-sito) · [Test di qualità](#test-di-qualità) · [Richieste all'operatore](#richieste-alloperatore) · [Console](#console) · [Assistenza tecnica](#quando-rivolgersi-allassistenza-tecnica)

## Risposte

### L'assistente dice di non aver trovato nulla, o di non sapere

Che cosa vede il visitatore: una risposta come «Non ho trovato nulla su questo argomento nelle fonti che posso consultare…», oppure l'assistente che dichiara di non avere l'informazione.

| Causa probabile | Che cosa fare |
| --- | --- |
| L'informazione non è nelle fonti | **Base di conoscenza → Prova la ricerca** con la stessa domanda. Se non esce nulla di pertinente, aggiungi la pagina o una risposta verificata (**Analisi → Lacune nei contenuti → Scrivi la risposta**) |
| La fonte esiste ma non è selezionata nell'assistente | **Assistenti → Modifica → Fonti** |
| La fonte è riservata (tag di accesso diversi da `public`) e il visitatore non ha effettuato l'accesso | Controlla la colonna **Accesso** della fonte: le informazioni pubbliche vanno etichettate `public` |
| La pagina non è stata letta (protetta da login, costruita solo con JavaScript, fuori dalla cartella di partenza, oltre il **Numero massimo di pagine**) | Cercala in **Documenti** della fonte; vedi [Una fonte non si aggiorna](#una-fonte-non-si-aggiorna-o-mancano-delle-pagine) |
| I visitatori usano parole diverse da quelle delle pagine | Aggiungi quelle formulazioni come righe in più nella domanda di una risposta verificata |

### Risposte sbagliate o superate

| Causa probabile | Che cosa fare |
| --- | --- |
| La pagina stessa è superata, o una pagina più vecchia dice altro | Correggi la pagina del sito, poi usa **Aggiorna ora** sulla fonte; oppure scrivi una risposta verificata, che ha la precedenza |
| La fonte non è stata riletta dopo la modifica | **Base di conoscenza → Aggiorna ora**; imposta **Aggiornamento automatico** su **Ogni giorno** |
| **Rispondi solo in base alle fonti** non è selezionato, quindi il modello usa anche conoscenze generali | Selezionalo nell'assistente |
| Il modello ha interpretato male estratti corretti | **Dettagli** sulla risposta: se in **Fonti usate** ci sono gli estratti giusti, scrivi una risposta verificata con **Correggi questa risposta** oppure chiarisci le istruzioni |

### Risposte lente

Che cosa vede il visitatore: «Preparo la risposta…» a lungo, prima delle prime parole.

| Causa probabile | Che cosa fare |
| --- | --- |
| Un modello lento o sovraccarico (capita spesso con i modelli locali senza scheda grafica) | **Panoramica → Stato e previsioni → Attesa delle prime parole**. Scegli un modello più veloce, oppure chiedi all'assistenza tecnica di aumentare le risorse |
| Il modello principale va in errore e il successivo subentra dopo un'attesa | Guarda **Risposte di riserva**; vedi [i modelli di riserva](#modelli-di-riserva-risposte-da-un-altro-modello) |
| Molti visitatori contemporaneamente | I visitatori possono leggere «In questo momento l'assistente è molto richiesto. Riprova tra qualche secondo.» Se succede spesso, avvisa l'assistenza tecnica |

### Le risposte sono solo citazioni

Che cosa vede il visitatore: «Ecco cosa ho trovato nelle fonti disponibili:» seguito da alcuni brani, invece di una risposta scritta.

| Causa probabile | Che cosa fare |
| --- | --- |
| Non è collegato nessun modello linguistico | **Modelli di IA → Collega un modello** |
| Il widget ha esaurito il limite giornaliero di token (avviso «… ha esaurito il limite di token di oggi») | Tutto torna normale alla mezzanotte UTC. Se succede spesso, alza il **Limite giornaliero di token** in **Widget → Modifica** (o il valore predefinito in **Impostazioni**) |
| Tutti i modelli sono andati in errore (chiave rifiutata, credito esaurito, fornitore non disponibile) | **Modelli di IA → Prova** su ogni modello; vedi più avanti |

### «Al momento l'assistente non è disponibile» o «Il servizio di intelligenza artificiale non è al momento disponibile»

| Causa probabile | Che cosa fare |
| --- | --- |
| Il server si sta riavviando o aggiornando (da pochi secondi a un minuto) | Attendi e riprova |
| Nessun modello ha potuto rispondere e non è prevista la modalità «Solo citazioni» | **Modelli di IA → Prova**; risolvi il problema di chiave o di credito |
| Il server o il database non funzionano | Se dura più di qualche minuto, avvisa l'assistenza tecnica |

Altri messaggi che il visitatore può vedere: «La risposta ha richiesto troppo tempo. Riprova.» (modello troppo lento), «La risposta si è interrotta. Riprova.» (riavvio del server durante la risposta), «Hai inviato troppi messaggi in poco tempo…» (limite per visitatore, passa da solo), «Problema di rete…» (la connessione del visitatore).

«L'assistente è sospeso per il momento. Riprova più tardi.»: qualcuno del team ha sospeso il widget. In **Widget** la riga mostra **Sospeso**, da quando e chi l'ha sospeso; **Riprendi** lo riattiva ([sospendere la chat](guida-amministratori.md#sospendere-la-chat)).

## Modelli e costi

### Modelli di riserva: risposte da un altro modello

L'avviso della Panoramica dice «Il …% delle risposte è stato dato da un sistema di riserva». Quando il primo modello di un alias va in errore prima di scrivere, risponde automaticamente il successivo, fino alla modalità «Solo citazioni». Il visitatore non vede errori, ma le risposte possono peggiorare o diventare citazioni. L'avviso indica il modello e la causa:

| Causa indicata | Che cosa significa | Che cosa fare |
| --- | --- | --- |
| «la chiave API è stata rifiutata» | La chiave è sbagliata, revocata o scaduta | Crea una nuova chiave presso il fornitore; **Modelli di IA → Modifica → Chiave API**, **Prova la connessione**, **Salva** |
| «il credito dell'account è esaurito» | Credito prepagato o tetto di spesa raggiunto | Ricarica o alza il tetto nell'account del fornitore; poi **Prova** |
| «troppe richieste, oppure quota esaurita» | Limite di richieste o quota del fornitore | Chiedi al fornitore di alzarlo, oppure aggiungi un secondo modello per lo stesso alias |
| «il modello non è stato trovato sul server» | Nome del modello sbagliato, modello ritirato dal fornitore o non caricato sul server locale | **Carica i modelli del server** e scegline uno valido |
| «non ha risposto in tempo» / «il server del fornitore ha restituito errori» | Fornitore lento o in difficoltà | Di solito è temporaneo; se persiste, aggiungi un altro modello o passa a un altro |
| «non era raggiungibile» | Indirizzo sbagliato, problema di rete, server locale spento | Controlla l'indirizzo; per i server locali avvisa l'assistenza tecnica |

Dopo la correzione, **Prova** risponde **Funziona** e, con le risposte successive, l'avviso scompare (descrive il periodo scelto, quindi può volerci un po': passa a **7 giorni**).

### Il costo stimato non torna

È una stima: i token delle risposte moltiplicati per i prezzi che **tu** hai inserito in **Modelli di IA**. Non conta i piccoli compiti di supporto né i modelli senza prezzo («il costo reale è più alto»). Controlla che i prezzi siano per **milione** di token e nella valuta giusta. Il dato reale è quello della fattura del fornitore.

## Base di conoscenza

### Una fonte non si aggiorna, o mancano delle pagine

Guarda **Base di conoscenza**: la colonna **Stato** e l'errore riportato sotto.

| Che cosa vedi | Causa probabile | Che cosa fare |
| --- | --- | --- |
| **aggiornamento non riuscito** con un errore di rete o di tempo scaduto | Il sito o l'API non erano raggiungibili | Usa di nuovo **Aggiorna ora** più tardi; se si ripete, verifica che il sito sia online e poi avvisa l'assistenza tecnica |
| **aggiornamento non riuscito** con un riferimento a un indirizzo privato o bloccato | Il sito si trova nella vostra rete interna | Il server deve essere autorizzato a raggiungerlo: assistenza tecnica |
| **aggiornata** ma con pochi documenti | Pagina di partenza troppo specifica o troppo generica, **Numero massimo di pagine** troppo basso, pagine protette da login o costruite solo con JavaScript, pagine escluse dal `robots.txt` del sito | Cambia **URL** o **Numero massimo di pagine** (**Modifica**), oppure usa una fonte di tipo sitemap; le pagine protette da login si possono caricare come file |
| **aggiornata** ma con contenuti vecchi | **Aggiornamento automatico** è su **Solo manualmente** | Scegli **Ogni giorno**; premi subito **Aggiorna ora** |
| Fonte API: un messaggio (in inglese) come «… have no text in the body field …» | L'API è cambiata (un campo rinominato); per prudenza non è stato eliminato nulla | Mostra il messaggio a chi gestisce quel sistema; correggi i **Campi del contenuto** con **Modifica**, **Prova** e poi **Aggiorna ora** |
| Fonte API: **L'API elenca … elementi su …: non è stato eliminato nulla.** sotto lo **Stato** (oppure **L'API elenca … elementi; la fonte contiene … documenti** o **L'API non elenca più alcun elemento**), con **Accetta l'elenco più corto** | L'API elenca molti meno elementi dell'ultimo aggiornamento completo, o dei documenti che la fonte contiene (per esempio dopo che ne hai modificato le impostazioni), o nessuno; per prudenza non è stato eliminato nulla | Chiedi a chi gestisce quel sistema se l'elenco è davvero più corto (per esempio dati eliminati per legge). Se lo è, premi **Accetta l'elenco più corto**, controlla numeri e titoli e poi **Accetta e aggiorna ora**; altrimenti mostragli il messaggio |
| Fonte API: **L'ultimo aggiornamento si è fermato al numero massimo di elementi (…) e l'API ne elenca altri** | L'API pubblica più elementi del **Numero massimo di elementi**; gli altri non sono stati letti e per prudenza non è stato eliminato nulla | Aumenta il **Numero massimo di elementi** con **Modifica** (fino a 5000) e poi usa **Aggiorna ora**; per un elenco più lungo, chiedi all'assistenza tecnica di restringerlo con un filtro nell'**URL** |
| Fonte sitemap o llms.txt: **La sitemap elenca … pagine su …: non è stato eliminato nulla.** (oppure **llms.txt elenca …**, **… non elenca più alcuna pagina**), con **Accetta l'elenco più corto** | Il file elenca molte meno pagine dell'ultimo aggiornamento completo, o nessuna; per prudenza non è stato eliminato nulla | Controlla il sito: se quelle pagine sono state davvero tolte, premi **Accetta l'elenco più corto**, controlla numeri e titoli e poi **Accetta e aggiorna ora**; altrimenti chiedi a chi gestisce il sito di correggere la sitemap |
| **L'ultimo aggiornamento si è fermato al numero massimo di pagine (…) e ne ha trovate altre** (oppure **… e l'elenco ne contiene altre**) | Il sito, la sitemap o il llms.txt ha più pagine del **Numero massimo di pagine**; le altre non sono state lette e per prudenza non è stato eliminato nulla | Aumenta il **Numero massimo di pagine** con **Modifica** (fino a 5000) e poi usa **Aggiorna ora**; per una fonte sito web, in alternativa usa la pagina di partenza di una sezione più piccola |
| **L'indice della sitemap elenca più file sitemap di quanti ne legga un aggiornamento (50)** | Un sito grande divide la sitemap in molti file; gli altri non sono stati letti e per prudenza non è stato eliminato nulla | Aggiungi come fonti separate i file sitemap che ti servono |
| Fonte sito web: **Non è stato possibile leggere una sitemap indicata dal sito** (con il suo indirizzo) | La sitemap del sito ha risposto con un errore o non ha risposto; per prudenza le pagine elencate solo lì non sono state eliminate | Usa di nuovo **Aggiorna ora** più tardi; se continua a non riuscire, chiedi a chi gestisce il sito di correggere la sitemap |
| Fonte sito web: **Non è stato possibile leggere una pagina, quindi le pagine collegate solo da lì non sono state raggiunte** (oppure **… leggere … pagine …**) | Una pagina del sito ha risposto con un errore o non ha risposto; per prudenza le pagine sotto di lei non sono state eliminate | Usa di nuovo **Aggiorna ora** più tardi; se continua a succedere, chiedi a chi gestisce il sito perché alcune pagine non si aprono |
| Fonte sito web: **Non è stato possibile leggere la pagina di partenza** (con il suo indirizzo) | La pagina di partenza ha risposto con un errore, oppure il sito l'ha spostata; per prudenza non è stato eliminato nulla | Controlla l'**URL** con **Modifica**; se il sito ha spostato la pagina, inserisci il nuovo indirizzo |
| **Una pagina è troppo grande per essere letta per intero: …** (oppure **… pagine sono troppo grandi …**), con l'indirizzo della pagina (o di una di esse) | Una pagina contiene più di quanto legga un aggiornamento (8.388.608 caratteri di HTML, script, stili, commenti e noscript esclusi, 100.000 elementi o 200.000 testi tra i tag); nella base di conoscenza c'è solo la parte iniziale. In una fonte sito web, per prudenza, le pagine collegate solo dal resto non sono state eliminate, a meno che la pagina chieda di non seguire i suoi link | Se serve anche il resto, chiedi a chi gestisce il sito di dividere la pagina |
| Fonte sito web: **non riuscita**, e i dettagli tecnici dicono **robots.txt answered HTTP …** | Il file `robots.txt` del sito, che dice cosa si può leggere, ha risposto con un errore; non è stata letta nessuna pagina e non è cambiato nulla | Attendi: l'aggiornamento riprova da solo; se continua a non riuscire, chiedi a chi gestisce il sito di controllare il `robots.txt` |
| Fonte sito web: **non riuscita**, e i dettagli tecnici dicono **the site does not answer at …** | A quell'indirizzo non ha risposto nulla: l'indirizzo è sbagliato, il sito è spento, oppure un firewall non lascia entrare questo server. La causa è tra parentesi: **the connection was refused** (lì non risponde nessuno), **the name was not found** (il nome non esiste), **no answer in time** (nessuna risposta in tempo), **its TLS certificate could not be verified** (il certificato del sito non è valido), **the secure connection could not be set up** (la connessione sicura non è riuscita); una causa senza parole mostra il suo codice dopo **no connection**. Non è stata letta nessuna pagina e non è cambiato nulla | Controlla l'**URL** con **Modifica** e aprilo nel browser; l'aggiornamento riprova da solo. Se il sito si apre, chiedi a chi lo gestisce se lascia entrare questo server |
| Ferma a lungo su **in coda** o **aggiornamento in corso** | Un sito molto grande, oppure un server impegnato con altri aggiornamenti | Attendi; se dopo un'ora non cambia nulla, avvisa l'assistenza tecnica |

L'avviso della Panoramica «Non è stato possibile aggiornare la fonte …» ha lo stesso significato. Nel frattempo le risposte usano l'ultima copia letta; se non è mai stata letta nessuna pagina, l'avviso lo dice e l'assistente non ha contenuti da questa fonte finché un aggiornamento non riesce.

## La chat nel sito

### La chat non compare

| Causa probabile | Come verificarlo | Che cosa fare |
| --- | --- | --- |
| Il widget è sospeso con **Nascondi la chat** | In **Widget** la sua riga mostra **Sospeso** (anche in **Panoramica → Da controllare**) | Premi **Riprendi** quando il problema che ha portato alla sospensione è risolto; le pagine mostrano di nuovo il pulsante entro un minuto ([sospendere la chat](guida-amministratori.md#sospendere-la-chat)) |
| L'indirizzo del sito non è tra i **Siti autorizzati**, o è scritto in modo diverso (`http` invece di `https`, con o senza `www`, con un percorso) | Premi F12 nel browser, scheda **Console**: «[m-ai-a] widget unavailable on this site: config 403» | Aggiungi l'indirizzo esatto in **Widget → Modifica → Siti autorizzati**, attendi un minuto e ricarica la pagina |
| Identificativo del widget sbagliato nel codice, oppure widget eliminato | Lo stesso messaggio con 404 | Copia di nuovo il codice da **Widget → Incorpora** |
| Il codice non è presente in quella pagina | Visualizza il sorgente della pagina e cerca `loader.js` | Chiedi al gruppo web di inserirlo nel modello comune |
| La Content Security Policy del sito lo blocca | Messaggi nella console che citano «Content Security Policy» | Gruppo web: vedi [integrazione nel sito](integrazione-sito.md#content-security-policy) |
| Il pulsante è nascosto da un altro elemento o fuori dallo schermo | La chat si apre scrivendo `MAiA.open()` nella console | Imposta **Livello di sovrapposizione (z-index)** o le distanze in **Widget → Modifica** |
| La pagina è in cache (una versione vecchia senza il codice) | Compare dopo un ricaricamento forzato (Ctrl+F5) | Chiedi al gruppo web di svuotare la cache del sito |
| Il codice contiene `data-launcher="false"` | La chat si apre solo dal pulsante del sito | È il comportamento previsto: controlla quel pulsante |

Su un indirizzo non autorizzato non aprono nulla neppure `MAiA.open()` e i pulsanti del sito che aprono la chat. Se una chat già aperta dice «L'assistente non è disponibile in questa pagina.», l'indirizzo non è più autorizzato da dopo il caricamento della pagina: vedi la seconda riga.

### I visitatori vedono il messaggio di accesso

«Per usare l'assistente accedi al sito.», senza un campo in cui scrivere.

| Causa probabile | Che cosa fare |
| --- | --- |
| Il widget è impostato su **Solo chi ha effettuato l'accesso** e il visitatore non ha effettuato l'accesso | È il comportamento previsto. Se la chat deve essere aperta a tutti, scegli **Tutti i visitatori** in **Widget → Modifica** |
| Il visitatore ha effettuato l'accesso, ma il sito non lo comunica alla chat | Gruppo web: la pagina deve chiamare `MAiA.identify(…)` ([integrazione nel sito](integrazione-sito.md#utenti-autenticati)) |
| Il token del sito viene rifiutato: il segreto di identità è stato rigenerato, oppure il token dura più di un'ora | Gruppo web: usare il segreto attuale (dopo **Rigenera il segreto**) e una scadenza di al massimo un'ora |

### La chat copre il banner dei cookie, o un menu copre la chat

**Widget → Modifica → Livello di sovrapposizione (z-index)**: un valore inferiore a quello del banner dei cookie e superiore a quello dell'intestazione fissa del sito. Se il pulsante si sovrappone ad altri pulsanti fluttuanti, usa **Distanza dal lato** e **Distanza dal fondo**.

## Test di qualità

### Alcune domande non vengono superate

Apri **Risultati** dell'esecuzione: le verifiche di ogni domanda mostrano che cosa non ha funzionato.

| Verifica non superata | Causa probabile | Che cosa fare |
| --- | --- | --- |
| **Deve contenere** | Il dato manca nelle fonti, oppure la frase è troppo rigida | Leggi la risposta. Se il dato c'è con altre parole, riduci la frase al dato essenziale; se manca, correggi le fonti |
| **Deve citare** | Il titolo o l'indirizzo della pagina sono cambiati, oppure ha risposto un'altra pagina | Aggiorna **Deve citare**, oppure verifica con **Prova la ricerca** |
| **Comportamento atteso** | Ha risposto quando doveva rifiutare o passare a un operatore, o viceversa | Controlla gli argomenti bloccati e l'inoltro a un operatore dell'assistente |
| **Risposta di riferimento** (punteggio basso) | La risposta differisce nella sostanza da quella di riferimento | Confrontale; correggi le fonti o aggiorna la risposta di riferimento |
| **Risposta di riferimento** «(il modello di IA non ha assegnato un punteggio)» | Il modello che confronta le risposte non ha risposto, o ha risposto senza punteggio | Sono state confrontate le parole chiave. Se ha risposto, l'inizio della sua risposta compare tra virgolette: se succede spesso, chiedi all'assistenza tecnica di usare un altro modello per il confronto |
| «Questa domanda non è riuscita per un errore.» e nei **Dettagli tecnici** compare «timed out…» | Il modello è troppo lento per il test | Chiedi all'assistenza tecnica di alzare il tempo massimo o di eseguire meno domande alla volta |
| Molte domande segnate come «peggiorata» dopo una modifica | La modifica ha peggiorato le risposte | **Assistenti → Cronologia → Confronta** e, se serve, **Ripristina** la versione precedente |

I test e il confronto con le risposte di riferimento hanno bisogno di un modello linguistico: con le sole citazioni non possono dare punteggi attendibili.

## Richieste all'operatore

| Sintomo | Causa probabile | Che cosa fare |
| --- | --- | --- |
| Non arriva mai nessuna richiesta | **Parla con un operatore** è disattivato nell'assistente | **Assistenti → Modifica → Inoltro a un operatore** |
| In **Richieste all'operatore** si vedono le richieste ma mancano il pulsante **Prendi in carico** e il campo di risposta | Il ruolo della persona consente di leggere le richieste ma non di rispondere (**Redattore**, **Analista**) | Assegna il ruolo **Operatore** in **Utenti e accesso** |
| **Bozza con l'IA** dà errore | Nessun modello linguistico disponibile, oppure non ha risposto | Scrivi la risposta a mano; controlla **Modelli di IA** |
| Il visitatore vede ancora «In attesa di un operatore» | Nessuno ha ancora preso in carico o chiuso la richiesta, oppure la pagina del visitatore è offline | Prendila in carico o segnala come risolta in **Richieste all'operatore**: la sua chat si aggiorna appena torna in linea |
| Il visitatore vede un nome strano | In **Il tuo nome per i visitatori** è rimasto un valore indesiderato | Correggi il campo prima della risposta successiva; per un nome di ufficio, imposta **Nome del team mostrato ai visitatori** nell'assistente |
| Una richiesta risolta è tornata in **In attesa** | Il visitatore ha chiesto di nuovo un operatore, oppure qualcuno ha premuto **Restituisci all'assistente** (che la rimette in coda) | È normale; per chiuderla usa **Segna come risolta** |

## Console

| Sintomo | Causa probabile | Che cosa fare |
| --- | --- | --- |
| «E-mail o password errate, oppure troppi tentativi…» | E-mail o password sbagliate, oppure tentativi sospesi dopo molti errori | Controlla l'e-mail, attendi qualche minuto o usa **Password dimenticata?** (se la pagina lo mostra); un amministratore può premere **Sblocca** in **Utenti e accesso** |
| «Il tuo accesso è stato disattivato: chiedi a un proprietario o amministratore.» (dalla versione 1.0.46) | Un proprietario o un amministratore ha disattivato il tuo account. La pagina lo dice solo dopo la password giusta: chiunque altro riceve il messaggio precedente | Chiedi a un proprietario o a un amministratore: preme **Attiva** sulla tua riga in **Utenti e accesso** |
| «Il codice è errato. Controlla che l'ora del telefono sia giusta.» o «Troppi codici errati…» | Il codice dell'app di autenticazione è sbagliato o l'ora del telefono non è giusta; dopo 5 codici errati l'accesso si chiude | Correggi l'ora del telefono e ricomincia da **Torna all'accesso**; se hai perso il telefono, **Usa un codice di recupero**, oppure chiedi a un amministratore **Azzera verifica** |
| «Questo link è scaduto, è già stato usato o è stato sostituito…» | Il link per la password vale 72 ore (30 minuti per un reset), si usa una volta e un link nuovo annulla i precedenti | Chiedine uno nuovo a chi ti ha invitato |
| «Questa chiave è errata o è stata revocata…» | Chiave sbagliata o revocata | Accedi con e-mail e password (o con il single sign-on): la chiave serve solo per script ed emergenze. Se ti serve davvero, chiedi una chiave valida a un proprietario |
| Il single sign-on non ti fa entrare | Non sei stato invitato, l'e-mail è diversa, il dominio non è consentito, l'account è disattivato | Chiedi a un amministratore di controllare **Utenti e accesso** |
| Sei uscito dalla console senza volerlo | Hai chiuso la scheda (l'accesso resta solo in quella scheda), la sessione è scaduta o il tuo ruolo è cambiato | Accedi di nuovo |
| Un errore dopo aver premuto un pulsante | Il tuo ruolo non consente quell'operazione | Rivolgiti a un amministratore |
| Messaggi in inglese nella console in italiano | Alcuni messaggi di errore arrivano dal server in inglese | Annota il testo e, se serve, passalo all'assistenza tecnica |

## Quando rivolgersi all'assistenza tecnica

Rivolgiti all'assistenza tecnica quando:

- un avviso **urgente** resta anche dopo i controlli descritti sopra, oppure le risposte non riuscite continuano ad aumentare;
- i visitatori ricevono messaggi di servizio non disponibile per più di qualche minuto;
- la console non si carica o nessuno riesce ad accedere;
- non si raggiunge una fonte della rete interna o un modello locale;
- lo spazio per gli allegati è pieno;
- **subito** se sospetti un problema di sicurezza: una chiave o un segreto condivisi per errore, voci sconosciute nel **Registro delle attività**, esportazioni inattese. Nel frattempo revoca la chiave (**Impostazioni → Chiavi API → Revoca**) o rigenera il segreto del widget, insieme al gruppo web.

Che cosa comunicare, perché possano aiutarti in fretta:

1. data e ora (con il fuso orario) e quanto spesso succede;
2. il widget e l'assistente coinvolti, e la pagina del sito;
3. il messaggio esatto, con uno screenshot;
4. per una risposta sbagliata o non riuscita: la conversazione (titolo e identificativo del visitatore) e, da **Dettagli**, il modello e il codice dell'esecuzione riportato in fondo;
5. per la chat nel sito: i messaggi della console del browser (F12);
6. che cosa è cambiato poco prima (lo trovi nel **Registro delle attività**).
