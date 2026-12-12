/**
 * The conversation on screen: the list of messages (drawn again at most once per frame while an answer
 * streams, and kept in view), and how one message is drawn: author, steps, the answer, its sources,
 * copy and feedback, follow-up questions, the approval card, attachments.
 */
import type { Citation } from "@m-ai-a/protocol";
import type { Client } from "../client.js";
import { DOTS, I, LINK_ICONS, fileLabel, h, link, markdownOptions } from "../dom.js";
import { clock, formatDate, maskedData } from "../format.js";
import type { Strings } from "../i18n/types.js";
import { webUrl } from "../links.js";
import { citationNumbers, plainText, renderMarkdown, safeUrl } from "../markdown.js";
import type { MountContext } from "../shared.js";
import { tabsOn, type Env, type Nav } from "../state.js";
import { pausedScreen } from "../views/paused.js";
import type { ChatController } from "./controller.js";
import { cardTexts } from "./human.js";
import { handoffParts, type Handoff, type ViewMessage } from "./model.js";

export interface MessageDeps {
  env: Env;
  nav: Nav;
  chat: ChatController;
  client: Client;
  ctx: Pick<MountContext, "emit">;
  announce(text: string): void;
  /** An error above the composer. */
  banner(text: string): void;
  /** A source with no web page, opened in the help reader. */
  openArticle(documentId: string): void;
  /** The start screen, shown while there are no messages. */
  start(): HTMLElement;
  /** The start-screen links, offered when an answer fails (null: none). */
  links(): HTMLElement | null;
  /** The focus to the input box, without scrolling the page. */
  focusInput(): void;
  /** The visitor's answer to an offer of a person (1.0.47): Yes asks for one, No sends nothing. */
  answer(vm: ViewMessage, yes: boolean): void;
}

export class MessageView {
  /** The streaming answer is kept in view (until its question reaches the top, or the visitor scrolls). */
  following = false;
  private readonly els = new Map<ViewMessage, HTMLElement>();
  private readonly queued = new Set<ViewMessage>();
  private raf = 0;

  constructor(
    private readonly body: HTMLElement,
    private readonly d: MessageDeps,
  ) {
    // Scrolling up while an answer streams stops the auto-scroll.
    const stopFollowing = () => (this.following = false);
    body.addEventListener("wheel", (e) => e.deltaY < 0 && stopFollowing(), { passive: true });
    body.addEventListener("touchmove", stopFollowing, { passive: true });
    body.addEventListener("keydown", (e) => ["ArrowUp", "PageUp", "Home"].includes(e.key) && stopFollowing());
  }

  /** Every message, or the start screen when there is none. */
  render() {
    const { body } = this;
    body.replaceChildren();
    this.els.clear();
    if (this.d.chat.messages.length === 0) {
      // The start screen reads from the top (notice, greeting, links), not from the end like a conversation.
      body.appendChild(this.d.start());
      body.scrollTop = 0;
    } else {
      for (const vm of this.d.chat.messages) body.appendChild(this.messageEl(vm));
      this.scrollToEnd();
    }
  }

  /** A message added at the end; drawn while the conversation is on screen (paused: above what stands in the input's place). */
  add(vm: ViewMessage) {
    const under = this.d.nav.view === "paused" ? this.body.querySelector(":scope > .ga-paused-under") : null;
    if (this.d.nav.view !== "chat" && !under) return;
    this.body.querySelector(".ga-welcome")?.remove();
    const el = this.body.insertBefore(this.messageEl(vm), under);
    // Paused: from the message on, as the paused view shows what replaces the input (the browser stops at the end).
    if (under) this.body.scrollTop = el.getBoundingClientRect().top - this.body.getBoundingClientRect().top + this.body.scrollTop - 12;
    else this.scrollToEnd();
  }

  remove(vm: ViewMessage) {
    this.els.get(vm)?.remove();
    this.els.delete(vm);
    // Nothing left (e.g. a question taken back after a refused upload): the start screen again.
    if (!this.d.chat.messages.length && this.d.nav.view === "chat") this.render();
  }

