/** Portuguese: see types.ts. */
import type { ServerLanguage } from "./types.js";

export default {
  name: "Português",
  englishName: "Portuguese",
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
    handoff: "Encaminhei sua solicitação a um atendente. Responderemos o mais breve possível.",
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
    channel: {
      privacy: "Aviso de privacidade: {url}",
      failed: "Não foi possível concluir a resposta. Envie sua pergunta novamente.",
      busy: "Chegam muitas perguntas neste momento. Tente novamente em alguns minutos.",
      unread: {
        audio: "Ainda não consigo ouvir mensagens de voz: escreva sua pergunta.",
        image: "Ainda não consigo ver imagens nem vídeos: descreva em palavras o que você precisa.",
        file: "Ainda não consigo abrir arquivos: escreva sua pergunta.",
        other: "Por enquanto só leio mensagens escritas: escreva sua pergunta.",
      },
      released: "Você está falando de novo com o assistente.",
      declined: "Esta etapa pode ser concluída no site.",
      stopped: "Você não vai receber mais mensagens aqui. Escreva de novo quando precisar.",
      stopWords: ["stop", "parar"],
      chooseNumber: "Responda com o número da sua escolha.",
    },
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
