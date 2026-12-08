/** English: see types.ts. */
import { DEFAULT_HANDOFF_MESSAGE, DEFAULT_REFUSAL_MESSAGE, DEFAULT_SUPPORT_MESSAGE } from "@embed-assistant/protocol";
import type { ServerLanguage } from "./types.js";

export default {
  name: "English",
  englishName: "English",
  messages: {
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
    quotesModeNotice: "The assistant answers with passages from its sources, without writing a summary.",
    channel: {
      privacy: "Privacy notice: {url}",
      failed: "Sorry, the answer could not be completed. Please send your question again.",
      busy: "Too many questions are arriving right now. Please try again in a few minutes.",
      unread: {
        audio: "I can't listen to voice messages yet: please write your question.",
        image: "I can't see images or videos yet: please describe in words what you need.",
        file: "I can't open files yet: please write your question.",
        other: "I can only read written messages for now: please write your question.",
      },
      released: "You are talking to the assistant again.",
      declined: "This step can be completed on the website.",
      stopped: "You will not receive more messages here. Write again whenever you need.",
      stopWords: ["stop", "unsubscribe"],
      chooseNumber: "Reply with the number of your choice.",
    },
  },
  newAssistant: {
    greeting: "Hi! How can I help you today?",
    disclaimer: "You are talking to an AI assistant. It can make mistakes: check important information.",
  },
  seed: {
    assistantName: "Assistant",
    greeting: "Hi! Ask me anything about this product.",
    suggestions: ["How do I embed the assistant?", "How do signed-in users work?", "Which AI models are supported?"],
    disclaimer: "AI answers can be wrong. Check important information.",
  },
} satisfies ServerLanguage;