  /** Draws one message again, batched per animation frame (streaming deltas arrive fast). */
  update(vm: ViewMessage) {
    this.queued.add(vm);
    if (this.raf) return;
    this.raf = requestAnimationFrame(() => {
      this.raf = 0;
      const stick = this.d.chat.running ? this.following : this.nearBottom();
      for (const m of this.queued) {
        const el = this.els.get(m);
        if (el) fillMessage(this.d, el, m);
      }
      this.queued.clear();
      if (stick) this.followAnswer();
    });
  }

  private messageEl(vm: ViewMessage): HTMLElement {
    const wrap = h("div", { class: `ga-msg ga-msg-${vm.role}` });
    fillMessage(this.d, wrap, vm);
    this.els.set(vm, wrap);
    return wrap;
  }

  /**
   * Keeps a streaming answer in view, but only until the question reaches the top of the panel:
   * a long answer then stays where it starts, to be read from the beginning.
   */
  private followAnswer() {
    const b = this.body;
    let target = b.scrollHeight - b.clientHeight;
    // The latest question, also when the whole answer arrived before this frame.
    const last = [...this.d.chat.messages].reverse().find((m) => m.role === "user");
    const question = last ? this.els.get(last) : undefined;
    if (question) {
      const top = question.getBoundingClientRect().top - b.getBoundingClientRect().top + b.scrollTop - 12;
      if (top < target) {
        target = top;
        this.following = false;
      }
    }
    if (target > b.scrollTop) b.scrollTo({ top: target, behavior: "instant" as ScrollBehavior });
  }

  private nearBottom(): boolean {
    return this.body.scrollHeight - this.body.scrollTop - this.body.clientHeight < 80;
  }

  private scrollToEnd() {
    this.body.scrollTop = this.body.scrollHeight;
  }
}

/** Who wrote a message: the visitor, the person on the team, or the assistant. */
function speaker(env: Env, vm: ViewMessage): string {
  if (vm.role === "user") return env.t.you;
  return vm.author || env.cfg?.assistant.name || env.t.poweredBy;
}

/** The fixed AI tag: the short tag shown (its meaning on hover), the meaning read out, in the language of its texts. */
const aiTag = ({ t, aiLang }: Env) =>
  h("span", { class: "ga-ai", lang: aiLang }, h("span", { "aria-hidden": "true", title: t.aiAssistant, text: t.aiTag }), h("span", { class: "ga-sr", text: t.aiAssistant }));

/** Who wrote a message, read out before it (the line under it shows the name to the eye only). */
const speakerLabel = (env: Env, vm: ViewMessage) => h("span", { class: "ga-sr", text: `${speaker(env, vm)}:` });

/**
 * The line under a message, the same in every preset: the visitor's time ("You · 11:39" when the theme shows names),
 * "● Marco · 11:39" for a person on the team, "Name · AI · 11:39" for the assistant; "You · Not sent" for a question not sent.
 */
function metaLine(env: Env, vm: ViewMessage): HTMLElement {
  const time = clock(env.lang, vm.createdAt);
  const named = vm.role !== "user" || env.vars!.meta === "name-time";
  const when = vm.unsent ? h("span", { text: env.t.notSent }) : time && h("time", { datetime: vm.createdAt, text: time });
  return h(
    "div",
    { class: "ga-meta" },
    vm.author && h("span", { class: "ga-author-dot" }),
    named && h("b", { text: speaker(env, vm), "aria-hidden": "true" }),
    // The assistant, not a person: the fixed AI tag (EU AI Act, art. 50).
    vm.role === "assistant" && !vm.author && aiTag(env),
    named && when && h("span", { "aria-hidden": "true", text: "·" }),
    when,
  );
}

