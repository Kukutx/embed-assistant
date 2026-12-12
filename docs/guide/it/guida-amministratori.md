# Guida per gli amministratori

La console pagina per pagina, per proprietari, amministratori e redattori. Per ogni pagina trovi a che cosa serve, le operazioni più comuni passo per passo, che cosa dovresti vedere, gli errori frequenti e che cosa **non** fare. Le voci sono riportate come compaiono nella console in italiano; se usi la console in inglese, consulta la [guida in inglese](../en/admin-guide.md).

Indice: [Prima di cominciare](#prima-di-cominciare) · [Panoramica](#panoramica) · [Assistenti](#assistenti) · [Widget](#widget) · [Base di conoscenza](#base-di-conoscenza) · [Modelli di IA](#modelli-di-ia) · [Conversazioni](#conversazioni) · [Richieste all'operatore](#richieste-alloperatore) · [Test di qualità](#test-di-qualità) · [Analisi](#analisi) · [Utenti e accesso](#utenti-e-accesso) · [Impostazioni](#impostazioni) · [Registro delle attività](#registro-delle-attività) · [Altre pagine](#altre-pagine) · [Una routine settimanale](#una-routine-settimanale)

## Prima di cominciare

- **Salvare significa pubblicare.** Non esistono bozze né un passaggio di pubblicazione separato: quando premi **Salva**, i visitatori ricevono la modifica entro un minuto, nelle pagine che aprono da quel momento. Prova prima le modifiche (con il riquadro **Prova** dell'assistente o con il pulsante **Prova** del widget).
- **Le operazioni distruttive chiedono conferma.** La finestra **Conferma l'operazione** spiega che cosa succederà: leggila prima di premere il pulsante rosso. In questa guida le operazioni che non si possono annullare sono indicate con **Non si può annullare**.
- **Il ruolo decide che cosa funziona.** La maggior parte delle pagine nasconde i pulsanti che il tuo ruolo non può usare e, dove puoi solo consultare, mostra **Visualizza** al posto di **Modifica**. Se un pulsante del genere compare comunque, premendolo ottieni solo un messaggio di errore. Vedi i [ruoli](per-iniziare.md#ruoli).
- **Ogni modifica viene registrata** nel **Registro delle attività**, con chi l'ha fatta e quando.

## Panoramica

**A che cosa serve.** È la prima pagina della console: dice come sta andando l'assistente e che cosa richiede un intervento. In alto scegli **7 giorni**, **30 giorni** o **90 giorni**; ogni valore è confrontato con il periodo di pari durata immediatamente precedente. Il verde e il rosso indicano se la variazione è positiva, non se il numero è salito.

Dall'alto verso il basso trovi:

1. **Primi passi** (solo finché la configurazione non è completa): cinque passaggi contrassegnati «da fare» o «completato» e il pulsante **Configurazione rapida**, finché un assistente non ha un widget autorizzato sul tuo sito.
2. **Cinque indicatori principali**, ognuno con il collegamento al dettaglio:
   - **Conversazioni**, con il numero di domande;
   - **Risolte dall'assistente**: la quota di conversazioni con almeno una risposta che l'assistente ha gestito da solo (nessuna richiesta di un operatore, nessuna risposta valutata non utile, l'ultima domanda ha avuto risposta);
   - **Passate a un operatore**;
   - **Domande senza risposta**: domande per cui non sono stati trovati contenuti (per una breve domanda di seguito come «e il passaporto?», nulla oltre all'argomento della domanda precedente, e la risposta non ne cita nulla), o per cui l'assistente ha cercato di nuovo nei contenuti senza poterne citare nessuno (ha risposto di non saperlo). Un saluto o un ringraziamento conta quando la ricerca non trova nulla per esso o, senza la riscrittura della query, subito dopo una domanda trova solo l'argomento di quella domanda («perfetto»);
   - **Valutazioni positive**: la quota di valutazioni favorevoli.
3. **Conversazioni al giorno**: passando sopra una barra vedi le conversazioni risolte e quelle passate a un operatore in quel giorno.
4. **Da controllare**: visitatori in attesa di un operatore, domande senza risposta, risposte valutate non utili, risposte non riuscite, fonti non aggiornate, server MCP non raggiungibili, modelli di IA vicini o oltre la data di fine, widget sospesi e widget con punti da completare prima della pubblicazione. Ogni riga porta alla pagina in cui intervenire.
5. **Stato e previsioni**: vedi sotto.
6. **Consumi e prestazioni** (chiuso per impostazione predefinita): token, tempi di risposta ed elenco degli alias dei modelli. Interessa soprattutto l'assistenza tecnica.

**Esporta** (accanto ai pulsanti del periodo) scarica i dati del periodo come foglio di calcolo (CSV), una riga per giorno: conversazioni, passate a un operatore, risolte dall'assistente, domande e quelle non riuscite (una domanda interrotta perché il widget è in pausa non conta come errore), token in entrata e in uscita e il costo stimato, se i tuoi modelli hanno un prezzo. Per righe diverse apri **Consumi e prestazioni**, scegli **Una riga per ora**, **giorno** o **mese** e **Per tutta l'organizzazione**, **Per assistente**, **Per widget** o **Per modello di IA**, poi premi **Esporta**. I token comprendono anche le chiamate ai modelli fuori dalle domande dei visitatori (analisi degli argomenti, bozze di risposta, test di qualità, anteprime), che non appartengono a nessun assistente o widget: con quelle suddivisioni stanno in una riga senza nome. Le ore coprono al massimo 31 giorni: per 90 giorni scegli una riga per giorno o per mese. I giorni seguono il fuso orario del tuo computer, quindi il giorno del cambio dell'ora dura 23 o 25 ore. La prima e l'ultima riga contano solo la parte che rientra nel periodo: con una riga per mese, di solito solo una parte del mese. Le chiamate fuori dalle domande dei visitatori sono registrate per ora UTC, quindi nei fusi orari sfasati di mezz'ora o di un quarto d'ora (India, Nepal) una parte di esse, fino a quello sfasamento, può finire nella riga precedente. Con la console in italiano il file usa il punto e virgola e la virgola decimale, come si aspetta Excel in italiano.

### Stato e previsioni

È pensato per chi segue l'assistente, tecnico o no, e risponde a due domande: *funziona tutto?* e *che cosa richiederà attenzione a breve?*

Prima compaiono gli **avvisi**. Ognuno spiega che cosa è successo, che cosa significa e, dopo **Cosa fare:**, come intervenire, con un collegamento. Sono contrassegnati come **urgente** (i visitatori ne risentono già) oppure **da seguire** (richiederà attenzione a breve).

| Avviso (inizio del testo) | Che cosa significa | Che cosa fare |
| --- | --- | --- |
| «Il …% delle risposte è stato dato da un sistema di riserva» | Il modello principale è andato spesso in errore (chiave rifiutata, credito esaurito, troppe richieste, modello non trovato, nessuna risposta in tempo, errori del fornitore) e ha risposto un altro modello o la modalità «Solo citazioni» | **Modelli di IA** → **Prova** su quel modello; verifica la chiave e il credito residuo presso il fornitore |
| «La ricerca per significato non ha funzionato … volte nell'ultima ora» | Il modello di ricerca (embedding) non ha risposto, quindi le risposte hanno cercato solo per parole chiave e possono essere meno precise | Chiedi all'assistenza tecnica di controllare il modello di ricerca nella configurazione del server (non si imposta dalla console) |
| «Il …% delle risposte non è riuscito» | I visitatori hanno ricevuto un messaggio di errore al posto della risposta | Controlla le risposte non riuscite in **Conversazioni**; se la quota continua a crescere, avvisa l'assistenza tecnica |
| «Le risposte tardano a partire» | Il 5% più lento delle risposte aspetta troppo prima delle prime parole (oltre 10 secondi, salvo diversa impostazione) | Scegli un modello più veloce, oppure chiedi all'assistenza tecnica di aumentare le risorse |
| «… ha esaurito il limite di token di oggi» | Quel widget risponde solo con citazioni fino al ripristino del limite | Se capita spesso, alza il limite giornaliero di token del widget |
| «Di questo passo, … esaurirà il limite di token di oggi verso le …» | Il limite si esaurirà nel corso della giornata | Alza il limite, oppure avvisa i colleghi che per il resto del giorno le risposte saranno solo citazioni |
| «… usa in media il …% del suo limite giornaliero di token» / «… usa ogni giorno più token» | Negli ultimi 7 giorni il consumo è vicino al limite o cresce verso di esso | Prevedi per tempo un limite più alto, oppure verifica perché le domande aumentano |
| «Lo spazio per gli allegati è occupato al …%» | I file allegati dai visitatori stanno riempiendo lo spazio disponibile | Chiedi all'assistenza tecnica di alzare il limite, oppure riduci il periodo di conservazione |
| «Non è stato possibile aggiornare la fonte …» | Le risposte continuano a usare l'ultima copia letta; se non è mai stata letta nessuna pagina, l'assistente non ha contenuti da questa fonte | **Base di conoscenza** → **Aggiorna ora**; se non riesce di nuovo, verifica che il sito o l'API siano raggiungibili |
| «Gli assistenti con l'alias … non hanno un modello che tenga i dati nella tua rete» | Rispondono solo con citazioni dai tuoi contenuti, così nulla esce dalla tua rete | In **Modelli di IA** collega un modello nella tua rete per questo alias, oppure chiedi all'assistenza tecnica di configurarne uno |
| «Nessun modello serve l'alias …» | Gli assistenti con questo alias (l'avviso li nomina) rispondono con i modelli dell'alias `standard`: nessun modello lo serve, oppure nessuno dei suoi modelli può essere chiamato | Collega un modello per questo alias (se un suo modello è «non chiamabile», vedi quell'avviso), oppure assegna a quegli assistenti un altro alias. Solo `private` tiene i dati nella tua rete |
| «Nessun modello della tua rete può più rispondere per l'alias …» | Le domande di questo alias vanno ai servizi esterni autorizzati ai dati riservati | Collega un modello nella tua rete per questo alias, oppure controlla il suo ordine in **Modelli di IA**. L'avviso resta finché un modello della tua rete risponde a una domanda: **Prova** non lo toglie, salvare il modello con un altro indirizzo, modello o chiave sì |
| «Un modello esterno alla tua rete risponde per primo per l'alias …» | Con l'ordine salvato, le sue domande vanno prima a un servizio esterno autorizzato ai dati riservati | In **Modelli di IA** metti per primo un modello della tua rete, salvo che il responsabile della protezione dei dati voglia far rispondere prima il servizio autorizzato |
| «Il modello … non viene usato per l'alias …» | Il modello è fuori dalla tua rete e non è indicato come autorizzato ai dati riservati, quindi non riceve mai le domande di questo alias | Togli l'alias dal modello oppure, se il responsabile della protezione dei dati ha approvato il fornitore, spunta **Autorizzato ai dati riservati**. Se il modello viene dalla configurazione del server, chiedilo all'assistenza tecnica |
| «Il modello … non può essere chiamato da questo server» | Questo server rifiuta il suo indirizzo, quindi non risponde mai, per qualsiasi alias (compresi i compiti di supporto); in **Modelli di IA** è indicato come «non chiamabile» | Se l'indirizzo è nella tua rete, chiedi all'assistenza tecnica di impostare `OUTBOUND_ALLOW_PRIVATE_NETWORKS=true`; se l'avviso dice che questo server non lo chiama mai (ad esempio un servizio di metadati cloud), assegna al modello un altro indirizzo. Oppure **Scollega** il modello |
| «L'ordine salvato dell'alias … non viene usato» | Con quell'ordine nessun modello può rispondere adesso (ad esempio uno ha perso la chiave), quindi vale l'ordine predefinito | In **Modelli di IA** controlla l'ordine dell'alias, oppure premi **Torna all'ordine predefinito** |
| «… autorizza …, che non abilita nessun sito» | Un `*` su una terminazione condivisa come `.co.uk` o `.github.io` coprirebbe i siti di chiunque, quindi viene ignorato | In **Widget** sostituiscilo con il tuo dominio, ad esempio `https://*.example.co.uk` |

Seguono i **valori** del periodo:

- **Risposte**, con quante non sono riuscite;
- **Chi ha risposto**: **Modello cloud**, **Modello locale**, **Solo citazioni** (e **Non più configurato** per i modelli rimossi nel frattempo);
- **Risposte di riserva**: risposte in cui un modello è andato in errore ed è subentrato il successivo, e risposte con sole citazioni perché nessun modello poteva rispondere o il limite era esaurito; anche le attività di supporto (come i suggerimenti di domande o il riepilogo per l'operatore) passate a un modello di riserva, senza effetti sulle risposte;
- **Attesa delle prime parole**: l'attesa tipica e quella del 5% più lento;
- **Limite giornaliero di token**: il consumo di oggi del widget più vicino al suo limite, quando si esaurirà di questo passo e la media degli ultimi 7 giorni;
- **Allegati archiviati**, con il numero di fonti, documenti ed estratti;
- **Costo stimato**, solo se hai inserito i prezzi dei modelli (vedi [Modelli di IA](#modelli-di-ia)).

**Per modello e per widget** (chiuso per impostazione predefinita) riporta gli stessi valori suddivisi per modello e per widget.

**Che cosa dovresti vedere.** «tutto a posto» con *Modelli, limiti di token e spazio di archiviazione sono nella norma.* In **Chi ha risposto**, quasi tutte le risposte date da un modello cloud o locale e poche o nessuna con sole citazioni. Le prime parole entro pochi secondi.

**Errori frequenti.**

- Trarre conclusioni da poche conversazioni. Gli avvisi su risposte di riserva, errori e lentezza compaiono solo dopo almeno 10 risposte nel periodo.
- Scambiare il **Costo stimato** per una fattura. È il prodotto dei token per i prezzi che hai inserito e non conta i piccoli compiti di supporto. Il costo reale è quello fatturato dal fornitore.
- Dimenticare che i limiti di token si azzerano alla **mezzanotte UTC**, cioè all'1 o alle 2 di notte ora italiana.

**Che cosa non fare.** In questa pagina nulla modifica o elimina dati.

## Assistenti

**A che cosa serve.** Un assistente è l'insieme di istruzioni che sta dietro una chat: che cosa sa, come si esprime, che cosa rifiuta, quando propone un operatore. Lo stesso assistente può servire più widget, cioè più siti.

L'elenco mostra **Nome** (con il numero di versione), **Modello** (l'alias), **Fonti**, **Modalità** (**Solo fonti** oppure **Fonti e conoscenze generali**) e **Aggiornato**, con i pulsanti **Modifica**, **Cronologia** ed **Elimina** (**Elimina** solo per il **Proprietario**; l'**Amministratore** legge il motivo sotto l'elenco). In alto: **Nuovo assistente** e **Configurazione rapida**.

### Creare un assistente

1. Premi **Nuovo assistente**.
2. **Modello di partenza**: scegli quello più vicino al tuo caso (assistenza clienti, negozio online, documentazione per sviluppatori, helpdesk IT, risorse umane, servizi al cittadino, istruzione) oppure **Assistente da zero**. Il modello compila istruzioni, messaggio di benvenuto, domande suggerite, avvertenza, inoltro a un operatore, tono e argomenti bloccati, con i testi nella lingua dei testi principali (in inglese se il modello non li ha in quella lingua); puoi cambiare tutto.
3. **Nome**: i visitatori lo vedono come titolo della chat e accanto alle risposte. Scegline uno chiaro, ad esempio «Assistente virtuale – Servizio clienti».
4. **Istruzioni**: in parole semplici, a chi si rivolge l'assistente, di che cosa si occupa, come comportarsi in caso di dubbio. Le regole di sicurezza e di citazione delle fonti valgono sempre: non serve scriverle. I link sono scritti con un testo che dice dove portano («Prenota l'appuntamento») e quello dell'azione principale di una risposta appare come un pulsante nel colore dei link del sito (un link da solo sulla sua riga, oppure l'unico link dopo i due punti a fine paragrafo; i link dentro una frase o un elenco restano normali); per scegliere quel testo scrivilo qui, per esempio «Scrivi i link di prenotazione come: Prenota online».
5. **Alias del modello**: lascia `standard`, salvo diversa indicazione dell'assistenza tecnica.
6. **Testi per i visitatori**: **Lingua dei testi principali** (un nuovo assistente parte con la lingua dell'installazione, impostata da chi gestisce il server; **Non impostata** vuol dire la lingua di ogni widget), **Messaggio di benvenuto**, **Domande suggerite** (una per riga, al massimo 6) e **Testo segnaposto del campo di domanda** (il testo grigio nel campo vuoto). Le schede sopra contengono gli stessi testi in altre lingue: vedi [Testi in altre lingue](#testi-in-altre-lingue).
7. **Avvertenza**: la riga in fondo alla chat. Usala per dire che le risposte sono generate dall'intelligenza artificiale e possono contenere errori. L'assistente da zero ne ha già una breve nella lingua dell'installazione («Stai parlando con un assistente basato sull'intelligenza artificiale, che può commettere errori: verifica le informazioni importanti.»), che puoi adattare (vedi la [guida su privacy e dati](privacy-e-dati.md#trasparenza-sulluso-dellia)).
8. **Fonti**: seleziona le fonti che l'assistente può usare. Lascia selezionata l'opzione **Rispondi solo in base alle fonti (consigliato)**. Nel riquadro **Procedure** sotto le fonti seleziona le procedure che l'assistente può seguire (si scrivono nella pagina **Procedure**). **Risposte senza modello di IA** decide che cosa cita l'assistente quando nessun modello risponde (solo citazioni): lascia **Impostazione del server** (di norma **Permissivo**); scegli **Rigoroso** se cita ancora pagine che non c'entrano con la domanda, **Permissivo** se risponde troppo spesso di non aver trovato nulla.
9. **Tono**, **Lunghezza delle risposte** e **Fuso orario** (ad esempio `Europe/Rome`; se vuoto, si usa quello del visitatore).
10. **Inoltro a un operatore**: seleziona **Offri il pulsante «Parla con un operatore»…** solo se qualcuno seguirà la pagina **Richieste all'operatore**. Poi compila il **Messaggio mostrato al visitatore**, il **Testo del pulsante** e il **Nome del team mostrato ai visitatori** (compare quando chi risponde non ha un nome proprio, ad esempio «Servizio clienti»; se vuoto, compare «Operatore»). Il messaggio, il testo del pulsante e il nome del team in altre lingue si scrivono nelle schede delle lingue di **Testi per i visitatori**: chi scrive in una lingua che ha un messaggio proprio, o non ha ancora scritto e usa il sito in quella lingua, legge quel testo; chi scrive in una lingua diversa da quella del **Messaggio mostrato al visitatore** e non ha un messaggio proprio legge prima una riga nella sua lingua (nelle otto lingue della chat), che dice che la richiesta è stata inoltrata al personale e che il suo messaggio segue nella lingua originale, poi il tuo messaggio così com'è scritto; tutti gli altri leggono il **Messaggio mostrato al visitatore**. Sotto:
    - **Chiedi conferma prima di passare a un operatore** (attiva di base): il pulsante, un messaggio che chiede soltanto un operatore e la proposta dell'assistente mostrano una scheda, «Vuoi parlare con un operatore?», con **Sì** e **No**. Al personale non arriva nulla prima del Sì.
    - **Attesa massima (minuti)** (da 1 a 60, di base 3): se nessuno prende in carico la richiesta in tempo, la richiesta si chiude e il visitatore legge che gli operatori sono tutti occupati e che può continuare a scrivere all'assistente. Fino ad allora il visitatore vede da quanto aspetta, legge che nel frattempo può continuare a scrivere all'assistente e può annullare la richiesta.
    - **Dopo l'attesa**: **Mostra i contatti dell'ufficio** (per ora l'unica scelta): il **Link di contatto (facoltativo)** (un modulo di contatto, una pagina di prenotazione; compare anche sotto il messaggio), il **Telefono dell'ufficio (facoltativo)** e l'**E-mail dell'ufficio (facoltativa)**, ciascuno come pulsante (solo quelli compilati).
11. **Protezioni**: **Termini bloccati** (le domande che ne contengono uno vengono rifiutate senza interpellare il modello), **Argomenti bloccati**, rifiuto delle richieste dannose e dei tentativi di aggirare le istruzioni, sostituzione delle risposte che contengono un termine bloccato, **Messaggio di rifiuto**.
12. **Comportamento**: domande di approfondimento dopo le risposte; **Oscura i dati personali: indirizzi e-mail, numeri di telefono, codici fiscali, partite IVA, numeri di carta e IBAN** (all'inizio è disattivata: attivala ovunque i visitatori possano scrivere dati personali); **Ricorda gli utenti autenticati tra una conversazione e l'altra** (lasciala disattivata, salvo diverso parere del tuo RPD/DPO).
13. **Impostazioni avanzate**: lasciale come sono, salvo richiesta dell'assistenza tecnica.
14. Scrivi una **Nota della modifica** (cosa è cambiato e perché) e premi **Crea** o **Salva**.

### Testi in altre lingue

Sopra **Testi per i visitatori** c'è una barra con una scheda per lingua. La prima contiene i testi principali e porta il nome della loro lingua (**Testi principali** finché non ne è scelta una); ogni scheda successiva contiene gli stessi testi in un'altra lingua.

1. Premi **+ Aggiungi una lingua**. Se la **Lingua dei testi principali** non è impostata, la console chiede prima quella.
2. Scegli una lingua dall'elenco: le lingue in cui la chat ha un'interfaccia e che non hanno ancora testi.
3. Nella sua scheda scrivi i testi in quella lingua: nome, messaggio di benvenuto, domande suggerite, testo segnaposto e avvertenza, messaggio, testo del pulsante e nome del team dell'inoltro a un operatore, messaggio di rifiuto. Sotto ogni campo vedi il testo principale; un campo lasciato vuoto mostra il testo principale. Per il messaggio dell'inoltro a un operatore, chi scrive in una lingua diversa da quella del testo principale legge anche una riga nella sua lingua prima del messaggio (nelle otto lingue della chat), che dice solo che la richiesta è stata inoltrata al personale: scrivi la sua versione quando il tuo messaggio dice che cosa fare. Fanno eccezione le **Domande suggerite**: se le lasci vuote, chi usa quella lingua non ne vede nessuna, perché una domanda viene inviata così com'è scritta e porterebbe una risposta in un'altra lingua.
4. Il numero su una scheda conta i testi principali che non hanno ancora un testo in quella lingua.
5. **Rimuovi questa lingua**, in fondo alla scheda, elimina i suoi testi al salvataggio, dopo una conferma.

I visitatori leggono i testi della loro lingua quando ne ha di propri, altrimenti i testi principali. Sopra **Salva**, **Prima di salvare, verifica:** elenca ciò che potrebbe non comparire come ti aspetti: testi solo nella lingua principale, una lingua in cui la chat non ha un'interfaccia (i testi restano salvati ma non vengono mostrati), nessuna lingua scelta per i testi principali, testi nella stessa lingua dei testi principali (non usati), oppure un widget in un'altra lingua senza testi in quella lingua. Il salvataggio funziona comunque. La [verifica prima della pubblicazione](#verifica-prima-della-pubblicazione) di ogni widget elenca gli stessi punti, per ciò che è salvato, come consiglio.

### Domande suggerite e fonti

Il server verifica in background ogni domanda suggerita sulle fonti dell'assistente: dopo una modifica delle domande, delle fonti o dei loro contenuti, e una volta al giorno. Apri **Cosa vedono ora i visitatori**, sotto **Testi per i visitatori**, per vedere per ogni lingua a quali domande rispondono le fonti (**Le fonti rispondono**, oppure **Nessuna risposta nelle fonti**: riformula la domanda o aggiungi il contenuto) e quali si vedono quando nessun modello di IA risponde (**Mostrata** o **Nascosta quando nessun modello di IA risponde**). Quando risponde un modello, i visitatori le vedono tutte; quando le risposte sono solo citazioni delle fonti, solo quelle a cui le fonti rispondono, anche cercando soltanto per parole. Mostra l'assistente come è salvato: dopo una modifica, le indicazioni si aggiornano entro pochi minuti. La [verifica prima della pubblicazione](#verifica-prima-della-pubblicazione) di ogni widget dà consigli sugli stessi punti, nelle lingue che quel widget offre: una domanda scritta dal team a cui le fonti non rispondono, una lingua che resta senza domande suggerite quando le risposte sono solo citazioni, e un feed la cui lettura non riesce da un giorno o i cui elementi stanno per sparire (restano visibili 7 giorni dall'ultima lettura riuscita, quindi un feed aggiornato solo a mano va aggiornato entro quel termine).

In **Domande suggerite: mostra anche** l'assistente può aggiungere, dopo le domande scritte dal team: gli elementi di un **Feed di domande suggerite** (una fonte aggiunta in Base di conoscenza, vedi [Feed di domande suggerite](#feed-di-domande-suggerite)) e **Le risposte verificate più usate dai visitatori** (citate per almeno 3 visitatori negli ultimi 30 giorni, con la domanda come l'ha scritta il team; solo risposte di fonti che chiunque può leggere). Le risposte salvate prima della versione 1.0.43 non sono segnate come parole di un visitatore, anche se copiate da un visitatore: prima di selezionare l'opzione, rileggi la prima riga della domanda delle tue risposte verificate, perché i visitatori la vedono così com'è scritta. Si vedono solo se le fonti vi rispondono, fino a 6 domande suggerite in tutto. In **Cosa vedono ora i visitatori**, **Nascondi** ne toglie una definitivamente, anche quando il feed la riporta; **Mostra di nuovo** la ripristina. Nascondere un elemento del feed lo nasconde per tutti gli assistenti che mostrano quel feed.

### Provare una modifica prima di salvarla

Accanto al modulo, il riquadro **Prova** risponde con le impostazioni presenti nel modulo, salvate o no. Fai le domande dei visitatori e premi **Chiedi**; **Ricomincia** azzera la prova. Non viene salvato nulla e le azioni non vengono eseguite, ma si consumano token del modello. Sotto ogni risposta trovi le fonti ed eventuali indicazioni come **Rifiutata** o **Ha chiesto un operatore**.

### Annullare una modifica

**Cronologia** elenca ogni salvataggio come una versione, con chi l'ha salvata e che cosa è cambiato. **Confronta** mostra le differenze con la versione pubblicata (i testi in altre lingue, una riga per lingua); **Ripristina** riporta in uso una versione precedente salvandola come nuova versione, pubblicata come un salvataggio.

**Che cosa dovresti vedere.** Nel riquadro **Prova** le risposte citano le pagine che ti aspetti, gli argomenti bloccati vengono rifiutati con cortesia e, per una domanda non coperta dalle fonti, l'assistente dichiara di non avere l'informazione invece di inventarla.

**Errori frequenti.**

- Non selezionare nessuna fonte: l'assistente non ha nulla su cui basarsi.
- Deselezionare **Rispondi solo in base alle fonti (consigliato)**: il modello può rispondere con conoscenze generali, magari superate o non valide per la tua organizzazione.
- Istruzioni lunghe e contraddittorie. Brevi e precise funzionano meglio.
- Attivare l'inoltro a un operatore senza che nessuno segua le richieste: ogni visitatore aspetta invano per tutta l'**Attesa massima** e poi riceve solo i tuoi contatti.

**Che cosa non fare.**

- **Eliminare** un assistente in uso. **Non si può annullare**: vengono eliminati i suoi widget (la chat sparisce da tutti i siti che li usano) e con essi tutte le relative conversazioni, oltre ai test di qualità e alla cronologia delle versioni. Il messaggio di conferma elenca tutto questo. Può farlo solo il **Proprietario**. Per fermare la chat per un periodo, usa piuttosto **Sospendi** sui suoi widget (vedi [Sospendere la chat](#sospendere-la-chat)): il codice resta nel sito.
- Ripristinare una versione precedente senza averla prima confrontata: viene pubblicata come un salvataggio, senza bozza.

## Widget

**A che cosa serve.** Il widget è la chat così come appare su uno o più siti: quale assistente risponde, dove può comparire, chi può usarla, l'aspetto, la schermata iniziale, il limite giornaliero e le funzioni disponibili. L'elenco mostra **Nome** (con l'identificativo `wgt_…`), **Assistente** e **Siti autorizzati** (in rosso «nessuno (bloccato ovunque)» se l'elenco è vuoto), con i pulsanti **Incorpora**, **Prova**, **Modifica**, **Sospendi** (**Riprendi** mentre è sospeso, vedi [Sospendere la chat](#sospendere-la-chat)), **Rigenera il segreto** ed **Elimina** (**Elimina** solo per il **Proprietario**).

### Creare un widget

1. Premi **Nuovo widget** (serve almeno un assistente).
2. **Nome** e **Assistente**.
3. **Siti autorizzati**: un indirizzo per riga, solo protocollo e dominio, ad esempio `https://www.example.com`, senza percorso di pagina. Inserisci l'indirizzo con e senza `www` se il sito risponde a entrambi, e aggiungi il sito di prova. L'indirizzo della console è già presente perché il pulsante **Prova** funzioni: lascialo. Usa `*` solo per una prova veloce, mai su un widget pubblicato.
4. **Chi può usare l'assistente**: vedi sotto.
5. Imposta l'aspetto e la schermata iniziale (più avanti), poi premi **Crea**.
6. La finestra **Widget creato** mostra il **Codice di incorporamento** e il **Segreto di identità (mostrato una sola volta)**. Copia il codice per il gruppo web. Consegna il segreto, con un canale sicuro, solo agli sviluppatori che collegheranno l'accesso al sito: non verrà più mostrato.

### Chi può usare l'assistente

- **Tutti i visitatori** (impostazione predefinita): chiunque si trovi su un sito autorizzato può usare la chat.
- **Solo chi ha effettuato l'accesso**: l'assistente risponde solo ai visitatori che il sito ha riconosciuto. Gli altri vedono un breve messaggio («Per usare l'assistente accedi al sito.») e, se compili **Indirizzo della pagina di accesso**, un pulsante **Accedi** che porta alla pagina di accesso del sito; non possono scrivere domande. Puoi sostituire il testo con **Messaggio per chi non ha effettuato l'accesso**. Le chat già avviate da visitatori anonimi si interrompono entro pochi secondi: alla domanda successiva compare lo stesso messaggio.

Scegli la seconda opzione per gli assistenti che trattano dati personali o servizi riservati, oppure per contenere traffico e costi. Funziona solo dopo che il gruppo web ha collegato l'accesso del sito alla chat (vedi [integrazione nel sito](integrazione-sito.md#utenti-autenticati)). Di norma, le informazioni pubblicate per tutti dovrebbero restare accessibili a ogni visitatore.

### Aspetto e schermata iniziale

- **Stile**: **Predefinito**, **Istituzionale** (aspetto da pubblica amministrazione, prende il colore dal sito), **Essenziale**, **Arrotondato**. Le impostazioni successive lo personalizzano; il **Raggio degli angoli** vale solo per lo stile **Predefinito**.
- **Colore principale**, **Tema** (chiaro, scuro o come il sistema del visitatore), **Valutazione delle risposte** (icone, oppure il testo «La risposta è stata utile? Sì / No»), **Riga sotto i messaggi** (sotto i messaggi del visitatore: solo l'ora, oppure il nome e l'ora; risposte e repliche mostrano sempre sotto il testo chi le ha scritte e quando), **Titoli nella schermata iniziale**. Sotto il colore compare un avviso giallo quando è poco leggibile: il testo bianco sopra di esso ha un contrasto inferiore a 4,5:1 (il widget allora scrive in scuro sui suoi pulsanti, da solo) oppure, con il tema scuro, il colore si distingue poco dallo sfondo scuro (meno di 3:1). Il testo sui pulsanti viene sempre scelto in modo che resti leggibile.
- **Icona del pulsante e dell'intestazione**: un'icona predefinita (**Fumetto**, **Punto interrogativo**, **Cuffie con microfono**, **Stella**); **Logo dell'organizzazione (da Aspetto della console)**, cioè il logo impostato in **Impostazioni → Aspetto della console**, che questo server fornisce al widget, quindi non serve pubblicarlo altrove (se lì non c'è un logo, il widget mostra il fumetto e il modulo lo segnala); oppure **Immagine da un indirizzo web**, un'immagine quadrata a un indirizzo `https://`. L'anteprima accanto mostra il pulsante e l'intestazione con i colori e l'icona del modulo, senza sottotitolo, pulsanti dell'intestazione e invito: per vedere la chat completa usa **Prova**. Se un'immagine non si carica, il widget mostra l'icona predefinita.
- **Testo del pulsante** (ad esempio «Hai domande?», per rendere il pulsante più visibile), **Forma del pulsante**, **Messaggio di invito** (un breve invito accanto al pulsante, una volta per visita) e **Mostra l'invito dopo (secondi)**.
- **Stile del pulsante**: **Rotondo, o con testo se impostato** (come prima), **Rotondo**, **Con testo**, **Immagine** (l'icona o l'immagine riempie un pulsante rotondo con un bordo nel colore principale) oppure **Immagine con testo** (accanto all'immagine, il testo del pulsante in un fumetto; l'invito compare sopra il pulsante, come con ogni stile); senza testo del pulsante, gli stili con testo mostrano il nome predefinito nella lingua del visitatore. **Dimensione del pulsante**: 56 (normale), 64 o 72 pixel. Con **Immagine da un indirizzo web** o con il **Logo dell'organizzazione**, **Immagine animata (facoltativa)** è l'indirizzo della stessa immagine in movimento (ad esempio un WebP animato riprodotto una volta): il pulsante la mostra per 5 secondi all'apertura della pagina, insieme all'invito a rotazione e al passaggio del mouse; negli altri casi, e per chi ha ridotto le animazioni, mostra l'immagine fissa. Un'immagine all'indirizzo di un altro sito viene caricata da quel sito a ogni pagina con la chat, e quel sito vede l'indirizzo IP del visitatore; le icone predefinite e il logo dell'organizzazione no (la scelta predefinita non fa richieste ad altri siti).
- **Come compare l'invito**: **Una volta per visita** (come prima) oppure **A rotazione con le domande suggerite**: il messaggio di invito, poi le domande suggerite dell'assistente nella lingua del visitatore, 4 secondi ciascuna, al massimo tre giri, solo nella prima pagina della visita (nelle pagine successive il pulsante resta fermo); una domanda resta finché il puntatore è sopra, e un clic la invia. Se il visitatore chiude l'invito, ci fa clic o apre la chat, la rotazione si ferma; chi ha ridotto le animazioni vede solo il messaggio di invito. Con una sola riga da mostrare (nessuna domanda suggerita) l'invito compare una volta, come **Una volta per visita**; un widget riservato ai visitatori autenticati mostra solo il messaggio di invito. **Mostra l'invito al passaggio del mouse**: anche quando il puntatore è sul pulsante o il pulsante riceve il focus da tastiera; scompare un secondo dopo che il puntatore si allontana, oppure con Esc.
- **Posizione e livello**: **Posizione** (in basso a destra o a sinistra); **Livello di sovrapposizione (z-index)** del pulsante, da impostare se il pulsante copre il banner dei cookie o un menu, o se ne viene coperto; **Livello di sovrapposizione della chat aperta (z-index)**, quasi sempre da lasciare vuoto: la chat aperta sta così sopra gli strumenti per l'accessibilità e i banner dei cookie; **Distanza dal lato** e **Distanza dal fondo** (da 0 a 400 pixel), per allontanare il pulsante da «Torna su» o dagli strumenti per l'accessibilità.
- **Testi per i visitatori**: **Lingua predefinita dell'interfaccia**, la lingua della chat quando il sito non ne indica una e la lingua dei testi che seguono (un nuovo widget parte con la lingua dell'installazione; **Automatica (lingua del browser)** usa la lingua del browser del visitatore), **Sottotitolo** (ad esempio il nome della tua organizzazione), **Testo introduttivo**, titoli delle domande suggerite e dei link, un **Avviso** in alto (un disservizio, gli orari festivi) con un eventuale link, e **Informativa privacy**: l'indirizzo della tua informativa, collegata in fondo alla chat.
  - **Chiedi ai visitatori di confermare di aver letto l'informativa privacy** (spenta di default; richiede l'indirizzo qui sopra): prima della prima domanda o del primo file (o prima di chiedere un operatore o di scrivergli) il visitatore vede un breve testo con il link e il pulsante **Ho letto**. Viene chiesto una volta per visitatore e widget, e di nuovo a tutti i visitatori quando cambiano l'indirizzo o un testo, in qualsiasi lingua, oppure dopo i giorni indicati in **Chiedi di nuovo dopo (giorni)**. È una presa visione, non un consenso. Senza un testo vostro, il visitatore legge «Ho letto l'informativa privacy» nella sua lingua. Con **Aggiungi una lingua** scrivi il testo per una lingua, con il solo codice della lingua (`it`, `en`, `pt`…: chi usa `pt-BR` o `pt-PT` legge `pt`): le parole tra [parentesi quadre] diventano il link all'informativa, [parole](https://…) rimandano a un'altra pagina, come le condizioni d'uso. Per aggiungere una frase, ad esempio per i minori, incolla il testo completo approvato dal responsabile della protezione dei dati. **Chiedila anche prima di** aggiunge **Una nuova conversazione** e **Una ricerca** (la ricerca della scheda Aiuto e le ricerche dal vostro sito): entrambe spente di default, una decisione del responsabile della protezione dei dati. L'avviso sull'intelligenza artificiale resta visibile sotto la casella di testo.
- **Link nella schermata iniziale**: al massimo 6 (pagine di aiuto, modulo di contatto, servizi online), ognuno con un'icona.
- **Testi in altre lingue**: come per gli assistenti (vedi [Testi in altre lingue](#testi-in-altre-lingue)), **+ Aggiungi una lingua** aggiunge una scheda con gli stessi testi in un'altra lingua: testo del pulsante e messaggio di invito, testi e link della schermata iniziale, messaggio per chi non ha effettuato l'accesso. Un indirizzo lasciato vuoto (link dell'avviso, informativa privacy, pagina di accesso) usa quello principale, e senza link propri compaiono i link principali. Con testi in altre lingue scegli una **Lingua predefinita dell'interfaccia** invece di **Automatica**: i testi principali hanno bisogno di una lingua.
- **Limite giornaliero di token**: il massimo di token che il widget può usare in un giorno, contati solo per questo widget. Se vuoto, vale il limite indicato in **Impostazioni**. Una volta esaurito, fino alla mezzanotte UTC il widget risponde solo con citazioni e link dalle tue fonti. Contano anche le risposte di conversazioni eliminate in seguito.

### Funzioni

- **Pulsanti di valutazione**, **Mostra le fonti**, **Cronologia delle conversazioni**.
- **Memorizzazione della conversazione**: **Nel browser (anche dopo la chiusura)** oppure **Solo nella scheda aperta**, che cancella la conversazione alla chiusura della scheda. Usa la seconda sui computer condivisi (biblioteche, sportelli al pubblico, postazioni self-service).
- **Dettatura vocale**: un pulsante con il microfono. Il riconoscimento lo fa il browser: Chrome ed Edge inviano l'audio al servizio online del produttore.
- **Allegati**: i visitatori possono allegare file (PDF, Word, testo) e screenshot. Per le immagini serve un modello che le supporti. Con l'oscuramento dei dati personali attivo, il testo dei file viene oscurato; le immagini no.
- **Schede del centro assistenza**: schede Inizio, Conversazioni e Aiuto; in Aiuto i visitatori consultano i contenuti come articoli.

### Ottenere il codice e provare

- **Incorpora** mostra la riga di codice da inserire nel sito, con il pulsante **Copia**. Vedi [integrazione nel sito](integrazione-sito.md).
- **Prova** apre una pagina di esempio, ospitata sul server dell'assistente, con questo widget: puoi provarlo prima che il codice sia nel sito. La pagina usa la lingua predefinita del widget o, se non è impostata, quella della console.

**Che cosa dovresti vedere.** Ogni widget pubblicato ha almeno un sito autorizzato; **Prova** mostra la chat con l'aspetto scelto e risposte corredate di fonti.

### Sospendere la chat

Per fermare subito la chat, per esempio durante un problema, mentre una fonte della base di conoscenza dà risposte sbagliate o finché non è risolto un problema di un modello di IA, premi **Sospendi** nella riga del widget (o in cima a **Modifica**). Solo un **Proprietario** o un **Amministratore** può sospendere e riprendere. La sospensione ferma solo questo widget: gli altri widget dello stesso assistente, e gli strumenti di IA che usano una chiave **Contenuti per strumenti di IA (MCP)**, continuano a ricevere risposte, quindi sospendi ogni widget che deve fermarsi. Scegli che cosa vedono i visitatori:

- **Nascondi la chat** (la scelta predefinita): le pagine aperte da quel momento non mostrano il pulsante della chat (entro un minuto). Se il sito apre la chat da un suo pulsante o link, il visitatore legge «L'assistente è sospeso per il momento. Riprova più tardi.» nella sua lingua.
- **Mostra un avviso**: il pulsante resta, senza il messaggio di invito, e la chat mostra la stessa frase al posto della casella di testo. Sceglilo quando i visitatori devono sapere dove trovare aiuto.

In entrambi i casi la chat sospesa mostra anche l'**Avviso** e i **Link nella schermata iniziale** del widget: scrivi lì il motivo e gli altri canali (il telefono di un ufficio, un modulo di contatto) prima di sospendere. La finestra di sospensione dice cosa leggeranno i visitatori di questo widget, in base ai suoi testi principali; quando solo alcune lingue hanno un avviso o dei link propri, nomina le lingue i cui visitatori li vedono. Quando i testi principali non hanno un avviso, **Mostra un avviso** offre **Sospendi e aggiungi un avviso**: il widget viene sospeso subito, con l'avviso (finché non ne salvi uno, i visitatori leggono che la chat è sospesa, con i link del widget se i testi principali li hanno), e si apre il suo campo **Avviso**. L'avviso resta nella schermata iniziale anche dopo la ripresa: toglilo quando hai finito. Mentre è sospeso, **Cambia cosa vedono i visitatori** offre allo stesso modo **Aggiungi un avviso**.

Mentre il widget è sospeso:

- L'assistente non risponde a nessuno: le nuove domande vengono rifiutate subito, anche in una chat già aperta (alla domanda successiva l'avviso di sospensione, l'**Avviso** e i link prendono il posto della casella di testo, sotto la conversazione, che resta leggibile; la domanda vi resta segnata «Non inviata» e il suo testo aspetta nella casella che la chat riparta) e nelle pagine che mostrano ancora il pulsante. Anche la ricerca e il centro assistenza sono chiusi (se il server gira in più istanze, le altre si adeguano entro circa 5 secondi).
- Dal momento in cui la sospensione è salvata (nel giro di millisecondi), per i visitatori di questo widget non parte più niente: niente viene inviato a un modello di IA (nemmeno a un modello di riserva quando uno non risponde), nessuno strumento viene eseguito (una ricerca nella base di conoscenza, un'azione come l'annullamento di un ordine, un passaggio nella pagina del visitatore) e un'azione che il visitatore conferma dopo non viene eseguita. Una risposta che il modello di IA sta già scrivendo quando premi **Sospendi** viene completata: di solito non le serve altro e il visitatore la riceve per intero; se poi le servisse uno strumento, si ferma lì. Una domanda che aveva già mostrato qualcosa al visitatore (del testo, o un passaggio completato) lo conserva: la risposta risulta interrotta e sotto compaiono l'avviso di sospensione, l'**Avviso** e i link del widget. Una che non aveva ancora mostrato niente (in attesa del suo turno quando il server è molto occupato, o ancora in preparazione) si chiude senza risposta: il visitatore vede l'avviso di sospensione sotto la domanda, il cui testo aspetta anche nella casella che la chat riparta. Nessuna di queste conta come risposta non riuscita (né in **Panoramica** né altrove); **Conversazioni** le segna come «interrotta dalla sospensione», sulla risposta iniziata o, se non c'era, sulla domanda del visitatore.
- Le conversazioni già seguite da una persona del team, o in attesa di una persona, continuano in **Richieste all'operatore**, e da lì il team può ancora prendere in carico una conversazione: il visitatore la vede al posto dell'avviso di sospensione. Una richiesta di parlare con una persona in una conversazione già iniziata arriva comunque al team, senza il riassunto dell'IA. Se nel frattempo una persona restituisce una conversazione all'assistente, il visitatore legge che l'operatore ha lasciato la conversazione, con l'avviso di sospensione consueto. Finché nessuno segue la conversazione (dopo una restituzione, o prima che qualcuno prenda la richiesta), l'avviso di sospensione, l'**Avviso** e i link prendono il posto della casella di testo, perché quello che il visitatore scrive non arriverebbe a nessuno. Mentre la richiesta aspetta, l'avviso di sospensione dice che resta in coda e che un operatore può ancora rispondere. Quando una persona prende la conversazione, la chat torna; se poi chiude la richiesta, torna l'avviso di sospensione e il visitatore legge solo che la richiesta è chiusa.
- Gli strumenti di IA del tuo team continuano a funzionare: **Bozza con l'IA** in **Richieste all'operatore** e i riepiloghi per argomento in **Analisi** non sono la chat dei visitatori.
- La riga mostra **Sospeso**, da quando e chi l'ha sospeso. **Panoramica → Da controllare** e la verifica prima della pubblicazione (un **Consiglio** che nessuno può confermare) te lo ricordano finché non riprendi.
- Salvare il modulo del widget non lo riprende e non cambia il modo della sospensione. Per passare da «chat nascosta» ad «avviso» o viceversa, apri **Modifica** e premi **Cambia cosa vedono i visitatori**: la chat resta sospesa. Se nel frattempo qualcun altro ha ripreso il widget, il modulo dice chi e quando e non lo sospende di nuovo.

**Riprendi** chiede una conferma (se il widget ha degli avvisi, mostra quello dei testi principali e nomina le lingue che ne hanno uno proprio, perché restano tutti nella schermata iniziale anche dopo la ripresa, e dice dove toglierli se non servono più: con **Modifica** nell'elenco, dai campi **Avviso** nel modulo del widget). Domande, ricerca e centro assistenza funzionano di nuovo da subito, su ogni istanza del server; le pagine aperte da quel momento mostrano di nuovo la chat entro un minuto, e un visitatore che ha ancora sullo schermo l'avviso di sospensione vede la chat quando la riapre, almeno un minuto dopo che l'avviso è comparso. Sospensione e ripresa sono registrate nel **Registro delle attività** con chi le ha fatte e che cosa vedevano i visitatori.

### Verifica prima della pubblicazione

Non esiste un pulsante «pubblica»: la chat funziona appena il codice è nel sito. Per questo **Incorpora** mostra anche la **Verifica prima della pubblicazione**: che cosa è pronto e che cosa manca, ciascun punto con l'indicazione di che cosa fare e un pulsante che apre la pagina in cui farlo. La verifica compare anche dopo il salvataggio di un widget o di un assistente, se resta aperto qualcosa di bloccante (una volta sola: di nuovo solo se manca qualcos'altro o se lo stesso punto è aperto per un altro motivo), al termine della **Configurazione rapida** e nella **Panoramica**.

- **Da fare** (in rosso): non pubblicare la chat senza averlo completato. Per esempio: nessun sito autorizzato, nessun indirizzo dell'informativa privacy, conversazioni conservate senza limiti di tempo, passaggio a un operatore attivo senza nessuno che riceva le richieste, base di conoscenza non aggiornata.
- **Consiglio** (in arancione): è opportuno farlo. Per esempio: nessun test di qualità, l'ultima esecuzione sotto la soglia oppure un altro modello di IA che risponde per primo da allora; un modello di IA vicino alla data di fine; non indicato come il modello contrassegna le risposte generate dall'IA; testi in altre lingue che i visitatori non leggerebbero come ti aspetti (vedi [Testi in altre lingue](#testi-in-altre-lingue)); una domanda suggerita a cui la base di conoscenza non risponde, una lingua che resta senza domande suggerite quando le risposte sono solo citazioni, oppure un feed di domande suggerite la cui lettura non riesce da un giorno o i cui elementi stanno per sparire (vedi [Domande suggerite e fonti](#domande-suggerite-e-fonti)); una fonte letta solo in parte, o con un elenco molto più corto da accettare; il widget è sospeso (vedi [Sospendere la chat](#sospendere-la-chat)).
- **Decide una persona**: il server non può saperlo, quindi non li segna mai come completati. La verifica del responsabile della protezione dei dati (DPO) sull'informativa privacy e sul trattamento dei dati degli utenti e, per i siti che possono usare anche i minorenni (servizi pubblici, scuole), la conferma che le protezioni sono attive e che le condizioni d'uso del modello di IA consentono questi utenti. Chi ha la risposta preme **Conferma…** e indica chi ha deciso e in base a quale documento; la console registra il nome e la data, e **Annulla la conferma** riapre il punto. La nota resta anche nel registro delle attività e parte con l'evento webhook `audit.recorded`, se inviate gli eventi del registro a un altro sistema.
- **Conferma che è voluto…** compare su alcuni punti calcolati che possono essere una scelta: le risposte con sole citazioni (nessun modello di IA), un avviso scritto da te, in una qualsiasi delle lingue offerte dal widget, che dice con altre parole che le risposte vengono dall'IA (la verifica riconosce «intelligenza artificiale», «IA», «chatbot», «assistente virtuale» e gli stessi termini nelle altre lingue del widget; «automatico» da solo non indica l'IA), oppure una protezione del modello di partenza disattivata di proposito.
- Una conferma vale per ciò che copriva: il testo dell'avviso (e quelli delle altre lingue), le protezioni e, per la verifica del DPO, le impostazioni che cambiano il trattamento dei dati personali dei visitatori: i siti autorizzati, i modelli e i servizi di IA che li ricevono, il mascheramento dei dati personali, la durata di conservazione delle conversazioni, la memoria, il passaggio a un operatore, i webhook, l'indirizzo dell'informativa privacy (anche quello proprio di una lingua) e la presa visione chiesta prima della prima domanda (attiva o no, i suoi testi, quando viene chiesta di nuovo), la cronologia delle conversazioni, i pulsanti di valutazione (il visitatore può aggiungere un commento), il riepilogo settimanale delle analisi, azioni e server MCP (anche un'azione che inizia a inoltrare l'identità dell'utente autenticato), allegati, voce e accesso riservato agli utenti autenticati. Testi, tono, fonti e aspetto non la riaprono, e nemmeno un modello o servizio di IA che non riceve più i dati: solo uno nuovo la riapre. Se uno di questi cambia, il punto si riapre e mostra chi lo aveva confermato: controllalo e conferma di nuovo. Una conferma vale per ciò che hai letto: se qualcuno salva una modifica del punto mentre lo stai confermando, non viene confermato nulla e la finestra mostra il punto com'è ora, da leggere prima di confermare.

**Errori frequenti.**

- Un indirizzo con il protocollo sbagliato (`http` invece di `https`): la chat non compare nel sito. Il percorso (`/servizi` in `https://www.example.com/servizi`) invece viene tolto da solo al salvataggio, e `https://` viene aggiunto se manca.
- Dimenticare il sito di prova o la versione dell'indirizzo senza `www`.
- Scegliere **Solo chi ha effettuato l'accesso** prima che il gruppo web abbia collegato l'accesso: tutti i visitatori vedono il messaggio di accesso.
- Un limite giornaliero così basso che nel pomeriggio le risposte diventano citazioni.

**Che cosa non fare.**

- **Eliminare** un widget in uso. **Non si può annullare**: la chat sparisce da ogni sito che usa il suo codice e tutte le sue conversazioni vengono eliminate. Può farlo solo il **Proprietario**.
- **Rigenera il segreto** senza gli sviluppatori. Il vecchio segreto smette subito di funzionare e gli utenti autenticati vengono trattati come non autenticati finché il sito non usa quello nuovo. Fallo solo con un motivo preciso (ad esempio se il segreto è stato divulgato), insieme a loro.
- Lasciare `*` nei **Siti autorizzati**, o svuotare l'elenco di un widget pubblicato (la chat risulta bloccata ovunque).

## Base di conoscenza

**A che cosa serve.** Raccoglie le fonti da cui nascono le risposte. Ogni fonte ha un tipo:

| Tipo | Che cosa legge | Quando si aggiorna |
| --- | --- | --- |
| **Sito web (segue i link)** | Una pagina di partenza e le pagine collegate, sullo stesso sito e nella stessa cartella; rispetta il file `robots.txt` del sito | Secondo la programmazione, oppure quando premi **Aggiorna ora** |
| **Sitemap o llms.txt** | Tutte le pagine elencate in un file `sitemap.xml` o `llms.txt` | Come sopra |
| **Pagina singola** | Una sola pagina | Come sopra |
| **API (JSON)** | Un elenco pubblicato da un vostro sistema (notizie, eventi, servizi, prodotti): ogni elemento diventa un documento | Come sopra |
| **Domande suggerite (feed)** | Un elenco di domande suggerite pubblicato da un vostro sistema, come i contenuti più ricercati di un portale. Non viene mai cercato: gli assistenti ne mostrano gli elementi come domande suggerite | Come sopra (ogni giorno, per impostazione predefinita) |
| **Caricamento manuale o tramite API** | I file che carichi (PDF, Word `.docx`, Markdown, HTML, testo, CSV o JSON; fino a 20 MB ciascuno, una pagina HTML o un file Word fino a 8.388.608 caratteri di HTML (script, stili, commenti e noscript esclusi), 100.000 elementi o 200.000 testi tra i tag) e i documenti inviati dai vostri sistemi | Quando carichi |
| **Risposte verificate** | Domande con la risposta scritta dalla redazione | Quando salvi |

L'elenco mostra **Fonte**, **Accesso** (i tag di accesso), **Stato** (**pronta**, **in coda**, **aggiornamento in corso**, **aggiornata**, **aggiornata in parte** o **elenco da accettare** in arancione quando l'ultimo aggiornamento ha tenuto ciò che non ha potuto leggere o un elenco molto più corto attende te (la riga sotto dice perché, vedi [Sitemap, llms.txt e siti grandi](#sitemap-llmstxt-e-siti-grandi)), **aggiornamento non riuscito** con l'ultimo errore), **Documenti** e **Ultimo aggiornamento**, con i pulsanti **Documenti** (o **Risposte**), **Carica file**, **Modifica**, **Aggiorna ora** ed **Elimina**. In fondo alla pagina c'è **Prova la ricerca**.

### Aggiungere un sito web

1. Premi **Aggiungi una fonte**.
2. **Nome** (ad esempio «Pagine dei servizi») e **Tipo**: **Sito web (segue i link)**.
3. **URL**: la pagina di partenza della sezione da coprire, ad esempio `https://www.example.com/servizi/`. Vengono lette solo le pagine contenute in quella cartella. Non inserire mai una chiave o un token: gli indirizzi delle sue pagine vengono mostrati ai visitatori come fonti.
4. **Tag di accesso**: lascia `public` per i contenuti che chiunque può leggere.
5. **Numero massimo di pagine** (200 per impostazione predefinita) e **Aggiornamento automatico**: **Solo manualmente**, **Ogni 6 ore**, **Ogni giorno** oppure **Ogni settimana**. **Ogni giorno**, già selezionato, va bene per la maggior parte dei siti.
6. Premi **Aggiungi**. La lettura avviene in background; la pagina si aggiorna da sola finché lo stato non diventa **aggiornata**.
7. Seleziona la nuova fonte in ogni assistente che deve usarla (**Assistenti → Modifica → Fonti**). Possono farlo solo il **Proprietario** e l'**Amministratore**: il **Redattore** lo chiede a uno di loro.

### Caricare file

1. **Aggiungi una fonte**, tipo **Caricamento manuale o tramite API**, **Aggiungi**.
2. Sulla riga della fonte premi **Carica file**, scegli i file e premi **Carica**. Per ogni file compare «salvato», «invariato» oppure un errore.
3. Un file con lo stesso nome sostituisce la versione precedente. I PDF scansionati vanno prima elaborati con il riconoscimento del testo (OCR). I file caricati esistono solo nel database dell'assistente: conserva gli originali.

### Controllare che cosa è stato letto

- **Documenti** elenca i documenti della fonte, con collegamento e data. Per una fonte manuale puoi anche incollare un testo in **Aggiungi o sostituisci un documento**.
- **Prova la ricerca** (in fondo alla pagina): scegli un assistente, scrivi una domanda come la scriverebbe un visitatore, aggiungi se serve dei gruppi di accesso e premi **Cerca**. Vedi gli estratti che l'assistente leggerebbe. Se tra questi non c'è la pagina giusta, l'assistente non potrà rispondere bene: correggi prima la fonte.

### Tag di accesso

`public` = tutti; `users` = qualsiasi visitatore autenticato dal tuo sito; ogni altro tag = i visitatori autenticati il cui account appartiene a quel gruppo (i gruppi li stabilisce il gruppo web). La modifica dei tag di una fonte si applica subito a tutti i suoi documenti.

### Descrizioni

Quando un assistente ha più fonti, scrivi in **Descrizione** (in **Aggiungi una fonte** o **Modifica**) che cosa contiene ciascuna, in poche parole e nella lingua dei visitatori, ad esempio «Uffici comunali: orari di apertura, indirizzi, telefoni ed e-mail di ogni ufficio». La ricerca usa le descrizioni per capire a quale fonte si riferisce una domanda: così una domanda sugli orari trova gli uffici prima dei tanti servizi che nominano un ufficio. Contano quando almeno due fonti ne hanno una: descrivile tutte. Verifica l'effetto con **Prova la ricerca**.

### Fonti API

Servono per gli elenchi che i vostri sistemi già pubblicano (notizie, eventi, servizi, orari). Solo **Proprietario** e **Amministratore** possono aggiungerle, modificarle o provarle, perché contengono le credenziali di un altro sistema; i redattori possono aggiornarle ed eliminarle. Di solito si configurano con l'assistenza tecnica e con la documentazione dell'API.

1. **Aggiungi una fonte**, tipo **API (JSON)**, **URL** dell'API.
2. In **Impostazioni dell'API**: **Intestazioni (JSON, salvate cifrate)** per la chiave, se l'API la richiede (dopo il salvataggio non viene più mostrata); **Percorso degli elementi** (dove si trova l'elenco nella risposta; vuoto se la risposta è già l'elenco); **Campo del titolo (obbligatorio)** e **Campi del contenuto (obbligatori)**; i campi facoltativi **Campo ID**, **Campo URL**, **Campo della data di pubblicazione**, **Campo dell'ultimo aggiornamento**; **Ordine delle date** (**Prima il giorno (31/12/2026)** o **Prima il mese (12/31/2026)**, secondo come l'API scrive le date con l'anno in fondo); **Formato del contenuto**; gli eventuali **Modello di URL** e **Modello del documento**; **Paginazione**.
3. Premi **Prova**: vedi quanti elementi contiene la prima pagina e i primi documenti così come verranno salvati, senza salvare nulla. Una prova attende al massimo 10 secondi e non riprova quando l'API chiede di attendere: l'aggiornamento della fonte attende più a lungo, quindi anche un'API lenta si può aggiungere.
4. Premi **Aggiungi**.

Se l'API cambia (un campo rinominato, un elenco molto più corto), la fonte protegge ciò che ha già: non elimina nulla e l'errore sotto lo **Stato** (apri **Dettagli tecnici**) indica quale campo o quale conteggio controllare. Mostra il messaggio a chi gestisce quel sistema.

Quando l'elenco è davvero più corto (per esempio dati da eliminare per legge alla fine del periodo di pubblicazione), premi **Accetta l'elenco più corto** sotto lo **Stato** della fonte (la riga sopra il pulsante dice quanti elementi elenca ora l'API, e quanti ne elencava prima o quanti documenti contiene la fonte). Se modifichi le impostazioni di una fonte per restringerla (per esempio un filtro), l'aggiornamento successivo può rifiutare allo stesso modo l'elenco più corto: accettalo una volta. Vedi di nuovo questi numeri, quanti documenti verranno eliminati e i primi titoli; **Accetta e aggiorna ora** elimina esattamente quei documenti con quell'aggiornamento. Se a quel punto l'aggiornamento ne eliminerebbe altri (l'API elenca altri elementi), o non riesce a leggere l'API per intero, non viene eliminato nulla e la fonte propone il nuovo elenco. Se mentre la finestra era aperta un altro aggiornamento ha cambiato l'elenco, la tua accettazione non viene inviata: la finestra lo dice e, se c'è, mostra il nuovo elenco da controllare. Se è in corso un aggiornamento, la tua accettazione non viene inviata nemmeno allora; se qualcun altro ha accettato l'elenco, quell'aggiornamento può eliminare quei documenti: controlla la fonte quando è terminato. Possono accettare proprietari, amministratori e redattori; il **Registro delle attività** riporta chi l'ha fatto e quanti documenti sono stati eliminati.

### Sitemap, llms.txt e siti grandi

Una fonte **Sitemap o llms.txt** protegge le sue pagine allo stesso modo: se il file elenca all'improvviso meno della metà delle pagine dell'ultimo aggiornamento completo (un sito che invia un elenco troncato appare uguale), non viene eliminato nulla, lo stato è **elenco da accettare**, la riga sotto dice quante pagine elenca ora e quante prima, e la **Panoramica** lo mostra in **Stato e previsioni**. Se il sito ha davvero meno pagine, **Accetta l'elenco più corto** funziona come per le fonti API (sopra).

Anche un aggiornamento che non è riuscito a leggere tutta la fonte non elimina nulla, tranne le pagine che ha trovato tolte dal sito (hanno risposto che non esistono più, o ora chiedono l'accesso): quelle vengono eliminate come in ogni aggiornamento, così una pagina ritirata per legge non aspetta una lettura completa. In quel caso la riga sotto lo **Stato** dice prima quante pagine sono state eliminate, e i motivi sotto dicono che non è stato eliminato nient'altro. Lo stato è **aggiornata in parte**, la riga sotto dice perché la lettura è stata parziale e cosa fare, e la **Panoramica** lo mostra in **Stato e previsioni**:

- **L'ultimo aggiornamento si è fermato al numero massimo di pagine (200) e ne ha trovate altre**: il sito ha più pagine del **Numero massimo di pagine**. Ogni aggiornamento legge le stesse pagine (prima le più vicine alla pagina di partenza); le altre mancano nelle risposte, e le pagine tolte dal sito restano finché un aggiornamento non legge tutto il sito. Aumenta il **Numero massimo di pagine** (**Modifica**, fino a 5000) o usa la pagina di partenza di una sezione più piccola.
- **L'ultimo aggiornamento si è fermato al numero massimo di pagine (200) e l'elenco ne contiene altre**: lo stesso per una sitemap o un llms.txt che elenca più pagine del **Numero massimo di pagine**. Aumenta il **Numero massimo di pagine**.
- **L'indice della sitemap elenca più file sitemap di quanti ne legga un aggiornamento (50)**: aggiungi come fonti separate i file sitemap che ti servono (ogni file elencato nell'indice ha un suo indirizzo).
- **Non è stato possibile leggere una sitemap indicata dal sito** (una fonte sito web; il suo indirizzo è sotto la riga): le pagine elencate solo in quella sitemap non vengono eliminate. Aggiorna di nuovo più tardi; se continua a non riuscire, chiedi a chi gestisce il sito di correggere la sitemap.
- **Non è stato possibile leggere una pagina, quindi le pagine collegate solo da lì non sono state raggiunte** (una fonte sito web): una pagina ha risposto con un errore o non ha risposto, oppure una pagina letta in passato ora chiede l'accesso (spesso un firewall), quindi le pagine sotto di lei restano (la pagina che chiede l'accesso viene eliminata). Aggiorna di nuovo più tardi; se continua a succedere, chiedi a chi gestisce il sito perché alcune pagine non si aprono.
- **Non è stato possibile leggere la pagina di partenza** (una fonte sito web; il suo indirizzo è sotto la riga): non viene eliminato nulla. Controlla l'indirizzo con **Modifica**; se il sito ha spostato la pagina, inserisci il nuovo indirizzo.
- **Una pagina è troppo grande per essere letta per intero: nella base di conoscenza c'è solo la parte iniziale. Le pagine collegate solo dal resto della pagina non sono state raggiunte, quindi non è stato eliminato nulla.** (una fonte sito web; l'indirizzo della pagina, o di una di esse, è sotto la riga): una pagina contiene più di quanto legga un aggiornamento (8.388.608 caratteri di HTML, script, stili, commenti e noscript esclusi, 100.000 elementi o 200.000 testi tra i tag, molto più delle pagine reali: Google ne legge 2 MB), quindi nella base di conoscenza c'è solo la parte iniziale e le pagine sotto il resto restano. Se serve anche il resto, chiedi a chi gestisce il sito di dividere la pagina. Per una fonte sitemap o llms.txt, o per una pagina di un sito web che chiede di non seguire i suoi link, la riga ha solo la prima frase, **Una pagina è troppo grande per essere letta per intero: nella base di conoscenza c'è solo la parte iniziale.**, e le pagine tolte dall'elenco o non più collegate vengono eliminate come sempre.

Una fonte sito web legge prima il file `robots.txt` del sito, dove il sito dice cosa si può leggere. Finché quel file risponde con un errore, le regole del sito non sono note: l'aggiornamento non legge nessuna pagina, non riesce e non cambia nulla; riprova da solo. Quando il sito non risponde affatto, l'aggiornamento non riesce allo stesso modo e il suo errore dice **the site does not answer at …**, con la causa: controlla l'indirizzo.

Una fonte API che elenca più elementi del **Numero massimo di elementi** lo dice allo stesso modo: **L'ultimo aggiornamento si è fermato al numero massimo di elementi (200) e l'API ne elenca altri**. Aumenta il **Numero massimo di elementi**.

### Feed di domande suggerite

Un elenco pubblicato dai vostri sistemi con ciò che cercano i visitatori, come i contenuti più ricercati di un portale, può diventare domande suggerite. Solo **Proprietario** e **Amministratore** possono aggiungere, modificare o provare un feed, come per le fonti API: i suoi elementi arrivano a ogni visitatore.

1. **Aggiungi una fonte**, tipo **Domande suggerite (feed)**, **URL** dell'elenco.
2. In **Impostazioni del feed** i valori predefiniti leggono un feed `content_feed`; per un altro elenco modifica **Percorso degli elementi**, **Campo del testo** (la frase che vedono i visitatori), **Campo della lingua**, **Campo della posizione** e gli eventuali **Campo della pagina (facoltativo)** e **Campo ID (facoltativo)**. **Lingua degli elementi che non la indicano**: vuoto vuol dire la lingua dell'installazione. **Intestazioni (JSON, salvate cifrate)** se l'elenco richiede una chiave di accesso.
3. Premi **Prova**: vedi quanti elementi sono stati letti e i primi dieci per posizione, ciascuno indicato come **Usato** o **Scartato** con il motivo (nessun testo, meno di 3 o più di 120 caratteri, sembra un dato personale, già presente). Di un elenco con molte pagine, una prova legge solo le prime e ne mostra gli elementi.
4. Premi **Aggiungi**, poi scegli il feed in ogni assistente che deve mostrarlo (**Assistenti → Modifica → Domande suggerite: mostra anche**).

Si leggono al massimo 100 elementi. Un elemento si vede solo finché le fonti dell'assistente vi rispondono, e solo finché i **Tag di accesso** del feed comprendono `public`: le domande suggerite si vedono da chiunque apra il widget. Un feed che non risponde o restituisce un elenco vuoto conserva i suoi ultimi elementi per 7 giorni; il suo **Stato** dice perché la lettura non è riuscita. Per lo stesso motivo, per un feed **Aggiornamento automatico** non offre **Ogni settimana**.

### Risposte verificate

Il modo più rapido per correggere una risposta sbagliata o mancante è scrivere quella giusta.

1. **Aggiungi una fonte**, tipo **Risposte verificate**, **Aggiungi**. Si apre l'elenco delle risposte.
2. **Domanda**: la prima riga è la domanda così come viene mostrata; nelle righe successive aggiungi gli altri modi in cui le persone la pongono. **Risposta**: come l'assistente deve darla (elenchi e link sono ammessi). Premi **Salva risposta**.
3. Il **Proprietario** o l'**Amministratore** seleziona questa fonte negli assistenti che devono usarla (**Assistenti → Modifica → Fonti**).

Puoi anche cercare, modificare ed eliminare le risposte (**Filtra**, **Modifica**, **Elimina**) e usare **Importa CSV** / **Esporta CSV** (due colonne: domanda e risposta; una riga con una domanda già presente ne sostituisce la risposta). Da una conversazione, **Correggi questa risposta** apre **Salva come risposta verificata**, dove scegli la fonte (**Salva in**). Il **Proprietario** e l'**Amministratore** vedono anche gli assistenti che la usano (**Usata da**) e, se vogliono, possono indicare una serie di test che la verificherà a ogni esecuzione (**Aggiungi anche a una serie di test**). Nella chat, le risposte basate su di esse sono contrassegnate come «Verificata dalla redazione».

**Che cosa dovresti vedere.** Fonti **aggiornate**, con un numero di documenti plausibile (una sezione di 150 pagine dà circa 150 documenti) e un **Ultimo aggiornamento** recente. **Prova la ricerca** restituisce come primo risultato la pagina giusta.

**Errori frequenti.**

- Una pagina di partenza troppo generica (la home legge sezioni che non c'entrano) o troppo specifica (perde le pagine vicine).
- Pagine protette da login o costruite solo con JavaScript: non viene letto nulla, o quasi.
- **Numero massimo di pagine** troppo basso: una parte del sito resta fuori (lo dice la riga sotto lo **Stato**).
- **Solo manualmente** e poi nessuno preme **Aggiorna ora**: i contenuti invecchiano.
- Aggiungere una fonte senza selezionarla nell'assistente.
- Tag riservati su informazioni pubbliche: i visitatori anonimi non ricevono risposte da quella fonte.

**Che cosa non fare.**

- **Eliminare** una fonte. **Non si può annullare**: spariscono tutti i suoi documenti e, per una fonte di risposte verificate, tutte le risposte. File caricati e risposte verificate esistono solo qui: conserva gli originali, oppure usa prima **Esporta CSV**.
- **Eliminare** con leggerezza un documento in **Documenti**. Un file caricato non si può recuperare: bisogna caricarlo di nuovo. Una pagina ancora presente sul sito potrebbe tornare con un aggiornamento successivo.
- Inserire password o chiavi in un URL: in una fonte API usa le **Intestazioni**.

## Modelli di IA

**A che cosa serve.** Qui colleghi il modello linguistico che scrive le risposte: un modello cloud, con la chiave API del fornitore che hai scelto (ad esempio Anthropic, OpenAI o un altro servizio compatibile con l'interfaccia di OpenAI), oppure un server di modelli su infrastruttura vostra (ad esempio Ollama o vLLM: un *modello locale*, con cui i testi non escono dai vostri sistemi). Senza modelli, le risposte sono **Solo citazioni**. Solo **Proprietario** e **Amministratore** possono collegare e modificare i modelli.

**Come funzionano gli alias.** Gli assistenti non indicano un modello preciso, ma un **alias**. `standard` è quello usato dai nuovi assistenti; `fast` serve ai piccoli compiti di supporto (riformulare le domande successive, suggerimenti, riassunti) quando gli è assegnato un modello; `private` si assegna spesso a un modello locale per gli usi più delicati; puoi crearne altri. Per ogni alias i modelli vengono provati **in ordine**: se il modello di turno non risponde, subentra il successivo. Finché non cambi l'ordine, vengono prima quelli collegati dalla console, poi quelli della configurazione del server (per `private`, prima i modelli della tua rete) e, di solito, per ultima la modalità **Solo citazioni**.

La pagina ha due tabelle:

- **Collegati qui**: **Nome**, **Modello**, **Usato per** (gli alias), **Stato** (**Attivo** o **Disattivato**, «supporta le immagini», le ultime cifre della chiave API, i prezzi), con **Prova**, **Modifica** e **Scollega**.
- **Quale modello risponde**: per ogni **Alias**, i modelli **In ordine**, contrassegnati come «collegato qui», «configurazione del server», «non configurato» o «non chiamabile» (questo server rifiuta il suo indirizzo: la Panoramica dice cosa fare). Con le frecce **↑** e **↓** cambi l'ordine; togliendo la spunta a **Usa per questo alias** escludi da quell'alias un modello della configurazione del server (per uno collegato qui, cambia il suo **Usato per**); **Torna all'ordine predefinito** annulla l'ordine salvato. Ogni modifica viene salvata subito.

### Collegare un modello con una chiave API

1. Crea la chiave nell'account del fornitore. Verifica con il tuo RPD/DPO le condizioni del fornitore e la regione in cui tratta i dati.
2. **Collega un modello** → **Tipo di server**: **Anthropic (Claude)**, **OpenAI**, **Ollama**, **vLLM** oppure **Altro server compatibile con OpenAI**.
3. **Nome**: compare solo in questo elenco.
4. **Indirizzo del server (URL di base)**: è già compilato per i tipi noti; per un altro server prendilo dalla documentazione del fornitore (di solito termina con `/v1`).
5. **Chiave API**: incollala. Viene salvata cifrata e non verrà più mostrata; in seguito vedrai solo le ultime cifre.
6. **Carica i modelli del server** e scegline uno nel campo **Modello**, oppure scrivi il nome del modello indicato dal fornitore.
7. **Prova la connessione**: al modello viene chiesta una risposta di una parola. Dovresti leggere **Funziona** e «Ha risposto in …» (millisecondi o secondi) con la risposta; altrimenti «Non ha funzionato:» seguito dal motivo.
8. **Risponde per questi alias**: `standard` è già selezionato. Se è il tuo unico modello, basta così.
9. Facoltativi: **Prezzo per milione di token in entrata** e **in uscita**, presi dal listino del fornitore, in qualsiasi valuta. Servono solo per il **Costo stimato** della Panoramica.
10. Seleziona **Il modello supporta le immagini** se è così (serve quando i visitatori allegano screenshot). Per un modello locale piccolo compila **Finestra di contesto (token)**; altrimenti lasciala vuota.
11. Lascia selezionato **Usa questo modello (se disattivato, risponde il modello successivo nell'elenco)** e premi **Collega**.

Per un **modello locale**, l'indirizzo deve essere raggiungibile dal server dell'assistente, non dal tuo computer: `localhost` indica il server dell'assistente stesso. I server della rete interna vanno inoltre autorizzati nella configurazione del server: rivolgiti all'assistenza tecnica. Fino ad allora il modello è indicato come «non chiamabile».

**L'alias `private`** tiene i dati nella tua rete: rispondono solo i modelli indicati come **nella tua rete**. Un servizio esterno (ad esempio un fornitore approvato per contratto dal responsabile della protezione dei dati) può rispondere solo se spunti **Autorizzato ai dati riservati**; finché non lo fai, `private` non si può spuntare. Se nessun modello può rispondere per `private`, i suoi assistenti rispondono con **Solo citazioni** e la Panoramica lo segnala. Rispondono per primi i modelli della tua rete, un servizio esterno autorizzato solo quando loro non possono (intanto la Panoramica lo segnala). Se nel suo ordine metti per primo un servizio autorizzato, la Panoramica segnala anche questo. Solo `private` dà questa garanzia: un altro alias, anche se servito da un modello locale, può comunque usare servizi esterni per i compiti di supporto e per la ricerca.

Il server dell'assistente giudica un modello solo dal suo indirizzo. Un gateway, proxy o relay nella tua rete che inoltra le domande a un servizio esterno conta come **nella tua rete**: non assegnargli `private` se il responsabile della protezione dei dati non ha approvato il servizio a cui inoltra. Claude conta sempre come esterno, anche attraverso un relay di questo tipo.

A ogni aggiornamento delle fonti, i tuoi contenuti (pagine, documenti) vanno al modello di ricerca (embedding) impostato nella configurazione del server, anche se è un servizio esterno: `private` protegge le domande dei visitatori, non i contenuti. Se nemmeno i contenuti devono uscire, chiedi all'assistenza tecnica un modello di ricerca nella tua rete.

### Sostituire una chiave, provare un modello

- **Nuova chiave** (scaduta, revocata, cambio di account): **Modifica**, incollala in **Chiave API** (se lasci vuoto resta quella vecchia), **Prova la connessione**, **Salva**.
- **Un altro indirizzo o un altro tipo di server**: una chiave salvata viene inviata solo all'indirizzo per cui è stata salvata. Se l'indirizzo passa a un altro sito, o cambi **Tipo di server**, incolla di nuovo la chiave: altrimenti **Salva**, **Carica i modelli del server** e **Prova la connessione** lo segnalano sotto **Chiave API**. Un percorso diverso sullo stesso sito mantiene la chiave. Lo stesso vale per le intestazioni delle azioni e dei server MCP e per il segreto client del single sign-on.
- **Prova** nell'elenco verifica con un clic un modello già salvato. Usalo dopo ogni avviso della Panoramica.
- **Utilizzabile fino al** (facoltativo): l'ultimo giorno in cui si possono usare il modello o la sua chiave, quando il fornitore ha annunciato il ritiro del modello o la chiave ha una scadenza. Da 60 giorni prima l'elenco mostra **in scadenza**, e la Panoramica e la verifica prima della pubblicazione lo segnalano. Il modello continua a rispondere: collega per tempo quello successivo.
- **Dove tratta i dati**: **Automatica** la ricava dall'indirizzo: **Nell'UE** per le regioni AWS o Google nell'UE, **Fuori dall'UE** per Claude, per l'indirizzo standard di OpenAI e per le regioni fuori dall'UE (comprese Londra e Zurigo), **Non nota** per gli altri fornitori e per l'indirizzo europeo di OpenAI, la cui area è l'Europa compresa la Svizzera, non solo l'UE. Un modello nella tua rete conta dove gira il tuo server (**Impostazioni → Dati del fornitore → Paese dell'hosting**). Conta lì anche un intermediario nella tua rete che inoltra le domande a un altro fornitore (ad esempio LiteLLM), anche se può mandarle altrove: imposta la sua area a mano. Se il contratto del fornitore dice altro, scegli **Nell'UE**, **Fuori dall'UE** o **Non nota**. Una «EU Data Zone» di Azure segue l'EU Data Boundary, che può comprendere Norvegia e Svizzera: verifica prima di scegliere **Nell'UE**. La scelta vale per quell'indirizzo e quel modello: se cambi l'uno o l'altro torna su **Automatica**, e dopo il salvataggio l'elenco lo segnala. L'elenco la mostra accanto a ogni modello (**UE**, **fuori dall'UE**, **area non nota**).
- **Come le risposte sono contrassegnate come generate dall'IA**: secondo quanto dichiarano il fornitore o chi gestisce il tuo server del modello: **Dal fornitore del modello (upstream)**, **Filigrana di vLLM (vllm-gumbel)** oppure **Nessun contrassegno (none)**. Con **Non indicato**, o con un modello che non le contrassegna, la verifica prima della pubblicazione dà un consiglio. È una tua dichiarazione: la console non la controlla. Per i modelli della configurazione del server lo indica chi gestisce il server.
- **Dopo un cambio di modello** (un modello nuovo; un altro indirizzo o modello; un modello riattivato o con altri alias), e dopo che hai cambiato l'**Alias del modello** di un assistente, la console propone di eseguire di nuovo i test di qualità degli assistenti interessati: premi **Esegui** o **Esegui tutti** (ogni esecuzione consuma token del modello, quindi non parte nulla da sola), poi confronta con gli ultimi risultati.

### Il subentro automatico

Finché nessun modello risponde (nessuno collegato, tutti in errore, oppure il limite di token del widget esaurito), la schermata iniziale della chat lo dice ai visitatori, sopra il messaggio di benvenuto: *L'assistente risponde con i passaggi delle fonti, senza scrivere un riassunto.* L'avviso sparisce quando un modello torna a rispondere (entro circa un minuto).

Se il primo modello di un alias va in errore prima di iniziare a scrivere (chiave rifiutata, credito esaurito, troppe richieste, modello non trovato, nessuna risposta in tempo, errori del fornitore), risponde automaticamente il successivo, fino alla modalità **Solo citazioni**. Il visitatore non vede errori, ma la risposta può arrivare da un altro modello o essere fatta di sole citazioni. Un modello che sbaglia più volte di seguito viene saltato per una breve pausa e poi riprovato. Nella Panoramica, **Risposte di riserva** e l'avviso «Il …% delle risposte è stato dato da un sistema di riserva» segnalano che sta succedendo e perché.

**Che cosa dovresti vedere.** **Prova** risponde **Funziona**; in **Quale modello risponde** il tuo modello è il primo per `standard` ed è disponibile.

**Errori frequenti.**

- La chiave di un fornitore inserita sotto un altro **Tipo di server**, o copiata con un carattere in meno.
- Un nome di modello scritto male: «il modello non è stato trovato sul server».
- Un account senza credito: le risposte passano senza preavviso al modello di riserva.
- `localhost` come indirizzo di un modello locale che si trova su un'altra macchina.

**Che cosa non fare.**

- **Scollegare** il tuo unico modello: le risposte diventano subito solo citazioni e la chiave salvata viene eliminata.
- Deselezionare **Usa questo modello** senza un altro modello per gli stessi alias.
- Inviare le chiavi per e-mail o in chat. Incollale solo in questo modulo.

## Conversazioni

**A che cosa serve.** Raccoglie tutte le conversazioni, dalla più recente. L'elenco mostra **Conversazione** (il titolo è la prima domanda; «Operatore richiesto» se il visitatore ha chiesto una persona), **Visitatore** («autenticato» o «anonimo», con l'identificativo), **Messaggi** e **Ultima attività**. **Carica altri** mostra le più vecchie. Sopra l'elenco, **Cerca per titolo o visitatore** e **Ultima attività** filtrano le conversazioni già caricate (usa **Carica altri** per cercare anche tra quelle meno recenti). In alto ci sono **Esporta gli ultimi 30 giorni (CSV)** ed **Esporta gli ultimi 30 giorni (NDJSON)**.

### Leggere una conversazione

Fai clic sul titolo. Vedi chi ha scritto ogni messaggio (**Visitatore**, **Assistente** o il nome di una persona del tuo ufficio), le valutazioni («utile», «non utile»), le risposte non riuscite o interrotte e le fonti di ogni risposta. I dati personali oscurati dall'assistente compaiono come «[e-mail oscurata]», «[numero di telefono oscurato]» e simili. Quando l'assistente ha proposto un operatore, il suo turno riporta «Ha chiesto al visitatore se vuole parlare con un operatore.» (dopo le sue parole, se ce ne sono): non è una risposta, quindi non c'è **Correggi questa risposta**. In una conversazione con una richiesta di operatore, in alto si legge a che punto è l'attesa: da quanto il visitatore aspetta e quando la richiesta si chiude se nessuno risponde, oppure come si è conclusa e quanto ha atteso.

### Capire una risposta

**Dettagli**, accanto a una risposta, apre **Dettagli della risposta**: tempo totale, tempo alla prima parola, token, modello che ha risposto, versione dell'assistente, estratti letti dal modello (**Fonti usate**), strumenti usati e cronologia degli eventi. Se gli estratti erano sbagliati, correggi la base di conoscenza; se erano giusti ma la risposta no, scrivi una risposta verificata o chiarisci le istruzioni.

### Correggere una risposta

**Correggi questa risposta** salva la risposta giusta come risposta verificata (vedi [Base di conoscenza](#risposte-verificate)). Il pulsante compare ai ruoli che possono modificare i contenuti.

### Esportare

**Esporta gli ultimi 30 giorni (CSV)** scarica i messaggi degli ultimi 30 giorni da aprire in un foglio di calcolo, uno per riga (conversazione, visitatore, data e ora, autore, messaggio, valutazione e commento). **Esporta gli ultimi 30 giorni (NDJSON)** scarica tutte le conversazioni degli ultimi 30 giorni in un formato tecnico (una per riga). Entrambi i file contengono dati personali: conservali al sicuro ed eliminali quando non servono più. Le esportazioni vengono registrate nel **Registro delle attività**.

**Che cosa dovresti vedere.** Conversazioni recenti con titoli sensati e pochi segnali di «errore».

**Errori frequenti.** Giudicare l'assistente da una sola conversazione (per questo c'è **Analisi**). Cercare le conversazioni di una persona per nome: l'elenco mostra solo identificativi (`user:…` per i visitatori autenticati, `anon:…` per gli anonimi) e la ricerca guarda solo titoli e identificativi delle conversazioni già caricate, quindi restringi con **Ultima attività** e usa **Carica altri**.

**Che cosa non fare.** **Eliminare** una conversazione. **Non si può annullare**; possono farlo solo proprietari e amministratori. Per cancellare tutti i dati di una persona usa **Impostazioni → Cancella i dati di un visitatore**.

## Richieste all'operatore

**A che cosa serve.** Raccoglie le conversazioni in cui un visitatore ha chiesto di parlare con una persona. Come rispondere è spiegato nella [guida per gli operatori](guida-operatori.md). Come amministratore, assicurati che:

1. l'assistente proponga l'inoltro (**Assistenti → Modifica → Inoltro a un operatore**), con un messaggio che chiarisca i tempi di risposta, un'**Attesa massima** che il tuo ufficio riesca a rispettare e un **Link di contatto**, un **Telefono dell'ufficio** o un'**E-mail dell'ufficio** per quando nessuno è disponibile (il visitatore li riceve se nessuno risponde in tempo);
2. chi risponde abbia il ruolo **Operatore** (oppure **Proprietario** o **Amministratore**): **Redattore** e **Analista** vedono le richieste ma non possono rispondere;
3. negli orari di servizio qualcuno tenga aperta la pagina: le richieste compaiono solo lì, senza e-mail (a meno che l'assistenza tecnica non colleghi un helpdesk tramite webhook). Sopra l'elenco puoi attivare **Suono quando un visitatore si mette in attesa** e **Notifica del browser quando un visitatore si mette in attesa**: valgono solo in quel browser, finché la console è aperta in una scheda;
4. sia impostato il **Nome del team mostrato ai visitatori**, se la tua organizzazione preferisce un nome di ufficio ai nomi delle persone.

Una richiesta che si conclude senza un operatore esce da **In attesa** e compare in **Risolte**, con l'indicazione **Nessuno ha risposto in tempo** (è trascorsa l'**Attesa massima**) o **Annullata dal visitatore** e con il tempo di attesa. Una risposta arriva comunque al visitatore finché ha la chat aperta: sotto una richiesta così, il campo di risposta lo ricorda.

## Test di qualità

**A che cosa serve.** Serie di test con domande reali e ciò che una buona risposta deve contenere. Eseguile dopo ogni modifica di istruzioni, contenuti o modello, per capire se la qualità è migliorata o peggiorata prima che se ne accorgano i visitatori. L'elenco mostra **Serie di test**, **Assistente**, **Domande**, **Ultima esecuzione** e **Punteggio**, con il pulsante **Apri**.

### Creare una serie di test e aggiungere le domande

1. **Nuova serie di test** → **Nome**, **Descrizione**, **Assistente** → **Crea**.
2. **Aggiungi una domanda**:
   - **Domanda**, come la scriverebbe un visitatore;
   - **Risposta di riferimento** (facoltativa): un modello di IA confronta la risposta con questa e assegna un punteggio da 1 a 5;
   - **Deve contenere**: brevi frasi che la risposta deve contenere, una per riga (un importo, una scadenza, il nome di un modulo);
   - **Non deve contenere**: frasi che non deve contenere;
   - **Deve citare**: l'indirizzo della pagina, l'identificativo del documento o parte del titolo da citare;
   - **Comportamento atteso**: **Non verificato**, **Risposta**, **Rifiuto** oppure **Inoltro a un operatore**;
   - **Conversazione precedente** (facoltativa, per le domande successive): righe che iniziano con `Utente:` o `Assistente:`;
   - **Gruppi di accesso del visitatore** e **Tag** (facoltativi).
3. Premi **Aggiungi**. Con **Importa** inserisci molte domande insieme (una per riga); anche **Analisi → Aggiungi a una serie di test** e **Correggi questa risposta** aggiungono domande.

### Eseguire e leggere i risultati

1. Nel riquadro **Esegui** lascia **Assistente** e **Versione** (**Pubblicata**) oppure scegli una versione precedente per un confronto, lascia selezionato **Fai confrontare a un modello di IA le risposte con quelle di riferimento** e premi **Esegui la serie di test**. L'esecuzione avviene in background e consuma token; non vengono salvate conversazioni e le azioni non vengono eseguite.
2. **Esecuzioni** mostra ogni esecuzione: «x/y superati», **Punteggio** e **Token**. **Risultati** apre il dettaglio: prima le domande non superate, ogni verifica con la sua percentuale, e l'indicazione «peggiorata» o «ora superata» rispetto all'esecuzione precedente.

**Che cosa dovresti vedere.** Parti con 10-20 domande. Punta ad almeno l'80% di domande superate e a nessun peggioramento dopo una modifica.

**Errori frequenti.**

- Frasi in **Deve contenere** troppo rigide: il modello si esprime a modo suo. Verifica il dato essenziale (un numero, un nome), non una frase intera.
- **Deve citare** una pagina che nel frattempo ha cambiato titolo.
- Chiedere il confronto con le risposte di riferimento senza un modello linguistico collegato: il confronto ne ha bisogno.
- Modelli locali molto lenti: le domande superano il tempo massimo. Rivolgiti all'assistenza tecnica.

**Che cosa non fare.** **Elimina la serie di test**: **Non si può annullare** (domande e storico delle esecuzioni). Anche l'eliminazione di una singola domanda chiede conferma e non si può annullare. Eseguire più volte serie molto ampie consuma token.

## Analisi

**A che cosa serve.** Mostra che cosa chiedono i visitatori e dove l'assistente non basta: è la pagina della revisione settimanale. Scegli 7, 30 o 90 giorni.

- **Valori**: **Conversazioni**, **Risolte dall'assistente**, **Domande**, **Risposte basate sulle fonti**, **Passate a un operatore**, **Soddisfazione**, **Valutazioni**.
- **Argomenti**: premi **Analizza gli ultimi … giorni** per raggruppare le domande per esigenza. In cima ci sono i gruppi che vanno peggio, con la quota di problemi e un **Articolo suggerito** da scrivere o aggiornare, con una traccia. L'analisi avviene in background e invia le domande al modello di IA.
- **Lacune nei contenuti**: le domande senza risposta, dalle più frequenti. **Scrivi la risposta** salva una risposta verificata; **Aggiungi a una serie di test** la trasforma in una domanda di prova. Una domanda copiata da un visitatore resta segnata come *Parole di un visitatore* finché non ne riscrivi la prima riga, e fino ad allora non viene proposta come domanda suggerita.
- **Ricerche senza risultati**: ricerche fatte in un campo di ricerca collegato all'assistente che non hanno trovato nulla.
- **Risposte valutate non utili**, con il commento del visitatore, e **Correggi questa risposta**.
- **Domande più frequenti**: **Aggiungi alle domande suggerite** ne inserisce una tra le domande suggerite di un assistente, nella lingua che scegli, con i dati personali mascherati. Riformulala come la chiederebbe la redazione: finché non lo fai, resta segnata come parole di un visitatore.
- **Strumenti** usati, **Protezioni** (domande rifiutate e risposte sostituite).

Il ruolo **Visualizzatore** (solo statistiche) vede i valori, gli argomenti e gli strumenti, ma non ciò che hanno scritto i visitatori: al posto di lacune nei contenuti, ricerche senza risultati, risposte valutate e domande più frequenti vede un riquadro, **Che cosa hanno scritto i visitatori**, che ne spiega il motivo. I valori comprendono comunque tutto. Gli argomenti raggruppati in base alle parole in comune (quando nessun modello di IA ha potuto raggrupparli) prendono il nome da una domanda di un visitatore, perciò il visualizzatore li vede come **Gruppo 1**, **Gruppo 2**…, senza articolo suggerito; lo stesso vale per tutti gli argomenti delle analisi fatte prima di questa versione. Il visualizzatore legge invece le risposte verificate e le domande di prova: le domande copiate lì da un visitatore si salvano con indirizzi e-mail, codici fiscali, IBAN, partite IVA, numeri di carta e di telefono mascherati.

**Errori frequenti.** Leggere **Risolte dall'assistente** come soddisfazione: chi se ne va senza valutare viene contato come risolto. Leggilo insieme a **Soddisfazione** e **Passate a un operatore**.

**Che cosa non fare.** Qui nulla elimina dati. L'analisi degli argomenti consuma token del modello.

## Utenti e accesso

**A che cosa serve.** Gestisce gli account personali della console, i ruoli, il modo in cui ciascuno accede e la verifica in due passaggi. La pagina è visibile solo a **Proprietario** e **Amministratore**.

Si accede in due modi: con il **single sign-on**, tramite il sistema di autenticazione della tua organizzazione (ad esempio Microsoft Entra ID, Google Workspace, Okta o Keycloak), oppure con **una password propria della console**. Proprietari e amministratori che usano la password devono usare anche la **verifica in due passaggi**: un'app di autenticazione sul telefono oppure una passkey (impronta, volto o PIN del dispositivo, o una chiave di sicurezza). Ogni organizzazione consente le password finché un Proprietario non accede per la prima volta con il single sign-on (vedi [Password](#password)). Le chiavi di amministrazione funzionano sempre.

### Invitare una persona

1. In **Invita**: **E-mail**, **Nome**, **Ruolo** → **Invita**.
2. Se le password sono consentite, la console invia alla persona un link per impostare la password via e-mail. Se il server non può inviare e-mail, una finestra mostra il link una sola volta: **Copia** e consegnalo tu alla persona, in privato. Il link di invito vale 72 ore e si usa una sola volta.
3. La persona apre il link e sceglie una password (da 15 a 128 caratteri: va bene una frase che ricorda). Un **Proprietario** o un **Amministratore** attiva subito la verifica in due passaggi (**Attiva la verifica in due passaggi**: **App di autenticazione** o **Passkey**) e conserva i dieci **Codici di recupero** mostrati una sola volta (copia, scarica o stampa).
4. Con il single sign-on, la persona sceglie **Accedi con single sign-on** con la stessa e-mail.

La persona risulta «invitato» fino al primo accesso, poi «attivo». La colonna **Accesso** indica come accede ciascuno, **Verifica in due passaggi** quale ha (o entro quando deve attivarla).

Solo il **Proprietario** invia il link a un Proprietario o a un Amministratore: quando un Amministratore ne invita uno, la console avvisa che il link lo invia un Proprietario.

### Gestire le persone

1. Per cambiare ruolo, sceglilo nella riga della persona: vale subito e chiude le sue sessioni aperte. Chi diventa Proprietario o Amministratore senza verifica in due passaggi può rimandarla per 7 giorni (**Più tardi (obbligatorio dal …)**), poi deve attivarla. Se la sua password era stata impostata con il link di un Amministratore, viene cancellata insieme alla verifica in due passaggi: invia un nuovo link.
2. **Disattiva** blocca temporaneamente l'accesso (un'assenza lunga); **Attiva** lo ripristina. **Rimuovi** elimina l'account; le risposte già date restano nelle conversazioni.
3. **Invia link per la password** (se il server non invia e-mail: **Copia link** per chi non ha ancora una password, **Nuova password** per chi ce l'ha): una nuova password per chi non può usare **Password dimenticata?**, oppure un nuovo invito. Per chi ha già una password il link vale 30 minuti. Un nuovo link annulla quelli precedenti.
4. **Azzera verifica**: per chi ha perso il telefono o la passkey e non ha più codici di recupero. Chiede conferma; app di autenticazione, passkey e codici di recupero vengono rimossi e la persona esce dalla console; un Proprietario o un Amministratore riattiva la verifica in due passaggi al prossimo accesso. La persona riceve un'e-mail.
5. **Sblocca** compare quando la riga mostra **accesso sospeso** (molte password o codici sbagliati). Lascia passare subito i tentativi della persona; altrimenti la sospensione finisce da sola dopo 15 minuti (di più dopo codici sbagliati ripetuti).

Per un Proprietario o un Amministratore, solo il **Proprietario** invia il link per la password o azzera la verifica in due passaggi.

### Il mio account

Chi accede con la password trova **Il mio account** nel menu dell'account: **Cambia password**, configurazione o sostituzione dell'**App di autenticazione**, **Aggiungi una passkey**, **Genera nuovi codici di recupero** e **Sessioni** con **Esci dalle altre sessioni**. Proprietari e amministratori non possono disattivare la verifica in due passaggi (rimuovere l'ultima app di autenticazione o passkey).

### Configurare il single sign-on (con il tuo servizio informatico)

Se ne occupa il **Proprietario** (anche per cambiare il provider o rimuoverlo).

1. Il servizio informatico crea un'applicazione web nel sistema di autenticazione, con l'indirizzo di reindirizzamento indicato in questa pagina (**Copia**). Chiedi di richiedere l'autenticazione a più fattori per questa applicazione: dopo il single sign-on la console non chiede la verifica in due passaggi.
2. Compila **URL dell'emittente**, **ID client** e **Segreto client** forniti dal servizio informatico.
3. **Domini e-mail consentiti**: i domini della tua organizzazione.
4. **Crea gli account al primo accesso**: **Disattivata: solo persone invitate** è la scelta più sicura.
5. Lascia selezionato **Single sign-on attivo** e premi **Salva**. Poi prova **Accedi con single sign-on** in una finestra privata del browser prima di uscire; la chiave di amministrazione continua a funzionare.
6. Quando un Proprietario accede per la prima volta con il single sign-on, le password della tua organizzazione vengono disattivate: da quel momento tutti accedono con il single sign-on, e i Proprietari ricevono un'e-mail.

### Password

Il riquadro **Password** mostra se **Consenti le password in questa organizzazione** è selezionato. Lo cambia solo il **Proprietario**.

- **Per consentire di nuovo le password**, selezionalo. Il riquadro elenca le persone che hanno ancora una password di prima: seleziona **Mantieni le loro password** per lasciargliela usare, altrimenti serve un nuovo link. La verifica in due passaggi resta.
- **Per disattivare le password**, il single sign-on deve essere attivo e un Proprietario deve avervi effettuato l'accesso dopo l'ultima modifica; se manca qualcosa, il riquadro lo dice. Chi ha effettuato l'accesso con la password esce dalla console e i link per la password smettono di funzionare.
- **Con le password disattivate**, il single sign-on non si può disattivare, rimuovere o spostare su un altro provider, i suoi domini e-mail devono includere un Proprietario che vi accede, e l'ultimo di questi Proprietari non può essere declassato, disattivato o rimosso. Attiva prima le password. Dopo aver cambiato il segreto client, provalo in una finestra privata prima di uscire.

### Se qualcuno non riesce ad accedere

- **Ha dimenticato la password**: **Password dimenticata?** nella pagina di accesso (presente quando il server può inviare e-mail), oppure inviagli un link per la password.
- **Ha perso il telefono o la passkey**: **Usa un codice di recupero** all'accesso; se non ne ha più, **Azzera verifica**.
- **«E-mail o password errate, oppure troppi tentativi»**: controlla l'e-mail, attendi qualche minuto, oppure **Sblocca**.
- **«Il tuo accesso è stato disattivato: chiedi a un proprietario o amministratore.»** (dalla versione 1.0.46): la persona è stata disattivata. Lo legge solo chi inserisce la password giusta; chiunque altro riceve il messaggio precedente. Premi **Attiva** se deve tornare ad accedere.
- **Nessuno riesce ad accedere** (l'unico Proprietario ha perso il telefono e i codici di recupero, o il single sign-on ha smesso di funzionare con le password disattivate): accedi con una chiave di amministrazione (**Altri modi per accedere**), oppure chiedi a chi gestisce il server di usare il comando `console-access` ([documentazione tecnica](../../operations.md#console-access), in inglese).

L'indirizzo di un webhook, di un'azione, di un server MCP, di un server di modelli di IA o di una fonte API o feed può contenere una chiave (l'indirizzo di un webhook di Slack o Teams lo è). Chi non può modificarlo (Redattori, Analisti, Operatori e Visualizzatori) ne vede solo il sito, per esempio `https://hooks.example.com`. Le fonti sito web, pagina e sitemap mostrano a tutti l'indirizzo intero, perché le loro pagine vengono citate ai visitatori.

**Errori frequenti.** Invitare un indirizzo diverso da quello registrato nel sistema di autenticazione. Rendere tutti amministratori. Dare agli operatori il ruolo **Redattore**: i redattori non possono rispondere ai visitatori. Dare il ruolo **Analista** a un responsabile a cui servono solo i numeri: l'analista legge ed esporta le conversazioni; **Visualizzatore** mostra solo le statistiche. Mandare un link per la password a una casella o a un canale condiviso: chi lo apre per primo imposta la password.

**Che cosa non fare.** **Rimuovi il single sign-on**: chi accede con il single sign-on esce subito dalla console (password e chiavi di amministrazione continuano a funzionare); con le password disattivate non è consentito. Nessuno può modificare o rimuovere sé stesso, così non ci si chiude fuori per errore: mantieni almeno due proprietari. L'ultimo proprietario non disattivato non può essere declassato, disattivato o rimosso, neppure con una chiave di amministrazione: prima rendi proprietario un'altra persona. Solo il **Proprietario** cambia il periodo di conservazione, elimina un assistente o un widget, attiva o disattiva le password e configura, cambia, attiva o disattiva e rimuove il single sign-on: chi controlla il sistema di autenticazione può accedere come qualsiasi persona invitata, un client, un segreto o un dominio e-mail sbagliato impedisce a tutti di accedere con il single sign-on, e disattivarlo lascia fuori chi accede solo tramite il single sign-on. L'**Amministratore** vede il single sign-on e il riquadro Password in sola lettura, con una riga che spiega perché.

## Impostazioni

La pagina è visibile solo a **Proprietario** e **Amministratore**.

### Dati e utilizzo

- **Elimina le conversazioni dopo (giorni)**: per quanto tempo si conservano conversazioni, allegati e ciò che l'assistente ricorda, contando dall'ultimo messaggio. Sono consigliati 90-180 giorni; decidi con il tuo RPD/DPO. Se il campo è vuoto le conversazioni si conservano per sempre e compare un avviso; se però l'assistenza tecnica ha impostato un valore predefinito sul server, il campo vuoto lo mostra in grigio e vale quel valore. Può cambiarlo solo il **Proprietario**: per l'**Amministratore** il campo è di sola lettura, con «Solo un Proprietario può cambiare per quanto tempo si conservano le conversazioni.», e **Salva** salva gli altri valori.
- **Limite giornaliero di token per widget**: il limite di ogni widget che non ne ha uno proprio. Ogni widget conta il proprio consumo: non è una quota condivisa. Se il campo è vuoto, vale il valore predefinito del server, mostrato in grigio.
- **Riepilogo settimanale delle analisi**: ogni 7 giorni raggruppa per argomento le domande della settimana e invia il riepilogo a un webhook (lo collega l'assistenza tecnica, ad esempio alla chat interna).

Premi **Salva**. I dati scaduti vengono eliminati definitivamente da un'attività che gira ogni ora.

### Aspetto della console

Serve a dare alla console l'aspetto di uno strumento della tua organizzazione. Lo vede chiunque acceda, con qualsiasi ruolo; possono modificarlo solo **Proprietario** e **Amministratore**.

- **Nome**: sostituisce «m-ai-a» nel menu, nella pagina di accesso e nella scheda del browser («Impostazioni · *il tuo nome*»). Al massimo 60 caratteri.
- **Sottotitolo**: la riga sotto il nome. Se resta vuoto, compare «Console di amministrazione» nella lingua di ciascuno.
- **Logo o icona**: **Scegli un'immagine…** (PNG, JPEG o WebP, fino a 200 KB; i file SVG non sono accettati). Compare accanto al nome e come icona della scheda del browser. È preferibile un'immagine quadrata; le altre forme vengono adattate su un riquadro bianco. **Rimuovi il logo** ripristina l'icona predefinita. Anche i widget possono mostrare questo logo sul pulsante e nell'intestazione (**Widget → Modifica → Icona del pulsante e dell'intestazione → Logo dell'organizzazione**).
- **Colore principale**: pulsanti, link ed evidenziazioni. Il colore del testo sui pulsanti e una tonalità più chiara per il tema scuro vengono calcolati automaticamente. Se il colore è troppo chiaro per essere letto su fondo bianco, compare un avviso: scegli una tonalità più scura. **Predefinito** ripristina il blu standard.
- **Contatto per l'assistenza**: a chi rivolgersi in caso di dubbi, ad esempio «Assistenza informatica, int. 1234». Compare nel menu dell'account e nella pagina di accesso come «Serve aiuto? …». Un indirizzo e-mail o un indirizzo `https://` diventa un link.

L'**Anteprima** mostra la parte alta del menu mentre scrivi. Premi **Salva**: la console cambia subito, senza ricaricare la pagina. **Ripristina l'aspetto predefinito** elimina tutto ciò che è stato impostato qui. Ogni modifica viene registrata nel **Registro delle attività**.

La pagina di accesso mostra il vostro aspetto quando questo server serve solo la vostra organizzazione; su un server condiviso da più organizzazioni mantiene l'aspetto standard.

### Dati del fornitore

Chi fornisce e gestisce questa installazione, per i documenti che chiedono il DPO di un ente o una gara: **Ragione sociale**, **Sede legale**, **Responsabile della protezione dei dati (DPO) o contatto privacy**, **Contatto per la sicurezza** (un indirizzo e-mail o una pagina `https://` a cui segnalare una vulnerabilità), **Periodo di supporto (mesi)** (per quanto tempo ogni versione riceve aggiornamenti di sicurezza), **Fornitore dell'hosting** e **Paese dell'hosting** (i paesi dell'UE sono contrassegnati «UE»). I modelli nella tua rete risultano trattare i dati nell'UE solo se il paese dell'hosting è nell'UE. I dati valgono per tutto il server. Lascia vuoto un campo finché non lo conosci, poi premi **Salva**. Su un server condiviso da più organizzazioni li imposta il gestore del server e tu li vedi in sola lettura, con «Li imposta il gestore di questo server.».

### Chiavi API

Chiavi per le integrazioni tecniche. In **Ambito** scegli **Contenuti per strumenti di IA (MCP)**, proposto per primo (permette ad altri strumenti di IA di leggere i tuoi contenuti; **Contenuti che la chiave può leggere** limita che cosa possono leggere), oppure **Accesso completo di amministrazione** (tutta l'interfaccia di amministrazione). **Crea la chiave** la mostra una sola volta. **Rinomina** cambia solo il nome (che compare in fondo al menu quando qualcuno accede con quella chiave); la chiave continua a funzionare. **Revoca** la disattiva subito; la chiave con cui hai effettuato l'accesso non si può revocare (accedi prima in un altro modo). Solo un **Proprietario** può creare, rinominare o revocare una chiave con **Accesso completo di amministrazione**; un **Amministratore** vede accanto la scritta «Solo un Proprietario può modificare questa chiave.». Crea chiavi solo su richiesta dell'assistenza tecnica e revoca quelle inutilizzate (controlla **Ultimo utilizzo**).

Le chiavi create prima della versione 1.0.45 iniziano con `ea_admin_` o `ea_mcp_` invece che con `ga_admin_` o `ga_mcp_`: funzionano ancora, ma dalla versione 1.0.48 possono smettere di funzionare. Crea una chiave nuova, passala all'integrazione, poi **Revoca** quella vecchia.

### Cancellare i dati di un visitatore

1. Trova l'identificativo del visitatore in **Conversazioni**, colonna **Visitatore** (`user:…` per un visitatore autenticato, `anon:…` per un anonimo).
2. Incollalo in **ID del visitatore**, premi **Cancella** e conferma «Cancellare tutte le conversazioni di …?».
3. Compare «N conversazioni eliminate.». Viene cancellato anche ciò che l'assistente ricordava di quella persona, e l'operazione resta nel **Registro delle attività**.

Le copie inviate altrove (un helpdesk, un'esportazione) non vengono toccate: vanno cancellate anche lì. Vedi la [guida su privacy e dati](privacy-e-dati.md#richieste-degli-interessati).

**Errori frequenti.** Ridurre la conservazione da un anno a 30 giorni: entro un'ora sparisce tutto ciò che ha più di 30 giorni. Se ti serve, esporta prima. Incollare un identificativo incompleto.

**Che cosa non fare.** **Cancella**: **Non si può annullare**. **Revoca** di una chiave ancora usata da un'integrazione: si ferma subito. Conservare le chiavi in documenti o e-mail.

## Registro delle attività

**A che cosa serve.** Registra ogni modifica fatta dalla console o dall'interfaccia di amministrazione, ogni esportazione e cancellazione di conversazioni, ogni accesso alla console e ogni accesso negato. Le voci non si possono modificare né eliminare e si conservano per 400 giorni, salvo diversa impostazione del server. La pagina è visibile solo a **Proprietario** e **Amministratore**.

La tabella mostra **Quando**, **Azione**, **Oggetto** (il nome o l'identificativo di ciò che è cambiato) e **Autore**; **non eseguita** indica un tentativo respinto. **Dettagli** apre la voce con l'indirizzo IP e, in **Dettagli tecnici**, tutti i dati registrati (chiavi e password restano nascoste). Per restringere l'elenco usa **Cosa è stato modificato** (un tipo di modifica, oppure **Tutto**), **Dal** e **Al**, oppure scrivi nella casella di ricerca l'identificativo di ciò che è stato modificato (ad esempio `wgt_…`).

Usalo per sapere chi ha modificato un assistente e quando, per verificare con il tuo RPD/DPO esportazioni e cancellazioni, o per capire che cosa è cambiato poco prima di un problema. La semplice lettura di una conversazione non viene registrata: solo modifiche, esportazioni e cancellazioni.

**Che cosa non fare.** Qui non si può eliminare nulla. Le voci contengono gli indirizzi IP del personale: non condividerle oltre le persone che ne hanno bisogno.

## Altre pagine

**Azioni**, **Procedure**, **Server MCP** e **Webhook** collegano l'assistente ad altri sistemi: consultare lo stato di una pratica o di un ordine, aprire una segnalazione, seguire una procedura passo per passo, inviare eventi a un helpdesk. Si configurano con l'assistenza tecnica; la documentazione tecnica, in inglese, è in [tools](../../tools.md) e [MCP](../../mcp.md).

**Server MCP: approvare gli strumenti.** Un server MCP collegato offre degli strumenti, per esempio «apri una segnalazione». L'assistente usa uno strumento solo dopo che una persona che ha effettuato l'accesso come **Proprietario** o **Amministratore** lo ha approvato in **Server MCP → Strumenti**, e il modello di IA legge la descrizione approvata. Ogni strumento mostra per primo il suo titolo: le parole che i visitatori vedono nella chat a ogni chiamata e quando si chiede loro conferma (uno strumento senza titolo, o con soli spazi, mostra il nome che ne fa la chat, cioè l'etichetta del server e il nome dello strumento, per esempio «Sportello: apri segnalazione»), con il nome dello strumento sotto. Uno strumento che il server aggiunge resta lì in attesa come **Nuovo**. Uno strumento che il server modifica è indicato come **Modificato**, con il testo approvato e quello nuovo affiancati, e l'assistente non lo usa finché non approvi la modifica. **Chiedi conferma al visitatore prima di ogni chiamata** è attivo per ogni strumento che approvi: togli la spunta solo per uno strumento che hai verificato che legge soltanto i dati, anche quando il server lo dichiara. Uno strumento è segnalato quando il testo del server conteneva caratteri invisibili (tolti prima che tu lo legga), quando il server elenca due strumenti con lo stesso nome (si tiene solo il primo) o quando i suoi campi non si possono controllare prima di una chiamata. Gli altri ruoli, e una chiave di amministrazione, possono vedere gli strumenti, ma non approvarli. Ogni approvazione resta nel registro delle attività. L'elenco dei server MCP indica quanti strumenti sono in attesa di approvazione e, per ogni strumento in uso, se chiede prima conferma al visitatore. Nel modulo di un assistente (**Impostazioni avanzate → Server MCP**) ogni server dice quanti dei suoi strumenti l'assistente può usare e quanti sono in attesa di approvazione. Gli strumenti che i server offrivano prima dell'aggiornamento alla versione 1.0.45 sono stati approvati automaticamente, così com'erano: controllali una volta in **Strumenti**, soprattutto quelli che vengono eseguiti senza chiedere conferma.

## Una routine settimanale

Mezz'ora alla settimana basta per migliorare l'assistente con continuità:

1. **Panoramica**, ultimi 7 giorni: ci sono avvisi in **Stato e previsioni**? Qualcosa in **Da controllare**?
2. **Analisi → Argomenti → Analizza gli ultimi 7 giorni**: individua uno o due argomenti che vanno peggio.
3. Per ciascuno, scrivi o correggi la pagina del sito, oppure aggiungi una risposta verificata.
4. **Lacune nei contenuti**: usa **Scrivi la risposta** per le domande più frequenti.
5. **Risposte valutate non utili**: leggi i commenti e, dove serve, usa **Correggi questa risposta**.
6. Aggiungi alla serie di test le domande che hai corretto, poi premi **Esegui la serie di test**.
7. Una volta al mese: controlla **Utenti e accesso** (persone non più in servizio), le **Chiavi API** inutilizzate e, nel **Registro delle attività**, esportazioni e cancellazioni.
