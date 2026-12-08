/** Spanish: see types.ts. */
import type { ServerLanguage } from "./types.js";

export default {
  name: "Español",
  englishName: "Spanish",
  messages: {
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
    quotesModeNotice: "El asistente responde con fragmentos de sus fuentes, sin redactar un resumen.",
    channel: {
      privacy: "Aviso de privacidad: {url}",
      failed: "No se pudo completar la respuesta. Vuelve a enviar tu pregunta.",
      busy: "Ahora llegan demasiadas preguntas. Inténtalo de nuevo en unos minutos.",
      unread: {
        audio: "Todavía no puedo escuchar mensajes de voz: escribe tu pregunta.",
        image: "Todavía no puedo ver imágenes ni vídeos: describe con palabras lo que necesitas.",
        file: "Todavía no puedo abrir archivos: escribe tu pregunta.",
        other: "Por ahora solo leo mensajes escritos: escribe tu pregunta.",
      },
      released: "Vuelves a hablar con el asistente.",
      declined: "Este paso se puede completar en el sitio web.",
      stopped: "No recibirás más mensajes aquí. Escribe de nuevo cuando lo necesites.",
      stopWords: ["stop", "baja"],
      chooseNumber: "Responde con el número de tu elección.",
    },
  },
  newAssistant: {
    greeting: "¡Hola! ¿En qué puedo ayudarte?",
    disclaimer: "Estás hablando con un asistente de inteligencia artificial. Puede equivocarse: comprueba la información importante.",
  },
  seed: {
    assistantName: "Asistente",
    greeting: "¡Hola! Pregúntame lo que quieras sobre este producto.",
    suggestions: ["¿Cómo se integra el asistente en un sitio?", "¿Cómo funcionan los usuarios con sesión iniciada?", "¿Qué modelos de IA se admiten?"],
    disclaimer: "Las respuestas de la IA pueden contener errores. Comprueba la información importante.",
  },
} satisfies ServerLanguage;
