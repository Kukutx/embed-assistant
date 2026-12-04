/**
 * Texts the server itself writes into a conversation (offline extractive answers, refusals,
 * failures), in the language of the run, and short texts for the team (reply drafts). Texts an
 * admin stored on an assistant (guardrail messages, handoff message...) are used as written,
 * except the built-in defaults and the templates' texts, which each visitor gets in their language,
 * and the handoff message the admin wrote in the visitor's language (see handoffMessage).
 */
import { DEFAULT_HANDOFF_MESSAGE, DEFAULT_REFUSAL_MESSAGE, DEFAULT_SUPPORT_MESSAGE, type HandoffConfig } from "@embed-assistant/protocol";
import { templateTexts } from "../templates/assistants.js";

export const LANGUAGES = ["en", "it", "zh", "es", "fr", "de"] as const;
export type Language = (typeof LANGUAGES)[number];

/** Codes of run.failed events that carry a server-written message. */
export type FailureCode = "model_error" | "timeout" | "internal_error" | "executor_lost";

export interface Messages {
  extractiveIntro: string;
  extractiveNothing: string;
  refusal: string;
  failed: Record<FailureCode, string>;
  /** Defaults of assistant settings, used when the assistant keeps the English default. */
  handoff: string;
  guardrailRefusal: string;
  guardrailSupport: string;
  /** Reply drafts: the placeholder example the model is shown, and why no draft could be written. */
  draftPlaceholder: string;
  draftNeedsModel: string;
  draftNoVisitor: string;
  draftNothingNew: string;
  draftFailed: string;
  /** Name visitors see for a person on the team who has none of their own. */
  teamName: string;
}

const MESSAGES: Record<Language, Messages> = {
  en: {
    extractiveIntro: "Here is what I found in the documentation:",
    extractiveNothing:
      "I couldn't find anything about that in the documentation I have access to. Try rephrasing your question, or contact the support team.",
    refusal: "Sorry, I can't help with that request.",
    failed: {
      model_error: "The AI service is temporarily unavailable. Please try again in a moment.",
      timeout: "The answer took too long. Please try again.",
      internal_error: "Something went wrong while answering. Please try again.",
      executor_lost: "The answer was interrupted. Please try again.",
    },
    handoff: DEFAULT_HANDOFF_MESSAGE,
    guardrailRefusal: DEFAULT_REFUSAL_MESSAGE,
    guardrailSupport: DEFAULT_SUPPORT_MESSAGE,
    draftPlaceholder: "[check: delivery date]",
    draftNeedsModel: "Drafting needs a language model: connect one under AI models (or in the server configuration).",
    draftNoVisitor: "The visitor has not written anything yet.",
    draftNothingNew: "The visitor has not written since the team's last reply.",
    draftFailed: "The model did not return a draft. Try again, or check the model under AI models.",
    teamName: "Support team",
  },
  it: {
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
  },
  zh: {
    extractiveIntro: "以下是我在文档中找到的内容：",
    extractiveNothing: "在我能查阅的文档中没有找到相关内容。请换一种方式提问，或联系客服团队。",
    refusal: "抱歉，我无法协助处理这个请求。",
    failed: {
      model_error: "AI 服务暂时不可用，请稍后再试。",
      timeout: "回答用时过长，请重试。",
      internal_error: "回答时出现问题，请重试。",
      executor_lost: "回答已中断，请重试。",
    },
    handoff: "已将你的请求转给人工客服，我们会尽快回复你。",
    guardrailRefusal: "抱歉，这个问题我无法协助。还有其他可以帮你的吗？",
    guardrailSupport: "你似乎正在经历一段艰难的时期。你不必独自面对：请联系你信任的人；如果你身处危险，请拨打当地的危机热线或急救电话。",
    draftPlaceholder: "[待核实：交付日期]",
    draftNeedsModel: "起草回复需要一个语言模型：请在“AI 模型”中连接一个（或在服务器配置中设置）。",
    draftNoVisitor: "访客还没有写任何内容。",
    draftNothingNew: "访客在团队上次回复后还没有写新内容。",
    draftFailed: "模型没有返回草稿。请重试，或在“AI 模型”中检查模型。",
    teamName: "人工客服",
  },
  es: {
    extractiveIntro: "Esto es lo que he encontrado en la documentación:",
    extractiveNothing:
      "No he encontrado nada sobre eso en la documentación a la que tengo acceso. Prueba a reformular la pregunta o contacta con el equipo de soporte.",
    refusal: "Lo siento, no puedo ayudarte con esa solicitud.",
    failed: {
      model_error: "El servicio de IA no está disponible en este momento. Inténtalo de nuevo en unos instantes.",
      timeout: "La respuesta ha tardado demasiado. Inténtalo de nuevo.",
      internal_error: "Algo ha fallado al responder. Inténtalo de nuevo.",
      executor_lost: "La respuesta se ha interrumpido. Inténtalo de nuevo.",
    },
    handoff: "He pasado tu solicitud a un agente. Te responderemos lo antes posible.",
    guardrailRefusal: "Lo siento, no puedo ayudarte con eso. ¿Puedo ayudarte en algo más?",
    guardrailSupport:
      "Parece que estás pasando por un momento difícil. No tienes que afrontarlo sin ayuda: habla con alguien de confianza o, si estás en peligro, llama a una línea de crisis o a los servicios de emergencia.",
    draftPlaceholder: "[comprobar: fecha de entrega]",
    draftNeedsModel: "Para redactar un borrador hace falta un modelo de lenguaje: conecta uno en Modelos de IA (o en la configuración del servidor).",
    draftNoVisitor: "El visitante aún no ha escrito nada.",
    draftNothingNew: "El visitante no ha escrito nada desde la última respuesta del equipo.",
    draftFailed: "El modelo no ha devuelto un borrador. Inténtalo de nuevo o revisa el modelo en Modelos de IA.",
    teamName: "Equipo de atención",
  },
  fr: {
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
    handoff: "J'ai transmis votre demande à un conseiller. Nous vous répondrons dès que possible.",
    guardrailRefusal: "Désolé, je ne peux pas vous aider sur ce point. Puis-je vous aider autrement ?",
    guardrailSupport:
      "Vous semblez traverser un moment difficile. Vous n'avez pas à y faire face sans aide : parlez-en à une personne de confiance ou, si vous êtes en danger, appelez une ligne d'écoute ou les services d'urgence.",
    draftPlaceholder: "[à vérifier : date de livraison]",
    draftNeedsModel: "Pour rédiger un brouillon, il faut un modèle de langage : connectez-en un dans Modèles d'IA (ou dans la configuration du serveur).",
    draftNoVisitor: "Le visiteur n'a encore rien écrit.",
    draftNothingNew: "Le visiteur n'a rien écrit depuis la dernière réponse de l'équipe.",
    draftFailed: "Le modèle n'a pas renvoyé de brouillon. Réessayez ou vérifiez le modèle dans Modèles d'IA.",
    teamName: "Équipe d'assistance",
  },
  de: {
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
  },
};

const NAMES: Record<Language, string> = { en: "English", it: "Italian", zh: "Chinese", es: "Spanish", fr: "French", de: "German" };

/** The language's English name, for instructions to a model. */
export const languageName = (language: Language): string => NAMES[language];

/** Assistant texts with a built-in default. */
export type DefaultTextKey = "handoff" | "guardrailRefusal" | "guardrailSupport";