function fillMessage(d: MessageDeps, wrap: HTMLElement, vm: ViewMessage) {
  const { env, chat } = d;
  const t = env.t;
  const streaming = vm.status === "streaming";
  const done = vm.status === "complete";
  const stopped = vm.status === "cancelled";
  const last = chat.messages.at(-1) === vm;
  // The focus in an offer's card stays where it was when the message is drawn again (its answer streams on).
  const active = (wrap.getRootNode() as Document | ShadowRoot).activeElement;
  const kept = vm.proposal && active && wrap.contains(active) ? (active as HTMLElement).dataset.k : undefined;
  wrap.replaceChildren();
  if (vm.role === "user") {
    wrap.appendChild(speakerLabel(env, vm));
    if (vm.images?.length) wrap.appendChild(imageRow(d, vm.images));
    wrap.appendChild(h("div", { class: "ga-bubble", dir: "auto", text: maskedData(t, vm.content) }));
    wrap.appendChild(metaLine(env, vm));
    return;
  }
  if (vm.role === "notice") {
    if (vm.proposal) wrap.appendChild(proposalCard(d, vm, kept));
    else if (vm.handoff) wrap.appendChild(handoffBox(t, vm.handoff));
    else if (vm.contacts) wrap.appendChild(busyBox(env, vm.content));
    else if (vm.content) wrap.appendChild(h("div", { class: "ga-system", text: vm.content }));
    return;
  }
  // Nothing to read (e.g. only a request for a person, or an offer of one): its notice or card alone, else nothing at all.
  const blank = !vm.content && !streaming && !stopped && !vm.tools.length && !vm.confirm && !vm.error;
  wrap.hidden = blank && !vm.handoff && !vm.proposal;
  if (blank) {
    if (vm.proposal) wrap.appendChild(proposalCard(d, vm, kept));
    else if (vm.handoff) wrap.appendChild(handoffBox(t, vm.handoff));
    return;
  }
  wrap.appendChild(speakerLabel(env, vm));
  if (vm.tools.length) {
    const list = h("div", { class: "ga-tools" });
    for (const { state, title } of vm.tools) {
      const icon = state === "running" ? h("span", { class: "ga-spin" }) : h("span", { html: state === "error" || state === "declined" || state === "stopped" ? I.x : state === "waiting" ? I.tool : I.ok });
      const label = state === "declined" ? `${title} · ${t.declined}` : title;
      list.appendChild(h("span", { class: `ga-tool${state === "error" ? " ga-tool-error" : ""}` }, icon, h("span", { text: label })));
    }
    wrap.appendChild(list);
  }
  if (vm.confirm) wrap.appendChild(confirmCard(d, vm));
  // An offer of a person with the assistant's words (1.0.47): the card after them, before the line under the message; once
  // answered, the visitor's answer in a row of its own after the whole message (one gone by leaves the words alone).
  const offer = (vm.proposal?.open || vm.proposal?.said) && done ? proposalCard(d, vm, kept) : null;
  const answered = offer && !vm.proposal!.open ? offer : null;
  const busyTool = vm.tools.some((x) => x.state === "running" || x.state === "waiting");
  const content = h("div", { class: `ga-content${streaming && vm.content && !vm.phase && !vm.offline && !busyTool ? " ga-caret" : ""}`, dir: "auto" });
  const byIndex = new Map(vm.citations.map((c) => [c.index, c]));
  const shown = citationNumbers(vm.content, streaming ? undefined : new Set(byIndex.keys()));
  if (vm.content) {
    content.appendChild(renderMarkdown(maskedData(t, vm.content), markdownOptions(t, { citation: (n) => citationChip(d, shown.get(n) ?? n, byIndex.get(n), wrap) })));
  }
  // Never an empty box while the answer is on its way.
  if (streaming && !busyTool && (vm.phase || !vm.content)) {
    const phase = { searching: t.searching, thinking: t.thinking, elsewhere: t.stillWriting, queued: t.waitingPrevious };
    content.appendChild(h("div", { class: "ga-status" }, h("span", { class: "ga-dots", html: DOTS }), h("span", { text: vm.phase ? phase[vm.phase] : t.thinking })));
  }
  if (streaming && vm.offline) content.appendChild(h("div", { class: "ga-status ga-offline", text: t.reconnecting }));
  // Never an empty box: a failed answer with no text shows only the error, a step under way (an approval card) only itself.
  if (content.firstChild) wrap.appendChild(content);
  if (offer && !answered) wrap.appendChild(offer);
  // Under the answer or reply, from its start, so it does not jump in.
  wrap.appendChild(metaLine(env, vm));

  const note = (text: string) => wrap.appendChild(h("div", { class: "ga-note", text }));
  // Only under passages: the "nothing found" answer of the same mode quotes none.
  if (done && vm.quotes && vm.citations.length) note(t.quotesOnly);
  if (stopped) note(t.stopped);
  // Stopped by a pause: what the paused screen says, and where to get help meanwhile (once the input is gone, under
  // the conversation instead: see the paused view in app.ts).
  if (stopped && vm.paused && d.nav.view !== "paused") wrap.appendChild(pausedScreen(env, true));
  if (vm.error) {
    const err = h("div", { class: "ga-error", role: "alert" }, h("span", { text: vm.error }));
    // Nothing to ask while paused: no Retry (the paused text, notice and links stand in the input's place).
    if (vm.retryText && d.nav.view !== "paused") {
      const retry = h("button", { class: "ga-link-btn", type: "button", text: t.retry });
      retry.addEventListener("click", () => chat.retry(vm));
      err.appendChild(retry);
    }
    wrap.appendChild(err);
    // The start-screen links, as another way to find the answer (while paused, the paused view's own links do that).
    const alt = last && d.nav.view !== "paused" ? d.links() : null;
    if (alt) wrap.appendChild(h("div", { class: "ga-error-alt" }, h("p", { class: "ga-section-title", text: t.errorAlternatives }), alt));
  }

  if (!streaming && vm.citations.length && env.cfg?.features.sources !== false) wrap.appendChild(sources(d, vm, shown));
  // An answer that repeats the handoff message (models often do) shows it once; nothing to rate when that is all it says.
  const said = vm.handoff ? bare(vm.handoff.message) : "";
  const text = bare(vm.content);
  const repeats = !!said && text.includes(said);
  if (vm.handoff && (!repeats || vm.handoff.url)) wrap.appendChild(handoffBox(t, vm.handoff, repeats));
  // An offer of a person alone is not an answer (1.0.47): nothing to copy or rate; the assistant's words with it are.
  if (done && vm.content && !vm.author && !(said && text === said)) wrap.appendChild(actions(d, vm));
  if (done && vm.suggestions.length && !chat.answering && last && d.nav.view !== "paused") {
    const box = h("div", { class: "ga-followups" }, h("div", { class: "ga-followups-label", text: t.related }));
    for (const q of vm.suggestions) {
      const b = h("button", { class: "ga-followup", type: "button", text: q });
      b.addEventListener("click", () => void chat.send(q));
      box.appendChild(b);
    }
    wrap.appendChild(box);
  }
  if (answered) wrap.appendChild(answered);
}

