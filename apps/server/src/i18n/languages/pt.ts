/** Portuguese: see types.ts. */
import type { ServerLanguage } from "./types.js";

export default {
  name: "Português",
  englishName: "Portuguese",
  address: { default: "informal" },
  messages: {
    extractiveIntro: "Veja o que encontrei na documentação:",
    extractiveNothing:
      "Não encontrei nada sobre isso na documentação que posso consultar. Tente reformular a pergunta ou entre em contato com a equipe de atendimento.",
    refusal: "Desculpe, não posso ajudar com essa solicitação.",
    failed: {
      model_error: "O serviço de IA está temporariamente indisponível. Tente novamente em instantes.",
      timeout: "A resposta demorou demais. Tente novamente.",
      internal_error: "Algo deu errado durante a resposta. Tente novamente.",
      executor_lost: "A resposta foi interrompida. Tente novamente.",
    },
    paused: "O assistente está em pausa por enquanto. Tente novamente mais tarde.",
    handoff: "Encaminhei sua solicitação a um atendente. Responderemos o mais breve possível.",
    handoffOriginal: "Sua solicitação foi encaminhada à equipe. Esta é a mensagem dela, no idioma original:",
    guardrailRefusal: "Desculpe, não posso ajudar com isso. Posso ajudar com outra coisa?",
    guardrailSupport:
      "Parece que você está passando por um momento difícil. Você não precisa enfrentar isso sozinho: converse com alguém de confiança ou, se estiver em perigo, ligue para uma linha de apoio ou para os serviços de emergência.",
    draftPlaceholder: "[verificar: data de entrega]",
    draftNeedsModel: "Para redigir um rascunho é preciso um modelo de linguagem: conecte um em Modelos de IA (ou na configuração do servidor).",
    draftNoVisitor: "O visitante ainda não escreveu nada.",
    draftNothingNew: "O visitante não escreveu nada desde a última resposta da equipe.",
    draftFailed: "O modelo não retornou um rascunho. Tente novamente ou verifique o modelo em Modelos de IA.",
    teamName: "Equipe de atendimento",
    quotesModeNotice: "O assistente responde com trechos das suas fontes, sem escrever um resumo.",
    handoffCard: {
      question: "Quer falar com uma pessoa?",
      line: "A solicitação vai para a equipe do escritório.",
      yes: "Sim, falar com uma pessoa",
      no: "Não, continuar com o assistente",
      cancel: "Cancelar a solicitação",
      busy: "No momento, todos os atendentes estão ocupados. Você pode continuar escrevendo para o assistente aqui.",
    },
    handoffUnavailable: "No momento, não há ninguém da equipe disponível.",
    nextAvailable: "A equipe volta {when}.",
    availableUntil: "Há alguém da equipe disponível até as {time}.",
    handoffRecorded: "Encaminhei sua solicitação à equipe. No momento, não há ninguém disponível: alguém vai responder aqui {when}.",
    when: {
      at: { today: "hoje às {time}", tomorrow: "amanhã às {time}", weekday: "{weekday} às {time}", date: "{weekday}, {date}, às {time}" },
      from: { today: "a partir das {time} de hoje", tomorrow: "a partir de amanhã às {time}", weekday: "a partir de {weekday} às {time}", date: "a partir de {weekday}, {date}, às {time}" },
      atOne: { today: "hoje à {time}", tomorrow: "amanhã à {time}", weekday: "{weekday} à {time}", date: "{weekday}, {date}, à {time}" },
      fromOne: { today: "a partir da {time} de hoje", tomorrow: "a partir de amanhã à {time}", weekday: "a partir de {weekday} à {time}", date: "a partir de {weekday}, {date}, à {time}" },
      untilOne: "Há alguém da equipe disponível até a {time}.",
      firstDay: "1º",
    },
    answersOnlyIn: "Respondo apenas em {languages}.",
    languageInList: "{language}",
    officialIn: "Texto oficial em {language}: {refs}",
  },
  newAssistant: {
    greeting: "Olá! Como posso ajudar?",
    disclaimer: "Você está conversando com um assistente de inteligência artificial. Ele pode cometer erros: verifique as informações importantes.",
  },
  seed: {
    assistantName: "Assistente",
    greeting: "Olá! Pergunte o que quiser sobre este produto.",
    suggestions: ["Como incorporar o assistente em um site?", "Como funcionam os usuários conectados?", "Quais modelos de IA são compatíveis?"],
    disclaimer: "As respostas da IA podem conter erros. Verifique as informações importantes.",
  },
} satisfies ServerLanguage;
