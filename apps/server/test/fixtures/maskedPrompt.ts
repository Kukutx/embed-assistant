// Type-checked by masking.test.ts (not run): the prompt builder takes only text that went through visitorText.
import { buildUserTurn } from "../../src/runs/prompt.js";
import { filesForModel, forModel, pageForModel } from "../../src/runs/visitorText.js";

const a = { redact_pii: true };
const question = forModel(a, "Where do I renew my ID card?");

buildUserTurn({
  question,
  sources: [],
  context: pageForModel(a, { url: "https://www.example.com/services" }),
  memory: [forModel(a, "Prefers Italian")],
  files: filesForModel(a, [{ name: "form.txt", text: "text", truncated: false, current: true }], 80_000),
});

// @ts-expect-error the visitor's question as typed
buildUserTurn({ question: "Where do I renew my ID card?", sources: [] });
// @ts-expect-error the page context as the widget sent it
buildUserTurn({ question, sources: [], context: { url: "https://www.example.com/services", title: "Services" } });
// @ts-expect-error memory facts as stored
buildUserTurn({ question, sources: [], memory: ["Prefers Italian"] });
// @ts-expect-error files as stored
buildUserTurn({ question, sources: [], files: [{ name: "form.txt", text: "text", truncated: false, current: true }] });