/**
 * Earlier wordings of the built-in texts, from older servers and consoles: assistants may have stored
 * them, so they still count as the default.
 */
const EARLIER: Partial<Record<DefaultTextKey, string[]>> = {
  handoff: [
    "I've passed this conversation to our team. Someone will get back to you as soon as possible.",
    "I've passed this conversation to our team.",
    "Ho passato la conversazione al nostro team. Ti risponderemo il prima possibile.",
    "Ho passato questa conversazione al nostro team. Qualcuno ti risponderà il prima possibile.",
    "Ho passato questa conversazione al nostro team.",
    "Ho inoltrato la tua richiesta a un operatore.",
    "已将对话转给我们的团队，我们会尽快回复你。",
    "已将你的请求转给工作人员，我们会尽快回复你。",
    "我已把你的请求转给工作人员，我们会尽快回复你。",
    "我已把你的请求转给工作人员。",
    "我已经把这段对话转给我们的团队，会尽快有人回复你。",
    "我已经把这段对话转给我们的团队。",
    "He pasado la conversación a nuestro equipo. Te responderemos lo antes posible.",
    "J'ai transmis la conversation à notre équipe. Nous vous répondrons dès que possible.",
    "Ich habe das Gespräch an unser Team weitergegeben. Wir melden uns so schnell wie möglich.",
  ],
  guardrailRefusal: [
    "Mi dispiace, non posso aiutarti con questo. Posso aiutarti in altro modo?",
    "Mi dispiace, su questo non posso aiutarti. Posso esserti utile in altro modo?",
    "抱歉，这个我帮不上忙。还有其他可以帮你的吗？",
  ],
};

const { groups: TEMPLATE_TEXTS, defaults: TEMPLATE_DEFAULTS } = templateTexts();

/** A built-in default in any language or wording (the templates' fallback texts included). */
const isBuiltIn = (text: string, key: DefaultTextKey) =>
  LANGUAGES.some((l) => MESSAGES[l][key] === text) || (EARLIER[key]?.includes(text) ?? false) || (key !== "guardrailSupport" && TEMPLATE_DEFAULTS[key].includes(text));

/** The template text group whose own text `text` is (in any language, or an earlier wording), if any. */
function templateGroup(text: string, key: DefaultTextKey): Partial<Record<string, string>> | null {
  const g = TEMPLATE_TEXTS.find((x) => x.key === key && (Object.values(x.own).includes(text) || x.earlier.includes(text)));
  return g ? g.own : null;
}

/**
 * A stored assistant text for a visitor: the version in their language when it is a template's text
 * or a built-in default (in any language: older releases stored them as shown in the console),
 * otherwise the text as written.
 */
export function localizedDefault(stored: string, language: string | null | undefined, key: DefaultTextKey): string {
  const text = stored.trim();
  const l = languageOf(language) ?? "en";
  // Templates first: one may use a wording that is also a built-in text. Without this language: the built-in default in it.
  const group = templateGroup(text, key);
  if (group) return group[l] ?? MESSAGES[l][key];
  return isBuiltIn(text, key) ? MESSAGES[l][key] : stored;
}

/**
 * The text to store: a built-in default in English, a template's text in its English version,
 * whatever language the console showed (localizedDefault gives each visitor theirs). A template
 * text without an English version of its own, and any other text, as written.
 */
export function storedText(text: string, key: DefaultTextKey): string {
  const t = text.trim();
  const group = templateGroup(t, key);
  // Storing the built-in default instead would lose the template's wording.
  if (group) return group.en && !isBuiltIn(group.en, key) ? group.en : text;
  return isBuiltIn(t, key) ? MESSAGES.en[key] : text;
}

/** The first supported language of an Accept-Language header (by weight), or null. */
export function preferredLanguage(header: string | null | undefined): Language | null {
  const ranked = (header ?? "")
    .split(",")
    .map((part, i) => {
      const [tag, ...params] = part.trim().split(";");
      const q = Number(params.find((p) => p.trim().startsWith("q="))?.trim().slice(2) ?? 1);
      return { tag: tag ?? "", q: Number.isFinite(q) ? q : 0, i };
    })
    .filter((x) => x.tag && x.q > 0)
    .sort((a, b) => b.q - a.q || a.i - b.i);
  for (const r of ranked) {
    const l = languageOf(r.tag);
    if (l) return l;
  }
  return null;
}

export function messages(language: string | null | undefined): Messages {
  return MESSAGES[languageOf(language) ?? "en"];
}

/** The supported language of a locale tag (`it-IT` -> `it`, `zh-Hans-CN` -> `zh`), or null. */
export function languageOf(locale: string | null | undefined): Language | null {
  const base = locale?.trim().toLowerCase().split(/[-_]/)[0];
  return (LANGUAGES as readonly string[]).includes(base ?? "") ? (base as Language) : null;
}

/**
 * A language for guessing what language a visitor writes in. `words`: frequent function words and
 * words of everyday requests. `endings`: word endings typical of it. `letters`: letters beyond the
 * script's basic ones that it uses; `own`: those hardly any other language uses. `guard`: a row for
 * several close languages, never given as the answer, that only keeps their texts from being taken
 * for another language. Adding a language means adding a row (and its name in OTHER_NAMES).
 */
interface LanguageRow {
  words: string;
  endings?: string;
  letters?: string;
  own?: string;
  guard?: boolean;
}