/** The answer's sources, numbered as cited in the text. */
function sources(d: MessageDeps, vm: ViewMessage, shown: Map<number, number>): HTMLElement {
  const { env } = d;
  const t = env.t;
  const list = h("div", { class: "ga-sources" }, h("div", { class: "ga-sources-label", text: t.sources }));
  const ordered = [...vm.citations].sort((a, b) => (shown.get(a.index) ?? 99 + a.index) - (shown.get(b.index) ?? 99 + b.index));
  for (const c of ordered) {
    const num = shown.get(c.index) ?? c.index;
    const when = c.date ? formatDate(env.lang, c.date) : null;
    const inner = [
      h("b", { text: String(num) }),
      c.verified
        ? h("div", { class: "ga-source-text" }, h("span", { text: c.title }), h("small", { class: "ga-source-verified", text: `✓ ${t.verified}` }))
        : h("span", { text: c.title }),
      ...(when ? [h("time", { class: "ga-source-date", datetime: c.date!, text: when })] : []),
    ];
    const href = c.url ? safeUrl(c.url) : null;
    let item: HTMLElement;
    if (href) item = link(t, href, "card", { class: "ga-source", title: c.snippet }, ...inner);
    else if (tabsOn(env)) {
      // A source with no web page (an uploaded file, a written article) opens in the help reader.
      item = h("button", { class: "ga-source", type: "button", title: c.snippet }, ...inner);
      item.addEventListener("click", () => d.openArticle(c.documentId));
    } else item = h("div", { class: "ga-source", title: c.snippet }, ...inner);
    item.dataset.index = String(num);
    list.appendChild(item);
  }
  return list;
}

/** Letters and digits only, lower case: the same words with other spacing or punctuation compare equal. */
const bare = (s: string) => s.toLowerCase().replace(/[^\p{L}\p{N}]/gu, "");

/**
 * The handoff message and link; `linkOnly` when the answer already says the message. A line before a text in another
 * language than the visitor's is drawn apart, small; each part in its language, so it is read out and drawn as such.
 */
