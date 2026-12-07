// What the readiness check counts in the texts of other languages (server: readiness/readiness.ts), for the notes the
// assistant and widget forms show above Save. Without the DOM, so the server's tests hold them to the server's rules.

/** Fields of an assistant version the chat shows (server: i18n/versions.ts ASSISTANT_FIELDS); the server picks the others by the language visitors write in. */
export const SHOWN_FIELDS = ["name", "greeting", "placeholder", "disclaimer", "suggestions", "handoffLabel"];

/** A field holds something: a list some items, a text some characters. */
export const holds = (x) => (Array.isArray(x) ? x.length > 0 : x !== undefined && x !== null && x !== "");

/** An assistant version holds a text the chat shows. */
export const showsAssistantTexts = (v) => SHOWN_FIELDS.some((k) => holds(v?.[k]));

/** A widget version holds a text (the chat shows all of them). */
export const showsWidgetTexts = (v) => Object.values(v ?? {}).some(holds);

/** A refusal or handoff message that reaches each visitor in their language by itself: one of `texts` (GET /defaults `selfTranslating`). */
export const translatesItself = (texts, text) => typeof text === "string" && (texts ?? []).includes(text.trim());