const LATIN_ROWS: Record<string, LanguageRow> = {
  en: {
    words:
      "the a an is are was were be been am how what why where when which who whom whose do does did done can could should would will shall may might must " +
      "i i' my me mine you you' your yours he she his her him it it' its we we' our ours us they they' their them this that that' these those there there' here " +
      "to of and or but for with from at on in into by about after before than then not no yes if so as also just only still already yet very too much many more most " +
      "any some every each other another someone somebody anyone anything something nothing nobody everyone please thanks thank hello hi hey dear " +
      "don' doesn' didn' can' couldn' won' wouldn' shouldn' isn' aren' wasn' hasn' haven' what' where' who' how' let' " +
      "need needs needed want wants wanted like get got know have has had pay paid paying payment find found lost lose forgot forget renew apply applied book " +
      "booked booking change cancel send sent receive received open opened closed close go going make take give tell call talk speak say see look wait work " +
      "live moved move register registered sign use try keep read write think understand mean run runs charged again twice back out up down off over under " +
      "without during since until because while able possible enough same different own sure wrong right new old good bad first last next near nearby way " +
      "high low question answer problem information list permit license licence collection calendar canteen english language school office hours " +
      "opening time today tomorrow yesterday day days week weekend month year morning afternoon evening night monday tuesday wednesday thursday friday " +
      "saturday sunday sundays price cost costs fee fees free tax waste bin rubbish garbage appointment certificate document documents website account refund " +
      "child children son daughter kids wife husband mother father mom mum dad family home house flat apartment street road town city hall council mayor " +
      "library doctor number phone address name surname resident residence person people human someone care service services site ten transport regards",
    endings: "ight ough",
  },
  it: {
    words:
      "auto persona persone pagina pagine problema problemi telefoni primi primo disponibile " +
      "il lo la i gli le l' un uno una un' di d' del dello della dei degli delle dell' a ad al allo alla ai agli alle all' da dal dallo dalla dai dagli dalle dall' " +
      "in nel nello nella nei negli nelle nell' su sul sullo sulla sui sugli sulle sull' con col per tra fra che ch' chi cosa cos' come com' dove dov' quando " +
      "quanto quanta quanti quante perché perchè perche qual qual' quale quali e ed è é o od oppure ma però se non né ne anche ancora già gia più piu molto molti " +
      "molta poco tutto tutti tutta tutte questo questa questi queste quest' quello quella quelli quelle quell' qui qua ci c' mi ti si sì vi mio mia miei mie tuo " +
      "tua tuoi suo sua suoi sue nostro nostra nostri vostro vostra loro io tu lui lei noi voi sono sei siamo siete ho hai ha abbiamo avete hanno sto sta stato " +
      "stata faccio fa fare posso puoi può puo possiamo potete possono potrei devo deve devi dobbiamo dovrei voglio vuole vorrei volevo vorremmo serve servono " +
      "bisogno sapere chiedere riesco funziona capito capisco ripetere senso dimmi allora quindi invece dopo prima durante senza presso dentro fuori sopra sotto " +
      "verso mai bene certo vero giusto perfetto sbagliato sbagliata nuovo nuova vecchio ecco grazie prego ciao buongiorno buonasera salve scusi scusa favore " +
      "aiuto pagare pago pagato pagamento costa costo orari orario apre aprono chiude chiudono ufficio uffici sportello scuola scuole mensa asilo nido iscrizione " +
      "iscrivere bambino bambina bambini figlio figlia figli madre padre mamma papà marito moglie famiglia anziani casa comune comunale comunali sindaco " +
      "cittadino cittadini cittadinanza residenti anagrafe tributi tributo imposta bollettino avviso verbale ricorso certificato documento documenti carta " +
      "tessera passaporto permesso soggiorno domanda richiesta pratica modulo moduli elenco scaricare appuntamento prenotare prenotazione rinnovo rinnovare " +
      "residenza nascita ricevuto ricevere inviare mandare chiamare scrivere arrivato perso persa perdi smarrito scade scadenza scadenze spetta oggi domani ieri " +
      "giorno giorni settimana settimane mese mesi anno anni mattina pomeriggio sera lunedì martedì mercoledì giovedì venerdì venerdi sabato domenica festivi " +
      "aperto aperta chiuso chiusa gratis gratuito servizio servizi sociale sociali pubblico pubblica pubblici informazioni informazione trovare trovo trova " +
      "cerca ritardo numero telefono indirizzo nome cognome operatore parlare qualcuno nessuno niente nulla bolletta tassa tasse rifiuti multa rimborso ritiro " +
      "segnalazione segnalare acqua strada contributo contributi affitto lavoro vicino vicini posta sito albo primaria gusto seconda secondo ora parola sempre",
    endings: "zione zioni ità enza enze ggio ggi iamo",
    letters: "àèéìòù",
    own: "ìò",
  },
  es: {
    words:
      "vez veces muchas abre cierra doctor pedido algún algun alguna alguno algunos problema problemas carta disponible " +
      "el la los las lo un una unos unas de del al a en con por para sin sobre entre hasta desde que qué quien quién quienes como cómo donde dónde cuando cuándo " +
      "cuanto cuánto cuanta cuánta cuantos cuántos cuantas cual cuál cuales porque y e o u pero sino si sí no ni también tambien ya muy más mas menos mucho " +
      "mucha muchos poco todo todos toda esto este esta estos estas eso ese esa aquí aqui allí me te se nos le les mi mis tu tus tú su sus nuestro nuestra yo " +
      "usted ustedes él ella ellos ellas es son soy eres somos está están estoy estamos estar hay he has ha hemos han tengo tiene tienen tenemos tener puedo " +
      "puede pueden puedes podemos podría podria quiero quiere quería quisiera necesito necesita necesitamos debo debe hacer hago saber sé entiendo entender " +
      "hola ola gracias buenos buenas días dias tardes tarde noches favor ayuda ayudar señor señora cosa pregunta preguntas ahora luego después despues antes " +
      "siempre nunca otra otro mismo bien mal bueno buena nuevo nueva viejo mayor gente pagar pago cuesta cuestan precio plata cuenta oficina oficinas horario " +
      "horarios hora horas cerca lejos escuela colegio comedor hijo hija hijos hijas niño niña niños madre padre mamá papá esposa esposo marido familia vecino " +
      "vecinos casa ciudad calle plaza ayuntamiento certificado documento carnet tarjeta permiso vencido cita consulta marcar solicitud formulario renovar " +
      "residencia recibido recibí llegado llegó llego envío envio entrega fecha cambiar cancelar devolución reembolso olvidé olvide contraseña perdido perdí " +
      "perdi hoy mañana manana ayer día dia semana mes año ano lunes martes miércoles jueves viernes sábado domingo domingos abierto abierta cerrado cerrada " +
      "gratis gratuito libre servicio servicios información informacion encontrar retraso atraso número numero teléfono telefono dirección direccion correo " +
      "nombre apellido persona alguien nadie nada factura impuesto basura multa agua luz ruido página pagina cobrar cobraron cobrado pasaporte transporte " +
      "escolar autobús autobus coche aparcamiento trabajo llamar escribir dos tres gusto",
    endings: "ción cion ciones dad",
    letters: "áéíóúñü",
    own: "ñ",
  },
  fr: {
    words:
      "question information possible " +
      "le la les l' un une des du de d' au aux à a en dans sur sous avec pour par sans chez entre vers que qu' quoi qui quel quelle quels quelles comment où ou " +
      "quand combien pourquoi est sont suis es êtes sommes ai as avons avez ont avoir être etre j' je tu il elle on nous vous ils elles me m' te t' se s' ce c' " +
      "cet cette ces mon ma mes ton ta tes son sa ses notre nos votre vos leur leurs lui et mais donc ne n' pas plus très tres aussi déjà deja encore toujours " +
      "jamais tout tous toute toutes y bonjour bonsoir salut merci svp plaît plait veux voudrais voudrait peux peut pouvez puis dois doit faut faire fait besoin " +
      "aide aider sais savoir comprends comprendre voir venir aller passer maintenant après avant beaucoup peu bien bon bonne nouveau nouvelle vieux payer " +
      "paiement payé paye débité coûte coute prix heure heures horaires ouvre ouvrent ferment bureau école ecole cantine enfant enfants fils fille mère mere " +
      "père pere femme famille voisin voisins maison rue ville gare hôpital hopital médecin mairie certificat attestation carte identité identite rendez " +
      "demande formulaire inscrire inscription renouveler résidence reçu recu arrivé perdu oublié oublie mot passe compte lettre courrier envoyer appeler " +
      "écrire aujourd hui demain hier jour semaine mois an année annee matin soir lundi mardi mercredi jeudi vendredi samedi dimanche ouvert ouverte fermé " +
      "ferme près loin deux trois fois gratuit libre service services informations trouver retard numéro téléphone adresse nom prénom prenom personne parler " +
      "quelqu rien facture impôt impot taxe ordures amende eau bruit site colis commande remboursement abonnement nombre",
    endings: "eau eaux ité ités ée ées eux euse",
    letters: "àâæçéèêëîïôœùûüÿ",
    own: "œû",
  },
  de: {
    words:
      "problem also dank vielen herzlichen herzlich " +
      "der die das den dem des ein eine einen einem einer eines kein keine keinen und oder aber nicht nur auch noch schon sehr wie was wo wann warum wer wen wem " +
      "welche welcher welches wieviel woher wohin ich du er sie es wir ihr mich mir dich dir uns euch sich mein meine meinen meinem meiner dein deine sein seine " +
      "ihre unser unsere ist sind bin bist war waren habe hast hat haben kann kannst können konnen koennen muss musst müssen muessen soll sollte möchte moechte " +
      "mochte will wollen brauche brauchen braucht gibt gehen gehe geht kommen komme fahren fährt faehrt liegt machen mache gemacht tun für fur fuer mit von vom " +
      "zu zum zur bei beim nach aus auf an am im in um über ueber durch gegen ohne bis seit hallo danke bitte guten morgen abend hilfe ja nein dass daß wenn ob " +
      "weil hier dort heute gestern jetzt später spaeter immer nie wieder schnell gut schlecht neu neue neuen alt alte groß gross klein viel wenig mehr weniger " +
      "zwei drei zweimal man alle lang frage fragen verstehe verstehen sprechen englisch deutsch uhr montag dienstag mittwoch donnerstag freitag samstag " +
      "sonntag sonntags woche wochenende monat jahr bezahlen zahlen kostet kosten preis gebühr gebuehr geld konto passwort vergessen öffnungszeiten büro buero " +
      "amt rathaus schule kind kinder sohn tochter mutter vater frau mann familie nachbar nachbarn haus wohnung stadt straße strasse bahnhof krankenhaus arzt " +
      "nähe naehe weit parkplatz auto wasser strom lärm laerm bescheinigung ausweis personalausweis reisepass termin antrag formular verlängern wohnsitz " +
      "anmelden abmelden kündigen kuendigen ändern aendern schicken senden anrufen schreiben erhalten bekommen bekomme verloren offen geöffnet geschlossen " +
      "kostenlos informationen finden nummer telefon adresse name person jemand niemand nichts rechnung steuer müll brief strafe bestellung paket abonnement",
    endings: "ung ungen keit heit schaft lich",
    letters: "äöüß",
    own: "ß",
  },
  pt: {
    words:
      "certo dias prazo prazos problema problemas carta disponível disponivel " +
      "o os a as um uma uns umas do da dos das de no na nos nas em ao aos à às pelo pela pelos pelas para pra por com sem sobre entre até que quê quem qual " +
      "quais como onde quando quanto quanta quantos porque porquê e ou mas se não nao nem também tambem já ja muito muita muitos mais menos todo toda todos " +
      "isso isto esse essa este esta aquele aqui lá eu você voce vocês voces ele ela eles elas me te lhe meu minha meus minhas seu sua seus suas nosso nossa é " +
      "sou somos são sao está estou estão estao estamos tem têm tenho temos há posso pode podem podemos preciso precisa precisamos quero queria gostaria devo " +
      "deve fazer faço faco saber sei consigo consegui entendo entendi olá ola oi obrigado obrigada valeu bom boa dia tarde noite manhã favor ajuda salve lei " +
      "agora depois antes sempre nunca outra outro mesmo bem mal novo nova velho gente pagar pago pagamento custa custo preço preco desconto conta boleto " +
      "horário horario horas abre abrem fecha fecham perto longe escritório escritorio escola filho filha filhos criança crianca mãe mae pai esposa marido " +
      "família idoso aposentado aposentados vizinho vizinhos casa rua cidade bairro prefeitura câmara certidão certidao certificado documento carteira cartão " +
      "cartao identidade cadastro inscrição matrícula consulta agendamento marcar pedido entrega mudar mudei trocar cancelar formulário formulario renovar " +
      "residência residencia recebi recebido receber chegou chegar perdi perdido esqueci senha hoje amanhã amanha ontem semana mês mes ano segunda terça " +
      "quarta quinta sexta sábado domingo domingos aberto fechado grátis gratis gratuito serviço servico serviços servicos informação informacao encontrar " +
      "encontro atraso número numero telefone endereço endereco nome pessoa falar ligar liguei escrever enviar alguém alguem ninguém ninguem nada fatura " +
      "taxa imposto reembolso lixo água agua luz barulho multa site encomenda ônibus onibus carro estacionamento transporte escolar duas dois três vezes vez cobraram",
    endings: "ção ções cao coes dade nha nho",
    letters: "áâãàçéêíóôõú",
    own: "ãõ",
  },
  ro: {
    words:
      "și si sunt este e am ai are avem aveți aveti au nu da cum unde când cand ce cine care cât câte cate pentru cu pe la din în in de un o niște niste acest " +
      "această aceasta acesta asta meu mea mei mele tău tau său sau nostru noastră vostru eu tu el ea noi voi ei ele mă ma mi îmi imi te se ne vă va să sa că ca " +
      "vreau vrea aș as pot poate puteți puteti trebuie nevoie ajutor bună buna ziua seara dimineața dimineata mulțumesc multumesc mersi rog salut foarte mai " +
      "deja încă inca doar tot toate nimic cineva nimeni acum după dupa înainte inainte mereu niciodată bine rău nou nouă vechi despre merge merg vine veni " +
      "plăti plati plătesc platesc plata plătește plateste costă costa preț pret bani banii reducere reduceri birou biroul birourile primărie primarie " +
      "primăria primaria școală scoala școala școlii scolii copil copilul copii copiii fiu fiul fiică fiica mamă mama tată tata tatăl tatal soție sotie soț sot " +
      "familie pensionar pensionari vecin vecini casă casa oraș oras strada mașina masina autobuz autobuzul parcare spital certificat adeverință adeverinta acte " +
      "buletin buletinul carte cartea identitate programare cerere formular reînnoi reinnoi rezidență rezidenta înscrie înscriu inscriu trimite suna sun scrie " +
      "primi primit ridica ajuns pierdut uitat parola schimba schimb anula anulez conecta comanda colet livrare livrarii întrebare intrebare înțeleg inteleg " +
      "azi astăzi astazi mâine maine ieri zi ora orele săptămână saptamana lună luna an luni marți miercuri joi vineri vinerea sâmbătă sambata duminică " +
      "duminica deschis deschide închis inchis închid inchid aproape departe lângă langa două doua trei ori gratuit serviciu servicii informații informatii " +
      "găsesc gasesc găsi gasi întârziere intarziere număr numar telefon adresă adresa nume persoană persoana vorbesc vorbi factură factura taxă taxa taxe " +
      "gunoi apă apa zgomot amendă amenda luat transport până pana doctor problema problemă",
    endings: "ului ilor",
    // Only the comma-below forms are Romanian's own: the cedilla forms (ş ţ) are also Turkish.
    letters: "ăâîșşțţ",
    own: "șț",
  },
  pl: {
    words:
      "i w we z ze na do o od po za dla przez przy bez u a nie tak jest są był była jestem jesteś mam ma mamy macie mają maja mogę moge może moze możecie " +
      "mozecie muszę musze trzeba chcę chce chciałbym chcialbym chciałabym chcialabym potrzebuję potrzebuje jak gdzie kiedy dlaczego czy co ile który która " +
      "które kto to ten ta tego się sie że mój moj moja moje mojego mi mnie ja ty on ona my wy oni pan pani proszę prosze dziękuję dziekuje dzięki dzieki " +
      "dzień dzien dobry dobre cześć czesc witam pomoc pomocy bardzo już juz jeszcze też tez tylko ale lub albo oraz teraz potem przed zawsze nigdy dobrze źle " +
      "nowy nowa stary rozumiem pytanie zapłacić zaplacic płacić placic opłata oplata kosztuje koszt pieniądze pieniadze pieniędzy konto zniżka zniżki " +
      "godziny otwarcia otwierają otwieraja zamykają zamykaja urząd urzad urzędu urzedu biuro szkoła szkola szkoły szkoly szkole dziecko dzieci syn córka " +
      "corka matka mama ojciec tata żona zona mąż maz rodzina emeryt emerytów sąsiad sąsiedzi mieszkanie miasto ulica samochód autobus szpital szpitalu " +
      "zaświadczenie zaswiadczenie dowód dowod osobisty paszport karta wizyta wizytę wizyte wniosek formularz odnowić odnowic zameldowanie meldunek zapisać " +
      "zapisac wysłać zadzwonić napisać dostać przyjść pójść zmienić zmienic anulować anulowac otrzymałem dostałem zgubiłem zgubilem zgubiłam zgubilam " +
      "dostawa dostawy dzisiaj dziś dzis jutro wczoraj tydzień miesiąc rok rano wieczorem poniedziałek poniedzialek wtorek środa sroda czwartek piątek piatek " +
      "sobota niedziela niedziele otwarte zamknięte blisko daleko obok dwa trzy razy darmo bezpłatny bezplatny usługa informacje znaleźć znalezc numer imię " +
      "nazwisko osoba rozmawiać porozmawiać ktoś ktos nikt nic rachunek podatek śmieci smieci woda hałas strona zamówienie zamowienie paczka hasło haslo transport",
    endings: "anie enie aniu eniu ych",
    letters: "ąćęłńóśźż",
    own: "łąęśźż",
  },
  sq: {
    words:
      "të te në ne për per dhe e i a një nje nuk jam je është eshte jemi jeni janë jane kam ke ka kemi keni kanë kane ku kur si çfarë cfare çka cka pse sa cili " +
      "cila cilat kush mund dua duam duhet më me ju unë ti ai ajo ata im ime yt jote saj juaj ky kjo këtu ketu atje po jo faleminderit përshëndetje " +
      "pershendetje mirëdita miredita lutem ndihmë ndihme nevojë nevoje nga mbi pa para edhe ende vetëm vetem shumë shume gjithë gjithe diçka dicka dikush " +
      "askush asgjë asgje tani pastaj gjithmonë kurrë mirë mire keq vjetër bëj bej marr marrë marre vij shkoj kuptoj kuptova hyj dërgoj dergoj telefonoj " +
      "shkruaj regjistrohem regjistrim anuloj ndryshoj ndryshim harruar harrova fjalëkalim fjalekalim fjalekalimin kalon llogari paguaj paguar pagesë pagese " +
      "kushton çmimi cmimi zbritje parate paratë orari zyra zyrë zyre zyrat shkolla shkollë shkolle shkollës shkolles fëmija femija fëmijë femije djali vajza " +
      "nëna nena babai gruaja burri familja pensionist fqinj shtëpi shtepi rruga qyteti makina spital spitalit parkim afër afer larg bashkia bashkinë " +
      "certifikatë certifikate certifikaten vërtetim vertetim letërnjoftim leternjoftim pasaportë pasaporte pasaporten takim kërkesë kerkese kerkesen formular " +
      "rinovoj rezidencë rezidence mora ardhur humbur humba sot nesër neser dje ditë dite javë jave muaj vit mëngjes mbrëmje dielen premten hapur mbyllur dy " +
      "tre herë falas shërbim sherbim informacion gjej vonesë vonese numri telefoni adresa emri flas fol faturë fature fatura taksë takse taksa taksen " +
      "mbeturina ujë uje drita zhurmë gjobë gjobe pyetje transport",
    endings: "imin imit shme",
    letters: "çë",
    own: "ë",
  },
  // Languages close to the ones above: their own words keep them from being taken for those.
  ca: {
    words:
      "què quin quina quins quines és puc pots vull necessito tinc tens tenim amb perquè quan quant molt molta gràcies ajuntament faig cal aquest aquesta " +
      "aquests meva seva nostre vostre també més avui demà ahir setmana filla horari demanar escombraries empadronament però doncs algú ningú així això allà",
  },
  gl: {
    words:
      "concello podo teño xa moito moita grazas cando unha unhas dun dunha polo pola coas ningún ninguén algún alguén hoxe mañá onte fillo nai facer",
  },
  nl: {
    words:
      "het een ik jij hoe wat waar wanneer waarom welke niet geen mijn uw ben heb hebben kunnen wil moet naar bij uit ook nog deze dat graag dank bedankt " +
      "goedemorgen goedemiddag goedendag alstublieft alsjeblieft gemeente gemeentehuis kantoor belasting betalen afspraak maken kost vandaag gisteren zondag " +
      "maandag dinsdag woensdag donderdag vrijdag zaterdag paspoort kwijt nodig hulp zoon dochter kinderen gesloten opzeggen",
  },
  // Czech and Slovak together.
  cs: {
    words:
      "jsem jsi jsme jste jsou som sme ste sú mám máš máme máte mam mame chci chcem chtěl chcel potřebuji potrebuji potrebujem potřebujeme potrebujeme " +
      "prosím prosim děkuji dekuji ďakujem dakujem díky diky vďaka vdaka dobrý dobry deň den kde kdy kedy jak jaký jaká aký aká funguje nefunguje dotaz " +
      "otázka otazka otázku otazku pomoc pomoci pomôcť úřad urad úrad obec obci město mesto zaplatit zaplatiť platit daň poplatek poplatok potvrzení " +
      "potvrdenie průkaz preukaz termín objednat objednať otevřeno otvorené zavřeno zatvorené dnes zítra zajtra včera nevím neviem vím viem radu",
    guard: true,
  },
  // Azerbaijani, close to Turkish.
  az: {
    words:
      "mən sən biz siz necə harada nə niyə kim üçün və bir bu var yox istəyirəm lazımdır lazım xahiş təşəkkür salam bələdiyyə ödəmək ödəyə bilərəm " +
      "arayış edirəm etmək olar",
    letters: "əçğıöşü",
    own: "ə",
    guard: true,
  },
  tr: {
    words:
      "ve bir bu şu o da de ne için icin mi mı mu mü ben sen biz siz onlar benim bana beni var yok nasıl nasil nerede nereye neden niye kim hangi kaç kac " +
      "zaman istiyorum isterim istiyoruz lütfen lutfen teşekkür tesekkur teşekkürler tesekkurler sağol sagol merhaba selam günaydın gunaydin iyi evet hayır " +
      "hayir tamam ödeme odeme ödemek odemek vergi vergisi randevu belediye belediyesi almak yapmak etmek olmak gibi çok cok daha ama ile kadar sonra önce " +
      "şimdi simdi bugün bugun yarın yarin dün saat saatleri ofis okul okula çocuk cocuk çocuğum anne baba eşim ev evim şehir sehir adres numara numarası " +
      "para fatura faturam belge belgesi kimlik pasaport başvuru basvuru yardım yardim lazım lazim gerek gerekiyor nedir değil degil musunuz misiniz ücret " +
      "ücretsiz ucretsiz kayıt kayit açık acik kapalı kapali otobüs otobus sorun problem şikayet sikayet indirim",
    endings: "iyor ıyor uyor üyor lık lik luk lük",
    // With the dot that "İ" leaves when lowercased.
    letters: "çğıöşü̇",
    own: "ğı",
  },
  tl: {
    words:
      "ang ng mga sa si ni kay ako ikaw ka siya kami tayo kayo sila ko mo niya namin natin ninyo nila ito iyan iyon dito diyan doon ano sino saan kailan bakit " +
      "paano magkano ilan alin po opo oo hindi wala mayroon meron may na pa ba din rin lang lamang at o pero kung para dahil salamat maraming magandang umaga " +
      "hapon gabi gusto kailangan tulong pwede puwede maaari pwedeng nais akin aking iyong kanyang ating aming kong kang nang yung yun mamaya pagkatapos bago " +
      "palagi mabuti masama luma lumang tungkol beses dalawang dalawa tatlo bayad magbayad babayaran singil siningil pera presyo diskwento oras opisina " +
      "paaralan eskwelahan anak nanay tatay ina ama asawa pamilya kapitbahay maingay bahay kalye lungsod kotse munisipyo ospital malapit malayo tubig kuryente " +
      "sertipiko dokumento papeles petsa palitan baguhin kanselahin magpa magparehistro ipadala tawagan tumawag isulat makuha kunin pumunta punta natanggap " +
      "dumating nawala nawawala nakalimutan naiintindihan maintindihan ngayon bukas kahapon araw linggo buwan taon lunes martes miyerkules huwebes biyernes " +
      "sabado nagsasara sarado libre serbisyo impormasyon hanapin mahanap telepono pangalan tao kausapin makausap isang isa tanong sobra sobrang taas makita " +
      "makikita ibang iba matanda dumadaan tuwing mag nag maka nga",
  },
};