function handoffBox(t: Strings, ho: Handoff, linkOnly?: boolean): HTMLElement {
  const parts = linkOnly ? [] : handoffParts(ho);
  const box = h(
    "div",
    { class: "ga-handoff", role: "status" },
    ...parts.map((p, i) => h("span", { class: i < parts.length - 1 ? "ga-handoff-lead" : undefined, lang: p.lang, text: p.text })),
  );
  const href = ho.url ? webUrl(ho.url) : null;
  // Named as the contacts at the limit name it: one link, one name.
  if (href) box.appendChild(link(t, href, "inline", {}, t.contactPage));
  return box;
}

/** A link's short text: its site's name (an address of mailto: by itself), breaking over lines only after . @ / and -. */
const site = (href: string) => ((u) => breakable(u.host || u.pathname))(new URL(href));

/** A contact's text, breaking over lines only after . @ / and - (never inside a word). */
const breakable = (s: string) =>
  s
    .replace(/[.@/-]/g, "$&\n")
    .split("\n")
    .flatMap((part, i) => (i ? [h("wbr"), part] : [part]));

/**
 * An offer of a person (1.0.47): the question, what happens, Yes and No; Escape is No. A group named by its question, so
 * it is read once when it takes the focus (nothing else reads it out). A past offer (answered, or the conversation went
 * on) shows only its question, as a line. `kept`: what had the focus in it before it was drawn again.
 */
function proposalCard(d: MessageDeps, vm: ViewMessage, kept?: string): HTMLElement {
  const p = vm.proposal!;
  const x = cardTexts(d.env, p.texts);
  if (!x) return h("span");
  // Answered: what the visitor chose, in the widget's language; else its question, in the card's.
  if (!p.open) return h("div", { class: "ga-system", lang: p.said ? undefined : x.lang, text: p.said ? d.env.t[p.said === "y" ? "offerYes" : "offerNo"] : x.question });
  const q = h("p", { class: "ga-propose-q", id: `ga-pq-${vm.key}`, text: x.question });
  const line = h("p", { class: "ga-propose-line", id: `ga-pl-${vm.key}`, text: x.line });
  // Outside operator hours: when the team is back, in the language in use (the run's texts may be in another).
  const back = x.back ? h("p", { class: "ga-propose-line", id: `ga-pb-${vm.key}`, lang: d.env.lang, text: x.back }) : null;
  // While Yes is sent both wait (answerOffer ignores them), still focusable: a disabled button would drop the focus.
  const yes = h("button", { class: "ga-btn ga-btn-primary", type: "button", text: x.yes, "aria-disabled": p.busy && "true", "data-k": "yes" });
  const no = h("button", { class: "ga-btn", type: "button", text: x.no, "aria-disabled": p.busy && "true", "data-k": "no" });
  const card = h(
    "div",
    { class: "ga-propose", role: "group", tabindex: "-1", lang: x.lang, "aria-labelledby": q.id, "aria-describedby": back ? `${line.id} ${back.id}` : line.id, "data-k": "card" },
    h("span", { class: "ga-propose-icon", "aria-hidden": "true", html: I.person }),
    h("div", { class: "ga-propose-body" }, q, line, back, h("div", { class: "ga-confirm-row" }, yes, no)),
  );
  yes.addEventListener("click", () => d.answer(vm, true));
  no.addEventListener("click", () => d.answer(vm, false));
  card.addEventListener("keydown", (e) => {
    if (e.key !== "Escape" || p.busy) return;
    // No, not closing the chat.
    e.preventDefault();
    e.stopPropagation();
    d.answer(vm, false);
  });
  const again = kept && (kept === "card" ? card : kept === "yes" ? yes : kept === "no" ? no : null);
  // Back once the card is in place, before anything else runs (a frame later, a change in between saw no focus to keep).
  if (again) queueMicrotask(() => again.isConnected && again.focus({ preventScroll: true }));
  else if (p.focus)
    // The person button's card, once on screen (not before: the message may be drawn again first).
    requestAnimationFrame(() => {
      if (!card.isConnected || !p.focus) return;
      p.focus = false;
      card.focus({ preventScroll: true });
    });
  return card;
}

