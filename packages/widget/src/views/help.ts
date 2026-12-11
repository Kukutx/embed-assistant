/** The Help tab of the help center: collections, the articles of one, search results; and the article reader. */
import type { HelpArticleSummary, HelpCollection } from "@m-ai-a/protocol";
import { privacyAckVersion, type ApiError } from "../client.js";
import { I, h, link, loading, markdownOptions } from "../dom.js";
import { errorText, formatDate } from "../format.js";
import type { Strings } from "../i18n/types.js";
import { webUrl } from "../links.js";
import { renderMarkdown } from "../markdown.js";
import type { Screen } from "../state.js";

/** A search box for the help articles. */
export function searchForm(t: Strings, value: string, onSearch: (q: string) => void): HTMLFormElement {
  const input = h("input", { class: "ga-search-input", type: "search", value, placeholder: t.searchHelp, "aria-label": t.searchHelp, maxlength: "500", enterkeyhint: "search" });
  const form = h("form", { class: "ga-search", role: "search" }, input);
  form.insertAdjacentHTML("afterbegin", I.search);
  form.addEventListener("submit", (e) => {
    e.preventDefault();
    onSearch(input.value.trim());
  });
  // Clearing the box goes back to browsing.
  input.addEventListener("input", () => {
    if (!input.value && value) onSearch("");
  });
  return form;
}

/** What the Help tab shows. `seq` counts loads, so a late answer is dropped (checked on the current state, which may be replaced). */
interface HelpState {
  /** Loaded once per visitor. */
  collections: HelpCollection[] | null;
  collection: HelpCollection | null;
  q: string;
  seq: number;
}

export class HelpView {
  st: HelpState = { collections: null, collection: null, q: "", seq: 0 };
  /** Where Back leaves an article: the Help tab, or the answer that cited it. */
  from: "help" | "chat" = "help";
  /** The article shown last (see article). */
  shown = "";

  constructor(private readonly s: Screen) {}

  /** Opens the Help tab on a search (empty: its start). */
  open(q: string) {
    this.st = { ...this.st, collection: null, q };
    void this.show();
  }

  /** Another visitor (signed in or out): what was loaded is dropped. */
  reset() {
    this.st = { collections: null, collection: null, q: "", seq: this.st.seq + 1 };
  }

  /** One collection is open, among several, and no search. */
  inCollection(): boolean {
    const st = this.st;
    return !st.q && !!st.collection && (st.collections?.length ?? 0) > 1;
  }

  /** Back inside the Help tab: out of a search, else out of a collection. */
  back() {
    if (this.st.q) this.st.q = "";
    else this.st.collection = null;
    void this.show();
  }

  /** The Help tab: collections, the articles of one, or search results. */
  async show() {
    const { s } = this;
    s.nav.view = "help";
    s.nav.tab = "help";
    const st = this.st;
    const seq = ++st.seq;
    const list = h("div", { class: "ga-help-list" }, loading());
    const form = searchForm(s.env.t, st.q, (q) => {
      st.q = q;
      void this.show();
    });
    s.body.replaceChildren(h("div", { class: "ga-help" }, form, list));
    s.body.scrollTop = 0;
    s.chrome();
    const empty = () => h("div", { class: "ga-empty", text: s.env.t.noArticles });
    /** The acknowledgement sent with the search. */
    let ack: string | null = null;
    try {
      if (st.q) {
        ack = s.ackVersion();
        const r = await s.client.helpArticles({ q: st.q, ack });
        if (seq !== this.st.seq) return;
        list.replaceChildren(...(r.items.length ? r.items.map((a) => this.articleRow(a)) : [empty()]));
        return;
      }
      st.collections ??= (await s.client.helpCollections()).items;
      if (seq !== this.st.seq) return;
      s.chrome();
      if (!st.collection && st.collections.length > 1) {
        const t = s.env.t;
        list.replaceChildren(
          ...st.collections.map((c) => {
            const count = c.articleCount === 1 ? t.oneArticle : t.articleCount.replace("{n}", String(c.articleCount));
            const b = h("button", { class: "ga-help-row", type: "button" }, h("span", { class: "ga-help-row-text" }, h("b", { text: c.name }), h("span", { text: count })));
            b.insertAdjacentHTML("beforeend", I.chevron);
            b.addEventListener("click", () => {
              st.collection = c;
              void this.show();
            });
            return b;
          }),
        );
        return;
      }
      const col = st.collection ?? st.collections[0] ?? null;
      if (!col) list.replaceChildren(empty());
      else await this.loadArticles(list, col.id, null, seq, empty);
    } catch (err) {
      if (seq !== this.st.seq) return;
      list.replaceChildren();
      if (st.q && privacyAckVersion(err) !== null) {
        // The widget asks for the acknowledgement of its privacy notice before a search too: the notice here, with its
        // button, under a line that says why (also read out); once given, the search goes on (see App.searchAck).
        list.appendChild(s.searchAck.el);
        s.searchAck.require((err as ApiError).details);
        if (!s.searchAck.el.hidden) {
          const why = s.env.t.privacyAckSearch;
          list.before(h("div", { class: "ga-status", text: why }));
          return s.announce(why);
        }
        // Given already (in another tab, or a newer notice read meanwhile): searched again, once, with it.
        if (s.ackVersion() !== ack) return void this.show();
      }
      s.banner(errorText(s.env.t, err));
    }
  }