const CYRILLIC_ROWS: Record<string, LanguageRow> = {
  ru: {
    words:
      "и в во не на я ты он она мы вы они что как где когда почему зачем сколько кто это этот эта мне меня мой моя мое моё мои у с со к по за из от для о об до " +
      "нужно нужна нужен надо хочу хотел хотела можно могу может можете есть был была здравствуйте привет спасибо пожалуйста помощь помогите добрый день вечер " +
      "утро да нет или но ещё еще уже очень тоже только сейчас потом всегда никогда хорошо плохо новый старый понимаю вопрос оплатить оплата заплатить платить " +
      "стоит стоимость цена скидка скидки деньги справка паспорт документ документы бланк запись записаться прием приём школа сын дочь ребенок ребёнок дети " +
      "мама папа муж жена семья пенсионеров дом квартира мэрия больница автобус парковка рядом близко далеко получить получил отменить изменить поменять " +
      "найти забыл забыла пришел пришёл пришла отправить позвонить написать прийти пойти потерял потеряла дважды списали заказ посылка доставки дату подписку " +
      "сегодня завтра вчера понедельник вторник среда четверг пятница пятницу суббота воскресенье утром вечером открыто закрыто открыт закрыт работает " +
      "бесплатно номер телефон адрес имя фамилия человек поговорить говорить пароль налог",
    letters: "ъыэё",
  },
  uk: {
    words:
      "і й в у не на я ти він вона ми ви вони що як де коли чому навіщо скільки хто це цей ця мені мене мій моя моє мої з із зі до по за від для про потрібно " +
      "потрібна потрібен треба хочу хотів хотіла можна можу може можете є був була добрий доброго день вечір ранок привіт дякую будь ласка допомога допоможіть " +
      "так ні або але ще вже дуже теж тільки лише зараз потім завжди ніколи добре погано новий старий розумію питання оплатити оплата сплатити платити коштує " +
      "вартість ціна знижка знижки гроші рахунок довідка паспорт документ документи бланк запис записатися прийом школа син дочка донька дитина діти мама тато " +
      "чоловік дружина сімя родина пенсіонерів дім будинок квартира мерія лікарня лікарні автобус парковка поруч біля близько далеко отримати отримав " +
      "скасувати змінити поміняти знайти забув забула прийшла прийшов відправити зателефонувати написати прийти піти загубив загубила двічі списали " +
      "замовлення посилка доставки дату підписку сьогодні завтра вчора понеділок вівторок середа четвер пятниця субота неділя неділю вранці ввечері " +
      "відкрито зачинено зачиняються відкривається працює ходить занадто великий безкоштовно номер телефон адреса імя прізвище людина поговорити говорити " +
      "пароль податок чи",
    letters: "іїєґ",
    own: "їєґ",
  },
  be: {
    words: "і у не на я ты ён яна мы вы што як дзе калі чаму колькі хто гэта мне мяне мой мая трэба хачу можна магу дзякуй добры дзень ласка дапамога",
    letters: "ўіыэё",
    own: "ў",
  },
  bg: {
    words:
      "и в на не да е са съм си ли как къде кога защо колко кой какво това този тази моят моята мен ми за от с със по при искам трябва мога може здравейте " +
      "благодаря моля помощ добър ден удостоверение училище син дъщеря дете кмет кметство днес утре вчера платя плащане данък",
    letters: "ъ",
  },
  sr: {
    words:
      "и у на не да је су сам си ли како где када зашто колико ко шта ово овај ова мој моја мени ми за од са по треба хоћу желим могу може здраво добар дан " +
      "хвала молим помоћ потврда школа син ћерка дете општина данас сутра јуче платим плаћање порез",
    letters: "јљњћђџ",
    own: "ћђ",
  },
  mk: {
    words:
      "и во на не да е се сум си ли како каде кога зошто колку кој што ова овој оваа мој моја мене ми за од со по треба сакам можам може здраво добар ден " +
      "благодарам ве молам помош потврда училиште син ќерка дете општина денес утре вчера платам плаќање данок",
    letters: "јљњѓќѕџ",
    own: "ѓќѕ",
  },
};