/** The text when nobody joined within the limit, and the office's contacts from the settings (1.0.47), each a button. */
function busyBox(env: Env, text: string): HTMLElement {
  const t = env.t;
  const ho = env.cfg?.handoff;
  const items: [icon: string, label: string, detail: (Node | string)[], href: string][] = [];
  if (ho?.afterWait === "contacts") {
    const page = webUrl(ho.url);
    // The page by its site's name: a long path would take lines.
    if (page) items.push(["link", t.contactPage, site(page), page]);
    // Phone and e-mail as the server checked them when they were saved.
    if (ho.phone) items.push(["phone", t.contactCall, [ho.phone], `tel:${ho.phone.replace(/[^\d+]/g, "")}`]);
    if (ho.email) items.push(["mail", t.contactMail, breakable(ho.email), `mailto:${ho.email}`]);
  }
  const box = h("div", { class: "ga-handoff ga-busy" }, h("span", { text }));
  if (items.length) {
    const list = h("div", { class: "ga-links" });
    for (const [icon, label, detail, href] of items) {
      const a = link(t, href, "card", { class: "ga-link-card" }, h("span", { class: "ga-link-text" }, h("b", { text: label }), h("span", { class: "ga-link-detail", dir: "ltr" }, ...detail)));
      a.insertAdjacentHTML("afterbegin", LINK_ICONS[icon]!);
      list.appendChild(a);
    }
    box.appendChild(list);
  }
  return box;
}

/** A step that waits for the visitor's approval: what it will do, Allow and Deny. */
function confirmCard(d: MessageDeps, vm: ViewMessage): HTMLElement {
  const c = vm.confirm!;
  const t = d.env.t;
  const dl = h("dl");
  for (const [k, v] of Object.entries(c.input).slice(0, 10)) {
    const text = typeof v === "string" ? v : JSON.stringify(v);
    dl.append(h("dt", { text: k }), h("dd", { text: text.length > 200 ? `${text.slice(0, 200)}…` : text }));
  }
  const allow = h("button", { class: "ga-btn ga-btn-primary", type: "button", text: t.allow, disabled: c.busy });
  const deny = h("button", { class: "ga-btn", type: "button", text: t.deny, disabled: c.busy });
  // The card goes away (drawn first with both buttons off), which would drop the focus to the page. It moves on without
  // scrolling the page: to the input box, or after a tap to the answer itself, so a phone opens no keyboard over it and
  // a screen reader keeps its place.
  let touch = false;
  for (const [b, approved] of [[allow, true], [deny, false]] as const) {
    b.addEventListener("pointerdown", (e) => (touch = e.pointerType === "touch" || e.pointerType === "pen"));
    b.addEventListener("keydown", () => (touch = false));
    b.addEventListener("click", () => {
      const answer = b.closest<HTMLElement>(".ga-msg");
      if (!touch) d.focusInput();
      else if (answer) {
        answer.tabIndex = -1;
        answer.addEventListener("blur", () => answer.removeAttribute("tabindex"), { once: true });
        answer.focus({ preventScroll: true });
      }
      void d.chat.decide(vm, approved);
    });
  }
  return h(
    "div",
    { class: "ga-confirm", role: "group", "aria-label": t.approvalNeeded },
    h("p", { text: t.approvalNeeded }),
    h("b", { text: c.title }),
    dl.childElementCount ? dl : null,
    h("div", { class: "ga-confirm-row" }, allow, deny),
  );
}

function citationChip(d: MessageDeps, n: number, c: Citation | undefined, wrap: HTMLElement): Node | null {
  if (d.env.cfg?.features.sources === false) return document.createTextNode("");
  const label = c ? `${n}: ${c.title}` : String(n);
  const href = c?.url ? safeUrl(c.url) : null;
  if (href) return link(d.env.t, href, "plain", { class: "ga-cite", title: label, "aria-label": label }, String(n));
  const b = h("button", { class: "ga-cite", type: "button", title: label, "aria-label": label, text: String(n) });
  b.addEventListener("click", () => {
    const target = wrap.querySelector<HTMLElement>(`.ga-source[data-index="${n}"]`);
    if (!target) return;
    target.scrollIntoView({ block: "nearest" });
    target.classList.add("ga-flash");
    setTimeout(() => target.classList.remove("ga-flash"), 1200);
  });
  return b;
}

