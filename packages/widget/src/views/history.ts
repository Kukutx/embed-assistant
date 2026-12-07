/** The list of conversations (History, or the Messages tab), and what the assistant remembers about a signed-in user. */
import type { ChatController } from "../chat/controller.js";
import { I, h, loading } from "../dom.js";
import { errorText } from "../format.js";
import { tabsOn, type Screen } from "../state.js";

/** The visitor's conversations: open one, or delete it. `focus`: the first button of the list takes it. */
export async function showHistory(s: Screen, chat: ChatController, focus = true) {
  const { env, nav, client } = s;
  nav.view = "history";
  // A list asked for earlier and answered after a newer one (the language changed, History opened again) is dropped,
  // its error too: it may hold a conversation deleted meanwhile.
  const moves = nav.moves;
  if (tabsOn(env)) nav.tab = "messages";
  s.chrome();
  const list = h("div", { class: "ea-history" });
  if (tabsOn(env)) {
    const start = h("button", { class: "ea-btn ea-btn-primary ea-history-new", type: "button", text: env.t.askQuestion });
    start.addEventListener("click", () => s.newChat());
    list.appendChild(start);
  }
  s.body.replaceChildren(loading());
  try {
    const page = await client.listConversations();
    if (nav.moves !== moves) return;
    const t = env.t;
    if (!page.items.length) list.appendChild(h("div", { class: "ea-empty", text: t.noConversations }));
    for (const conv of page.items) {
      const open = h(
        "button",
        { class: "ea-history-open", type: "button" },
        h("span", { text: conv.title || t.untitled }),
        h("small", { text: new Date(conv.updatedAt).toLocaleString(env.lang, { dateStyle: "medium", timeStyle: "short" }) }),
      );
      open.addEventListener("click", () => void chat.load(conv.id));
      const del = h("button", { class: "ea-icon-btn", type: "button", html: I.trash, "aria-label": t.deleteConversation, title: t.deleteConversation });
      const row = h("div", { class: "ea-history-item" }, open, del);
      del.addEventListener("click", async () => {
        try {
          await client.deleteConversation(conv.id);
          row.remove();
          if (chat.conversationId === conv.id) chat.reset(false);
        } catch (err) {
          s.banner(errorText(env.t, err));
        }
      });
      list.appendChild(row);
    }
    s.body.replaceChildren(list);
    if (client.subjectKind === "user") void memories(s, list);
    if (focus) list.querySelector<HTMLButtonElement>("button")?.focus();
  } catch (err) {
    if (nav.moves !== moves) return;
    s.body.replaceChildren();
    s.banner(errorText(env.t, err));
  }
}

/** "What I remember": the signed-in user's memories, each erasable. */
async function memories(s: Screen, after: HTMLElement) {
  const { env, client } = s;
  const t = env.t;
  try {
    const page = await client.listMemories();
    if (s.nav.view !== "history") return;
    // Shown while memory is on, and whenever something is stored (so it can always be erased).
    if (!env.cfg?.memory && !page.items.length) return;
    const list = h("ul", { class: "ea-memory-list" });
    const empty = h("div", { class: "ea-empty", text: t.memoryEmpty });
    const all = h("button", { class: "ea-link-btn", type: "button", text: t.forgetAll });
    const sync = () => {
      empty.hidden = list.childElementCount > 0;
      all.hidden = list.childElementCount === 0;
    };
    for (const m of page.items) {
      const del = h("button", { class: "ea-icon-btn", type: "button", html: I.trash, "aria-label": `${t.forget}: ${m.content}`, title: t.forget });
      const row = h("li", { class: "ea-memory-item" }, h("span", { text: m.content }), del);
      del.addEventListener("click", async () => {
        try {
          await client.deleteMemory(m.id);
          row.remove();
          sync();
        } catch (err) {
          s.banner(errorText(env.t, err));
        }
      });
      list.appendChild(row);
    }
    all.addEventListener("click", async () => {
      try {
        await client.deleteAllMemories();
        list.replaceChildren();
        sync();
      } catch (err) {
        s.banner(errorText(env.t, err));
      }
    });
    sync();
    after.after(h("section", { class: "ea-memory", "aria-label": t.memoryTitle }, h("h3", { text: t.memoryTitle }), h("p", { class: "ea-memory-hint", text: t.memoryHint }), list, empty, all));
  } catch {
    // Memory is optional; the conversation list stays usable.
  }
}