interface ScriptIndex {
  /** Languages listing each word. */
  words: Map<string, string[]>;
  /** Languages using each word ending. */
  endings: Map<string, string[]>;
  /** Languages using each marked letter. */
  letters: Map<string, string[]>;
  /** The language owning a letter. */
  own: Map<string, string>;
  /** Letters that need no mark (a-z for Latin). */
  basic: RegExp;
  /** Rows never given as the answer. */
  guards: Set<string>;
}

function indexRows(rows: Record<string, LanguageRow>, basic: RegExp): ScriptIndex {
  const ix: ScriptIndex = { words: new Map(), endings: new Map(), letters: new Map(), own: new Map(), basic, guards: new Set() };
  for (const [lang, row] of Object.entries(rows)) {
    if (row.guard) ix.guards.add(lang);
    for (const w of new Set(row.words.split(/\s+/).filter(Boolean))) ix.words.set(w, [...(ix.words.get(w) ?? []), lang]);
    for (const x of (row.endings ?? "").split(/\s+/).filter(Boolean)) ix.endings.set(x, [...(ix.endings.get(x) ?? []), lang]);
    for (const c of row.letters ?? "") ix.letters.set(c, [...(ix.letters.get(c) ?? []), lang]);
    for (const c of row.own ?? "") ix.own.set(c, lang);
  }
  return ix;
}

