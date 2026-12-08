/** Italian: see types.ts. */
import type { ServerLanguage } from "./types.js";

export default {
  name: "Italiano",
  englishName: "Italian",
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
    handoff: "Ho inoltrato la tua richiesta a un operatore. Ti risponderemo il prima possibile.",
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
    channel: {
      privacy: "Informativa privacy: {url}",
      failed: "Non è stato possibile completare la risposta. Invia di nuovo la tua domanda.",
      busy: "In questo momento arrivano troppe domande. Riprova tra qualche minuto.",
      unread: {
        audio: "Non posso ancora ascoltare i messaggi vocali: scrivi la tua domanda.",
        image: "Non posso ancora vedere immagini o video: descrivi a parole ciò che ti serve.",
        file: "Non posso ancora aprire i file: scrivi la tua domanda.",
        other: "Per ora leggo solo i messaggi scritti: scrivi la tua domanda.",
      },
      released: "Ora stai di nuovo parlando con l'assistente.",
      declined: "Questo passaggio si può completare sul sito.",
      stopped: "Non riceverai altri messaggi qui. Scrivi di nuovo quando ti serve.",
      stopWords: ["stop", "disiscrivimi"],
      chooseNumber: "Rispondi con il numero della tua scelta.",
    },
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
