/** Italian: see types.ts. */
import type { ServerLanguage } from "./types.js";

export default {
  name: "Italiano",
  englishName: "Italian",
  address: { default: "informal" },
  messages: {
    extractiveIntro: "Ecco cosa ho trovato nelle fonti disponibili:",
    extractiveNothing:
      "Non ho trovato nulla su questo argomento nelle fonti che posso consultare. Prova a riformulare la domanda oppure rivolgiti all'ufficio competente.",
    refusal: "Mi dispiace, non posso aiutarti con questa richiesta.",
    failed: {
      model_error: "Il servizio di intelligenza artificiale non è al momento disponibile. Riprova tra poco.",
      timeout: "La risposta ha richiesto troppo tempo. Riprova.",
      internal_error: "Si è verificato un errore durante la risposta. Riprova.",
      executor_lost: "La risposta si è interrotta. Riprova.",
    },
    paused: "L'assistente è sospeso per il momento. Riprova più tardi.",
    handoff: "Ho inoltrato la tua richiesta a un operatore. Ti risponderemo il prima possibile.",
    handoffOriginal: "La tua richiesta è stata inoltrata al personale. Ecco il suo messaggio, nella lingua originale:",
    guardrailRefusal: "Mi dispiace, non posso aiutarti con questa richiesta. Posso esserti utile in altro modo?",
    guardrailSupport:
      "Sembra che tu stia attraversando un momento difficile. Non devi affrontarlo senza aiuto: parlane con una persona di cui ti fidi oppure, se sei in pericolo, chiama il 112 o un servizio di ascolto.",
    draftPlaceholder: "[da verificare: data di consegna]",
    draftNeedsModel: "Per preparare una bozza serve un modello linguistico: collegane uno in Modelli di IA (o nella configurazione del server).",
    draftNoVisitor: "Il visitatore non ha ancora scritto nulla.",
    draftNothingNew: "Il visitatore non ha scritto nulla dopo l'ultima risposta del team.",
    draftFailed: "Il modello non ha restituito una bozza. Riprova o controlla il modello in Modelli di IA.",
    teamName: "Operatore",
    quotesModeNotice: "L'assistente risponde con i passaggi delle fonti, senza scrivere un riassunto.",
    handoffCard: {
      question: "Vuoi parlare con un operatore?",
      line: "La richiesta arriva al personale dell'ufficio.",
      yes: "Sì, parla con un operatore",
      no: "No, continua con l'assistente",
      cancel: "Annulla la richiesta",
      busy: "In questo momento gli operatori sono tutti occupati. Puoi continuare a scrivere qui all'assistente.",
    },
    handoffUnavailable: "Al momento non c'è nessuno del team disponibile.",
    nextAvailable: "Il team torna {when}.",
    availableUntil: "Una persona del team è disponibile fino alle {time}.",
    handoffRecorded: "Ho inoltrato la tua richiesta al team. Al momento non c'è nessuno disponibile: ti risponderanno qui {when}.",
    when: {
      at: { today: "oggi alle {time}", tomorrow: "domani alle {time}", weekday: "{weekday} alle {time}", date: "{weekday} {date} alle {time}" },
      from: { today: "a partire dalle {time} di oggi", tomorrow: "a partire da domani alle {time}", weekday: "a partire da {weekday} alle {time}", date: "a partire da {weekday} {date} alle {time}" },
      atOne: { today: "oggi all'{time}", tomorrow: "domani all'{time}", weekday: "{weekday} all'{time}", date: "{weekday} {date} all'{time}" },
      fromOne: { today: "a partire dall'{time} di oggi", tomorrow: "a partire da domani all'{time}", weekday: "a partire da {weekday} all'{time}", date: "a partire da {weekday} {date} all'{time}" },
      untilOne: "Una persona del team è disponibile fino all'{time}.",
    },
    answersOnlyIn: "Rispondo solo in {languages}.",
    languageInList: "{language}",
    officialIn: "Testo ufficiale in {language}: {refs}",
  },
  newAssistant: {
    greeting: "Come posso aiutarti?",
    disclaimer: "Stai parlando con un assistente basato sull'intelligenza artificiale, che può commettere errori: verifica le informazioni importanti.",
  },
  seed: {
    assistantName: "Assistente",
    greeting: "Ciao! Chiedimi qualsiasi cosa su questo prodotto.",
    suggestions: ["Come si inserisce l'assistente in un sito?", "Come funzionano gli utenti autenticati?", "Quali modelli di IA sono supportati?"],
    disclaimer: "Le risposte sono generate dall'intelligenza artificiale e possono contenere errori. Verifica le informazioni importanti.",
  },
} satisfies ServerLanguage;