const LATIN = indexRows(LATIN_ROWS, /[a-z]/);
const CYRILLIC = indexRows(CYRILLIC_ROWS, /[абвгдежзийклмнопрстуфхцчшщьюя]/);

/** Texts of up to this many words must show no other language. */
const SHORT_WORDS = 3;

/** What a text's words say per language: points (strong evidence 2, weak 1), strong pieces, words with any evidence. */
interface Evidence {
  points: Map<string, number>;
  strong: Map<string, number>;
  covered: Map<string, number>;
  /** Words, and words no language here can spell. */
  words: number;
  foreign: number;
}

/**
 * A listed word of one language is strong evidence when it has 3+ letters, a marked letter or an
 * elision (j', dell'); a word several languages list, or a short one, is weak. A word nobody lists
 * counts by its ending, else by its marked letters: strong for a letter one language owns, weak when a
 * few languages use them all.
 */
function weigh(tokens: string[], ix: ScriptIndex): Evidence {
  const e: Evidence = { points: new Map(), strong: new Map(), covered: new Map(), words: tokens.length, foreign: 0 };
  for (const token of tokens) {
    const seen = new Set<string>();
    const add = (lang: string, sure: boolean) => {
      e.points.set(lang, (e.points.get(lang) ?? 0) + (sure ? 2 : 1));
      if (sure) e.strong.set(lang, (e.strong.get(lang) ?? 0) + 1);
      if (!seen.has(lang)) e.covered.set(lang, (e.covered.get(lang) ?? 0) + 1);
      seen.add(lang);
    };
    const parts = token.split("'");
    parts.forEach((part, i) => {
      if (!part) return;
      const elided = i < parts.length - 1;
      const marked = [...part].filter((c) => !ix.basic.test(c));
      const langs = ix.words.get(elided ? `${part}'` : part);
      if (langs) {
        const sure = langs.length === 1 && (part.length >= 3 || marked.length > 0 || elided);
        for (const l of langs) add(l, sure);
        return;
      }
      const ending = [...ix.endings.keys()].find((x) => part.length >= x.length + 3 && part.endsWith(x));
      if (ending) {
        const by = ix.endings.get(ending)!;
        for (const l of by) add(l, by.length === 1);
        return;
      }
      if (!marked.length) return;
      const can = [...new Set(marked)].map((c) => ix.letters.get(c) ?? []).reduce((a, b) => a.filter((l) => b.includes(l)));
      if (!can.length) {
        e.foreign++;
        return;
      }
      const owner = marked.map((c) => ix.own.get(c)).find((l) => l !== undefined && can.includes(l));
      if (owner) add(owner, true);
      else if (can.length <= 3) for (const l of can) add(l, false);
    });
  }
  return e;
}

