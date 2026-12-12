/** German: see types.ts. */
import type { ServerLanguage } from "./types.js";

export default {
  name: "Deutsch",
  englishName: "German",
  address: { default: "formal" },
  messages: {
    extractiveIntro: "Das habe ich in der Dokumentation gefunden:",
    extractiveNothing:
      "In der Dokumentation, auf die ich Zugriff habe, habe ich dazu nichts gefunden. Formulieren Sie die Frage bitte anders oder wenden Sie sich an das Support-Team.",
    refusal: "Entschuldigung, bei dieser Anfrage kann ich nicht helfen.",
    failed: {
      model_error: "Der KI-Dienst ist vorübergehend nicht erreichbar. Bitte versuchen Sie es gleich noch einmal.",
      timeout: "Die Antwort hat zu lange gedauert. Bitte versuchen Sie es noch einmal.",
      internal_error: "Beim Antworten ist ein Fehler aufgetreten. Bitte versuchen Sie es noch einmal.",
      executor_lost: "Die Antwort wurde unterbrochen. Bitte versuchen Sie es noch einmal.",
    },
    paused: "Der Assistent ist vorübergehend pausiert. Bitte versuchen Sie es später noch einmal.",
    handoff: "Ich habe Ihre Anfrage an einen Mitarbeiter weitergeleitet. Wir melden uns so schnell wie möglich.",
    handoffOriginal: "Ihre Anfrage wurde an das Team weitergeleitet. Hier ist seine Nachricht in der Originalsprache:",
    guardrailRefusal: "Entschuldigung, dabei kann ich nicht helfen. Kann ich Ihnen anders weiterhelfen?",
    guardrailSupport:
      "Es klingt, als gingen Sie gerade durch eine schwere Zeit. Sie müssen das nicht allein bewältigen: Sprechen Sie mit einer Person, der Sie vertrauen, oder wenden Sie sich an eine Krisenhotline oder den Notruf, wenn Sie in Gefahr sind.",
    draftPlaceholder: "[prüfen: Lieferdatum]",
    draftNeedsModel: "Für einen Entwurf wird ein Sprachmodell benötigt: Verbinden Sie eines unter KI-Modelle (oder in der Serverkonfiguration).",
    draftNoVisitor: "Der Besucher hat noch nichts geschrieben.",
    draftNothingNew: "Der Besucher hat seit der letzten Antwort des Teams nichts geschrieben.",
    draftFailed: "Das Modell hat keinen Entwurf geliefert. Versuchen Sie es erneut oder prüfen Sie das Modell unter KI-Modelle.",
    teamName: "Support-Team",
    quotesModeNotice: "Der Assistent antwortet mit Auszügen aus seinen Quellen, ohne eine Zusammenfassung zu schreiben.",
    handoffCard: {
      question: "Möchten Sie mit einer Person sprechen?",
      line: "Die Anfrage geht an die Mitarbeiter des Büros.",
      yes: "Ja, mit einer Person sprechen",
      no: "Nein, weiter mit dem Assistenten",
      cancel: "Anfrage abbrechen",
      busy: "Im Moment sind alle Mitarbeiter beschäftigt. Sie können hier weiter dem Assistenten schreiben.",
    },
    handoffUnavailable: "Im Moment ist niemand aus dem Team erreichbar.",
    nextAvailable: "Das Team ist {when} wieder da.",
    availableUntil: "Jemand aus dem Team ist bis {time} Uhr erreichbar.",
    handoffRecorded: "Ich habe Ihre Anfrage an das Team weitergeleitet. Im Moment ist niemand erreichbar: Sie erhalten hier {when} eine Antwort.",
    when: {
      at: { today: "heute um {time} Uhr", tomorrow: "morgen um {time} Uhr", weekday: "am {weekday} um {time} Uhr", date: "am {weekday}, {date}, um {time} Uhr" },
      from: { today: "ab {time} Uhr", tomorrow: "ab morgen um {time} Uhr", weekday: "ab {weekday} um {time} Uhr", date: "ab {weekday}, {date}, um {time} Uhr" },
    },
    answersOnlyIn: "Ich antworte nur auf {languages}.",
    languageInList: "{language}",
    officialIn: "Offizieller Text auf {language}: {refs}",
  },
  newAssistant: {
    greeting: "Hallo! Wie kann ich Ihnen helfen?",
    disclaimer: "Sie sprechen mit einem KI-Assistenten. Er kann sich irren: Prüfen Sie wichtige Informationen.",
  },
  seed: {
    assistantName: "Assistent",
    greeting: "Hallo! Fragen Sie mich alles zu diesem Produkt.",
    suggestions: ["Wie binde ich den Assistenten in eine Website ein?", "Wie funktionieren angemeldete Benutzer?", "Welche KI-Modelle werden unterstützt?"],
    disclaimer: "KI-Antworten können Fehler enthalten. Prüfen Sie wichtige Informationen.",
  },
} satisfies ServerLanguage;