  private async loadArticles(list: HTMLElement, collection: string, cursor: string | null, seq: number, empty: () => HTMLElement) {
    const { s } = this;
    const page = await s.client.helpArticles({ collection, cursor });
    if (seq !== this.st.seq) return;
    if (!cursor) list.replaceChildren();
    list.querySelector(".ga-more")?.remove();
    if (!page.items.length && !cursor) list.appendChild(empty());
    for (const a of page.items) list.appendChild(this.articleRow(a));
    if (page.nextCursor) {
      const next = page.nextCursor;
      const more = h("button", { class: "ga-link-btn ga-more", type: "button", text: s.env.t.showMore });
      more.addEventListener("click", () => {
        more.disabled = true;
        void this.loadArticles(list, collection, next, seq, empty).catch((err) => {
          if (seq !== this.st.seq) return; // superseded
          more.disabled = false;
          s.banner(errorText(s.env.t, err));
        });
      });
      list.appendChild(more);
    }
  }

  private articleRow(a: HelpArticleSummary): HTMLElement {
    const b = h("button", { class: "ga-help-row", type: "button" }, h("span", { class: "ga-help-row-text" }, h("b", { text: a.title }), a.snippet ? h("span", { class: "ga-help-snippet", text: a.snippet }) : null));
    b.insertAdjacentHTML("beforeend", I.chevron);
    b.addEventListener("click", () => void this.article(a.id, "help"));
    return b;
  }

  /** One article, from the Help tab or from a source of an answer (`from`: where Back goes); `focus`: its title takes it. */
  async article(id: string, from: "help" | "chat", focus = true) {
    const { s } = this;
    s.nav.view = "article";
    this.from = from;
    this.shown = id;
    const seq = ++this.st.seq;
    s.body.replaceChildren(loading());
    s.body.scrollTop = 0;
    s.chrome();
    const t = s.env.t;
    try {
      const a = await s.client.helpArticle(id);
      if (seq !== this.st.seq || s.nav.view !== "article") return;
      const date = a.date ? formatDate(s.env.lang, a.date) : null;
      const art = h(
        "article",
        { class: "ga-article" },
        h("h2", { text: a.title }),
        date ? h("div", { class: "ga-article-date", text: date }) : null,
        h("div", { class: "ga-content" }, renderMarkdown(a.content, markdownOptions(t))),
      );
      const url = webUrl(a.url);
      if (url) art.appendChild(link(t, url, "card", { class: "ga-link-card" }, h("span", { class: "ga-link-text" }, h("b", { text: t.openOriginal }))));
      const ask = h("button", { class: "ga-btn ga-btn-primary", type: "button", text: t.askQuestion });
      ask.addEventListener("click", () => s.newChat());
      art.appendChild(h("div", { class: "ga-article-ask" }, h("span", { text: t.stillNeedHelp }), ask));
      s.body.replaceChildren(art);
      art.querySelector("h2")?.setAttribute("tabindex", "-1");
      if (focus) art.querySelector<HTMLElement>("h2")?.focus({ preventScroll: true });
    } catch (err) {
      if (seq !== this.st.seq) return;
      s.body.replaceChildren();
      s.banner(errorText(s.env.t, err));
    }
  }
}