/** Copy, and the feedback: thumbs (icons) or "Was this answer helpful? Yes / No" (text). */
function actions(d: MessageDeps, vm: ViewMessage): HTMLElement {
  const { env } = d;
  const t = env.t;
  const asText = env.vars!.feedback === "text";
  const row = h("div", { class: asText ? "ga-actions ga-actions-text" : "ga-actions" });
  const copy = h("button", { class: "ga-icon-btn ga-copy", type: "button", html: I.copy, "aria-label": t.copy, title: t.copy });
  copy.addEventListener("click", async () => {
    try {
      await navigator.clipboard.writeText(plainText(vm.content, { urls: true }));
      copy.innerHTML = I.check;
      copy.title = t.copied;
      d.announce(t.copied);
      setTimeout(() => {
        copy.innerHTML = I.copy;
        copy.title = t.copy;
      }, 1500);
    } catch {
      /* clipboard blocked by the host page's permissions policy */
    }
  });
  if (!asText) row.appendChild(copy);
  if (env.cfg?.features.feedback !== false && vm.id) {
    const label = asText ? h("span", { id: `ga-rate-${vm.key}` }) : null;
    const buttons: HTMLButtonElement[] = [];
    // Updated in place (not re-rendered), so keyboard focus stays on the button.
    const sync = () => {
      for (const b of buttons) b.setAttribute("aria-pressed", String(vm.feedback === b.dataset.rating));
      if (label) label.textContent = vm.feedback ? t.feedbackThanks : t.feedbackQuestion;
    };
    const vote = async (rating: "up" | "down") => {
      if (vm.feedback === rating) return;
      const prev = vm.feedback;
      vm.feedback = rating;
      sync();
      try {
        await d.client.feedback(vm.id!, rating);
        d.announce(asText ? t.feedbackThanks : t.thanks);
        d.ctx.emit("feedback", { conversationId: d.chat.conversationId, messageId: vm.id, rating });
      } catch {
        vm.feedback = prev;
        sync();
      }
    };
    for (const rating of ["up", "down"] as const) {
      const name = rating === "up" ? t.helpful : t.notHelpful;
      const b = asText
        ? h("button", { class: "ga-rate-btn", type: "button", html: I.check }, h("span", { text: rating === "up" ? t.yes : t.no }))
        : h("button", { class: "ga-icon-btn", type: "button", html: rating === "up" ? I.up : I.down, "aria-label": name, title: name });
      b.dataset.rating = rating;
      b.addEventListener("click", () => void vote(rating));
      buttons.push(b);
    }
    sync();
    if (label) row.appendChild(h("div", { class: "ga-rate", role: "group", "aria-labelledby": label.id }, label, ...buttons));
    else row.append(...buttons);
  }
  if (asText) row.appendChild(copy);
  return row;
}

/** Thumbnails and file cards on a user message; stored ones are fetched with the session token. */
function imageRow(d: MessageDeps, images: NonNullable<ViewMessage["images"]>): HTMLElement {
  const t = d.env.t;
  const row = h("div", { class: "ga-images" });
  for (const im of images) {
    if (im.file) {
      // A file: downloaded on click (a plain link could not send the session token).
      const card = h("button", { class: "ga-file", type: "button", title: im.name ?? "" }, fileLabel(im.name, im.size ?? im.blob?.size));
      card.addEventListener("click", async () => {
        const url = im.blob ? URL.createObjectURL(im.blob) : im.attachmentId ? await d.chat.attachmentUrl(im.attachmentId) : null;
        if (!url) return d.banner(t.fileUnavailable);
        const a = h("a", { href: url, download: im.name || "file" });
        a.click();
        if (im.blob) setTimeout(() => URL.revokeObjectURL(url), 10_000);
      });
      row.appendChild(card);
      continue;
    }
    const img = h("img", { alt: im.name || t.attachedImage, loading: "lazy" });
    const thumb = h("a", { class: "ga-image", target: "_blank", rel: "noopener" }, img, h("span", { class: "ga-sr", text: ` ${t.newTab}` }));
    const missing = () => thumb.replaceWith(h("span", { class: "ga-image ga-image-missing", text: t.imageUnavailable }));
    const show = (url: string | null) => {
      if (!url) return missing();
      img.onerror = missing;
      img.src = url;
      thumb.setAttribute("href", url);
    };
    if (im.url) show(im.url);
    else if (im.attachmentId) void (d.chat.attachmentUrl(im.attachmentId) ?? Promise.resolve(null)).then(show);
    else show(null);
    row.appendChild(thumb);
  }
  return row;
}
