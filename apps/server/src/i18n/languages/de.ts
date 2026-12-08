/** German: see types.ts. */
import type { ServerLanguage } from "./types.js";

export default {
  name: "Deutsch",
  englishName: "German",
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
    handoff: "Ich habe Ihre Anfrage an einen Mitarbeiter weitergeleitet. Wir melden uns so schnell wie möglich.",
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
    channel: {
      privacy: "Datenschutzhinweise: {url}",
      failed: "Die Antwort konnte nicht abgeschlossen werden. Bitte senden Sie Ihre Frage erneut.",
      busy: "Gerade kommen zu viele Fragen an. Bitte versuchen Sie es in einigen Minuten erneut.",
      unread: {
        audio: "Sprachnachrichten kann ich noch nicht anhören: Bitte schreiben Sie Ihre Frage.",
        image: "Bilder und Videos kann ich noch nicht sehen: Bitte beschreiben Sie in Worten, was Sie brauchen.",
        file: "Dateien kann ich noch nicht öffnen: Bitte schreiben Sie Ihre Frage.",
        other: "Ich lese vorerst nur geschriebene Nachrichten: Bitte schreiben Sie Ihre Frage.",
      },
      released: "Sie sprechen wieder mit dem Assistenten.",
      declined: "Dieser Schritt kann auf der Website erledigt werden.",
      stopped: "Sie erhalten hier keine Nachrichten mehr. Schreiben Sie wieder, wann immer Sie möchten.",
      stopWords: ["stop", "stopp", "abmelden"],
      chooseNumber: "Antworten Sie mit der Nummer Ihrer Wahl.",
    },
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
