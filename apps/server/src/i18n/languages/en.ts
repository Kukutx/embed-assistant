/** English: see types.ts. */
import { DEFAULT_HANDOFF_MESSAGE, DEFAULT_REFUSAL_MESSAGE, DEFAULT_SUPPORT_MESSAGE } from "@m-ai-a/protocol";
import type { ServerLanguage } from "./types.js";

export default {
  name: "English",
  englishName: "English",
  address: {},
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
    paused: "The assistant is paused for now. Please try again later.",
    handoff: DEFAULT_HANDOFF_MESSAGE,
    handoffOriginal: "Your request has been passed to the team. Their message, in its original language:",
    guardrailRefusal: DEFAULT_REFUSAL_MESSAGE,
    guardrailSupport: DEFAULT_SUPPORT_MESSAGE,
    draftPlaceholder: "[check: delivery date]",
    draftNeedsModel: "Drafting needs a language model: connect one under AI models (or in the server configuration).",
    draftNoVisitor: "The visitor has not written anything yet.",
    draftNothingNew: "The visitor has not written since the team's last reply.",
    draftFailed: "The model did not return a draft. Try again, or check the model under AI models.",
    teamName: "Support team",
    quotesModeNotice: "The assistant answers with passages from its sources, without writing a summary.",
    handoffCard: {
      question: "Do you want to talk to a person?",
      line: "Your request goes to the office staff.",
      yes: "Yes, talk to a person",
      no: "No, continue with the assistant",
      cancel: "Cancel the request",
      busy: "All operators are busy right now. You can keep writing to the assistant here.",
    },
    handoffUnavailable: "Nobody from the team is available right now.",
    nextAvailable: "The team is back {when}.",
    availableUntil: "Someone from the team is available until {time}.",
    handoffRecorded: "I've passed your request to the team. Nobody is available right now: someone will reply here {when}.",
    when: {
      at: { today: "today at {time}", tomorrow: "tomorrow at {time}", weekday: "on {weekday} at {time}", date: "on {weekday} {date} at {time}" },
      from: { today: "from {time} today", tomorrow: "from tomorrow at {time}", weekday: "from {weekday} at {time}", date: "from {weekday} {date} at {time}" },
    },
    answersOnlyIn: "I answer only in {languages}.",
    languageInList: "{language}",
    officialIn: "Official text in {language}: {refs}",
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
