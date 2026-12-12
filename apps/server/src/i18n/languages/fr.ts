/** French: see types.ts. */
import type { ServerLanguage } from "./types.js";

export default {
  name: "Français",
  englishName: "French",
  address: { default: "formal" },
  messages: {
    extractiveIntro: "Voici ce que j'ai trouvé dans la documentation :",
    extractiveNothing:
      "Je n'ai rien trouvé à ce sujet dans la documentation à laquelle j'ai accès. Essayez de reformuler votre question ou contactez l'équipe d'assistance.",
    refusal: "Désolé, je ne peux pas vous aider avec cette demande.",
    failed: {
      model_error: "Le service d'IA est momentanément indisponible. Veuillez réessayer dans un instant.",
      timeout: "La réponse a pris trop de temps. Veuillez réessayer.",
      internal_error: "Une erreur s'est produite pendant la réponse. Veuillez réessayer.",
      executor_lost: "La réponse a été interrompue. Veuillez réessayer.",
    },
    paused: "L'assistant est en pause pour le moment. Veuillez réessayer plus tard.",
    handoff: "J'ai transmis votre demande à un conseiller. Nous vous répondrons dès que possible.",
    handoffOriginal: "Votre demande a été transmise à l'équipe. Voici son message, dans sa langue d'origine :",
    guardrailRefusal: "Désolé, je ne peux pas vous aider sur ce point. Puis-je vous aider autrement ?",
    guardrailSupport:
      "Vous semblez traverser un moment difficile. Vous n'avez pas à y faire face sans aide : parlez-en à une personne de confiance ou, si vous êtes en danger, appelez une ligne d'écoute ou les services d'urgence.",
    draftPlaceholder: "[à vérifier : date de livraison]",
    draftNeedsModel: "Pour rédiger un brouillon, il faut un modèle de langage : connectez-en un dans Modèles d'IA (ou dans la configuration du serveur).",
    draftNoVisitor: "Le visiteur n'a encore rien écrit.",
    draftNothingNew: "Le visiteur n'a rien écrit depuis la dernière réponse de l'équipe.",
    draftFailed: "Le modèle n'a pas renvoyé de brouillon. Réessayez ou vérifiez le modèle dans Modèles d'IA.",
    teamName: "Équipe d'assistance",
    quotesModeNotice: "L'assistant répond avec des passages de ses sources, sans rédiger de résumé.",
    handoffCard: {
      question: "Voulez-vous parler à une personne ?",
      line: "La demande est transmise au personnel du bureau.",
      yes: "Oui, parler à une personne",
      no: "Non, continuer avec l'assistant",
      cancel: "Annuler la demande",
      busy: "Tous nos conseillers sont occupés pour le moment. Vous pouvez continuer à écrire ici à l'assistant.",
    },
    handoffUnavailable: "Personne de l'équipe n'est disponible pour le moment.",
    nextAvailable: "L'équipe est de retour {when}.",
    availableUntil: "Quelqu'un de l'équipe est disponible jusqu'à {time}.",
    handoffRecorded: "J'ai transmis votre demande à l'équipe. Personne n'est disponible pour le moment : quelqu'un vous répondra ici {when}.",
    when: {
      at: { today: "aujourd'hui à {time}", tomorrow: "demain à {time}", weekday: "{weekday} à {time}", date: "le {weekday} {date} à {time}" },
      from: { today: "à partir de {time} aujourd'hui", tomorrow: "à partir de demain à {time}", weekday: "à partir de {weekday} à {time}", date: "à partir du {weekday} {date} à {time}" },
      firstDay: "1er",
    },
    answersOnlyIn: "Je réponds uniquement {languages}.",
    languageInList: "en {language}",
    officialIn: "Texte officiel en {language} : {refs}",
  },
  newAssistant: {
    greeting: "Bonjour ! Comment puis-je vous aider ?",
    disclaimer: "Vous échangez avec un assistant d'intelligence artificielle. Il peut se tromper : vérifiez les informations importantes.",
  },
  seed: {
    assistantName: "Assistant",
    greeting: "Bonjour ! Posez-moi vos questions sur ce produit.",
    suggestions: ["Comment intégrer l'assistant à un site ?", "Comment fonctionnent les utilisateurs connectés ?", "Quels modèles d'IA sont pris en charge ?"],
    disclaimer: "Les réponses de l'IA peuvent contenir des erreurs. Vérifiez les informations importantes.",
  },
} satisfies ServerLanguage;