/**
 * The language the evidence clearly shows: strong evidence of its own, more of it than any other
 * language, and a lead of 2 points (3 over a language of the page, session or widget, which most
 * texts are written in). It must account for 40% of the words, and words no language here can spell
 * must not outnumber its strong evidence (a text in a language without a row).
 */
function clearLanguage(e: Evidence, near: string[], guards: Set<string>): string | null {
  const ranked = [...e.points.entries()].sort((a, b) => b[1] - a[1]);
  const [lang, best] = ranked[0] ?? [];
  if (!lang || best === undefined) return null;
  const sure = e.strong.get(lang) ?? 0;
  if (!sure || e.foreign >= sure || (e.covered.get(lang) ?? 0) * 5 < e.words * 2) return null;
  // Short texts: one word may be a loanword. One or two words need two strong pieces; up to three, none for another language.
  if (e.words <= 2 && sure < 2) return null;
  const short = e.words <= SHORT_WORDS;
  for (const [other, n] of ranked.slice(1)) {
    const theirs = e.strong.get(other) ?? 0;
    if (best - n < (near.includes(other) ? 3 : 2) || sure <= theirs || (short && theirs > 0)) return null;
  }
  return guards.has(lang) ? null : lang;
}

/** Scripts written mostly in one language. Others (Devanagari...) are not guessed. */
const SCRIPTS: [RegExp, string][] = [
  [/\p{Script=Arabic}/gu, "ar"],
  [/\p{Script=Hebrew}/gu, "he"],
  [/\p{Script=Greek}/gu, "el"],
  [/\p{Script=Thai}/gu, "th"],
  [/\p{Script=Armenian}/gu, "hy"],
  [/\p{Script=Georgian}/gu, "ka"],
  [/\p{Script=Bengali}/gu, "bn"],
  [/\p{Script=Gurmukhi}/gu, "pa"],
  [/\p{Script=Gujarati}/gu, "gu"],
  [/\p{Script=Kannada}/gu, "kn"],
  [/\p{Script=Malayalam}/gu, "ml"],
  [/\p{Script=Telugu}/gu, "te"],
  [/\p{Script=Sinhala}/gu, "si"],
  [/\p{Script=Tamil}/gu, "ta"],
  [/\p{Script=Khmer}/gu, "km"],
  [/\p{Script=Lao}/gu, "lo"],
];

/** Arabic script: Urdu and Persian have letters of their own. */
function arabicScript(text: string): string {
  if (/[ٹڈڑںے]/.test(text)) return "ur";
  if (/[پچژگکی]/.test(text)) return "fa";
  return "ar";
}

/** Characters only Chinese writes (simplified forms, particles), and kanji only Japanese writes. */
const CHINESE_ONLY = /[们这说时间问题请还没对过让给发现么开关门车费为业东两从价兴养农决况别办务动华单卖员哪团园围图场报换显术机吗呢吧啊您你怎什谁记证货购银钱长难须预领风饭馆马验鱼鸡龙样标检欢气汉现热爱确离种简类紧红约级纪纸线练组细终经结给络统继续维绿编联职节药获补见观规视觉计订认议讲许论设访评识诉译试话询该语误读课调谈谢负责质贵贴资转软轻载较辆边达运进远连选递邮钟铁错键阳阶际陆随驾缴纳码]/u;
const JAPANESE_ONLY = /[険駅発対売図様気楽広払込働帰県庁円転済歳関証栄営労]/u;

const OTHER_NAMES: Record<string, string> = {
  pt: "Portuguese",
  ar: "Arabic",
  fa: "Persian",
  ur: "Urdu",
  he: "Hebrew",
  el: "Greek",
  th: "Thai",
  hy: "Armenian",
  ka: "Georgian",
  ru: "Russian",
  uk: "Ukrainian",
  be: "Belarusian",
  bg: "Bulgarian",
  sr: "Serbian",
  mk: "Macedonian",
  ja: "Japanese",
  ko: "Korean",
  ro: "Romanian",
  sq: "Albanian",
  tl: "Tagalog (Filipino)",
  pl: "Polish",
  ca: "Catalan",
  gl: "Galician",
  nl: "Dutch",
  tr: "Turkish",
  bn: "Bengali",
  pa: "Punjabi",
  gu: "Gujarati",
  kn: "Kannada",
  ml: "Malayalam",
  te: "Telugu",
  si: "Sinhala",
  ta: "Tamil",
  km: "Khmer",
  lo: "Lao",
};

const baseOf = (locale: string | null | undefined): string | null => locale?.trim().toLowerCase().split(/[-_]/)[0] || null;

/** Detection reads at most this much of a text: enough to tell, and fast on long pastes. */
const MAX_CHARS = 2_000;

/** A word that is an address (e-mail, web): it says nothing about the language around it. Anchored, so linear. */
const ADDRESS = /@|:\/\/|^[^\p{L}\d]*www\.|^[^\p{L}\d]*[\p{L}\d-]+(?:\.[\p{L}\d-]+)*\.(?:[a-z]{2}|com|org|net|edu|gov|info)(?:\/\S*)?[^\p{L}\d]*$/iu;
const withoutAddresses = (text: string) =>
  text
    .split(/(\s+)/)
    .map((w) => (ADDRESS.test(w) ? " " : w))
    .join("");

interface Guess {
  /** The language the text clearly shows, or null. */
  language: string | null;
  /** When unsure: languages the text could be in. */
  possible: string[];
}

function guess(text: string, locales: (string | null | undefined)[]): Guess {
  const clean = withoutAddresses(text.slice(0, MAX_CHARS).normalize("NFC")).replace(/[’ʼ`´]/g, "'");
  const count = (re: RegExp) => (clean.match(re) ?? []).length;
  const letters = count(/\p{L}/gu);
  const sure = (language: string): Guess => ({ language, possible: [language] });
  const none: Guess = { language: null, possible: [] };
  if (!letters) return none;
  const han = count(/\p{Script=Han}/gu);
  // Kana or Hangul: Japanese or Korean (Han characters included), never Chinese.
  const kana = count(/[\p{Script=Hiragana}\p{Script=Katakana}]/gu);
  if (kana) return (kana + han) * 2 >= letters ? sure("ja") : none;
  const hangul = count(/\p{Script=Hangul}/gu);
  if (hangul) return (hangul + han) * 2 >= letters ? sure("ko") : none;
  const lower = clean.toLowerCase();
  const tokens = lower.match(/[\p{L}\p{M}]+(?:'[\p{L}\p{M}]+)*/gu) ?? [];
  const latin = tokens.filter((t) => /\p{Script=Latin}/u.test(t));
  // A Chinese word is about two characters: Chinese when they outnumber the words in other scripts.
  if (han && han >= 2 * tokens.filter((t) => !/\p{Script=Han}/u.test(t)).length) {
    // Han characters alone may be Japanese kanji: only a longer text or a Chinese-only character tells.
    if (CHINESE_ONLY.test(clean)) return sure("zh");
    if (JAPANESE_ONLY.test(clean) || han < 6) return { language: null, possible: ["zh", "ja"] };
    return sure("zh");
  }
  for (const [re, code] of SCRIPTS) if (count(re) * 2 >= letters) return sure(code === "ar" ? arabicScript(clean) : code);
  const near = locales.map(baseOf).filter((l): l is string => l !== null);
  const rows = count(/\p{Script=Cyrillic}/gu) * 2 >= letters ? { ix: CYRILLIC, tokens: tokens.filter((t) => /\p{Script=Cyrillic}/u.test(t)) } : count(/\p{Script=Latin}/gu) * 2 >= letters ? { ix: LATIN, tokens: latin } : null;
  if (!rows) return none;
  const e = weigh(rows.tokens, rows.ix);
  if (rows.ix === LATIN && /[¿¡]/.test(clean)) {
    e.points.set("es", (e.points.get("es") ?? 0) + 2);
    e.strong.set("es", (e.strong.get("es") ?? 0) + 1);
  }
  const language = clearLanguage(e, near, rows.ix.guards);
  if (language) return sure(language);
  const top = Math.max(0, ...e.points.values());
  return { language: null, possible: [...e.points.entries()].filter(([, n]) => n > 0 && n >= top - 1).map(([l]) => l) };
}

/**
 * The language a text is clearly written in (a language code, also for languages the server has no
 * texts for), or null when unsure: short, mixed or ambiguous texts. Locales (page, session, widget)
 * never choose the language; a text close to theirs needs a bigger lead, since most texts are in it.
 */
export function textLanguage(text: string, ...locales: (string | null | undefined)[]): string | null {
  return guess(text, locales).language;
}

/** The text's language when the server has texts for it (see textLanguage), or null. */
export function detectLanguage(text: string, ...locales: (string | null | undefined)[]): Language | null {
  const language = textLanguage(text, ...locales);
  return (LANGUAGES as readonly string[]).includes(language ?? "") ? (language as Language) : null;
}

/**
 * The language for the server's own texts: the question's own language when the server has texts
 * for it; when unsure, the first locale (page, session, widget) the question could be in, else the
 * first locale, else English.
 */
export function answerLanguage(question: string, ...locales: (string | null | undefined)[]): Language {
  const g = guess(question, locales);
  if ((LANGUAGES as readonly string[]).includes(g.language ?? "")) return g.language as Language;
  const supported = locales.map(languageOf).filter((l): l is Language => l !== null);
  return (g.language ? undefined : supported.find((l) => g.possible.includes(l))) ?? supported[0] ?? "en";
}

/**
 * answerLanguage for several visitor messages, newest first: the newest that shows its language
 * decides (a visitor may switch language; "ok" shows none), else all of them together.
 */
export function latestLanguage(newestFirst: string[], ...locales: (string | null | undefined)[]): Language {
  const clear = newestFirst.find((text) => textLanguage(text, ...locales));
  return answerLanguage(clear ?? newestFirst.join("\n"), ...locales);
}

/** A visitor's language, as two answers: one for the server's own texts, and the one actually found. */
export interface VisitorLanguage {
  /** A language the server has texts for (see latestLanguage): a locale's, or English, when nothing else tells. */
  language: Language;
  /**
   * For texts an admin wrote per language: the language their messages show (also one the server has no
   * texts for, such as `pt`), else a locale's when the messages could be in it or have no words at all, else null.
   */
  found: string | null;
}

/** The language of a visitor's messages, newest first, and of these locales (page, session, widget): see VisitorLanguage. */
export function visitorLanguage(newestFirst: string[], ...locales: (string | null | undefined)[]): VisitorLanguage {
  const language = latestLanguage(newestFirst, ...locales);
  // Read as latestLanguage reads them: the newest message that shows its language, else all of them together.
  const shown = newestFirst.find((text) => textLanguage(text, ...locales));
  const text = shown ?? newestFirst.join("\n");
  const g = guess(text, locales);
  if (g.language) return { language, found: g.language };
  // A locale only when the messages could be in it, or have no words at all (none yet, digits, an address).
  const near = locales.map(baseOf).filter((l): l is string => l !== null && /^[a-z]{2,3}$/.test(l));
  const words = /\p{L}/u.test(withoutAddresses(text.slice(0, MAX_CHARS)));
  return { language, found: near.find((l) => g.possible.includes(l)) ?? (words ? null : (near[0] ?? null)) };
}

/**
 * The handoff message for a visitor: the one the admin wrote in their language (`messages`), else the
 * main message as before (a built-in or template text in their language, any other as written).
 */
export function handoffMessage(handoff: Pick<HandoffConfig, "message" | "messages">, visitor: VisitorLanguage): string {
  // Own keys only: a stored object has no others, but a locale is the visitor's to choose.
  const own = visitor.found && handoff.messages && Object.hasOwn(handoff.messages, visitor.found) ? handoff.messages[visitor.found]?.trim() : "";
  return own || localizedDefault(handoff.message, visitor.language, "handoff");
}

/**
 * The question's language for the model ("English", "Portuguese"), only when the question itself
 * clearly shows it: a wrong hint makes the model answer in the wrong language, no hint is safe.
 */
export function statedLanguage(question: string, ...locales: (string | null | undefined)[]): string | undefined {
  const language = textLanguage(question, ...locales);
  if (!language) return undefined;
  return (LANGUAGES as readonly string[]).includes(language) ? languageName(language as Language) : OTHER_NAMES[language];
}
