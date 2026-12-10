/** The composer: the input box and its buttons, dictation, images and files, and the footer notice. */
import type { ChatController } from "./chat/controller.js";
import type { PendingFile, ViewMessage } from "./chat/model.js";
import { I, fileLabel, h, label, link } from "./dom.js";
import type { Strings } from "./i18n/types.js";
import { webUrl } from "./links.js";
import type { PrivacyAck } from "./privacy-ack.js";
import {
  ATTACHMENT_FILE_EXTENSIONS,
  ATTACHMENT_FILE_MAX_BYTES,
  ATTACHMENT_FILE_TYPES,
  ATTACHMENT_IMAGE_TYPES,
  ATTACHMENT_MAX_BYTES,
  ATTACHMENTS_PER_MESSAGE,
  QUESTION_MAX_CHARS,
} from "./shared.js";
import type { Env, Nav } from "./state.js";

// ------------------------------------------------------------------ speech
/** The parts of the Web Speech API's SpeechRecognition used here (not in TypeScript's DOM types everywhere). */
interface Recognition {
  lang: string;
  interimResults: boolean;
  continuous: boolean;
  onresult: ((e: { resultIndex: number; results: ArrayLike<ArrayLike<{ transcript: string }> & { isFinal: boolean }> }) => void) | null;
  onend: (() => void) | null;
  onerror: ((e: { error: string }) => void) | null;
  start(): void;
  stop(): void;
  abort(): void;
}
const speechRecognition = (): (new () => Recognition) | null => {
  const w = window as unknown as { SpeechRecognition?: new () => Recognition; webkitSpeechRecognition?: new () => Recognition };
  return w.SpeechRecognition ?? w.webkitSpeechRecognition ?? null;
};

// ------------------------------------------------------------------ images
/** Longest edge sent to the model: larger screenshots cost more tokens without reading better. */
const MAX_IMAGE_EDGE = 2048;

/**
 * Downscale big images in the browser (fewer bytes, fewer tokens). Small
 * images of an accepted type are sent untouched. Returns null if the file is
 * not an image the browser can read.
 */
async function prepareImage(file: Blob): Promise<Blob | null> {
  const accepted = ATTACHMENT_IMAGE_TYPES.includes(file.type);
  let bmp: ImageBitmap;
  try {
    bmp = await createImageBitmap(file);
  } catch {
    return accepted && file.size <= ATTACHMENT_MAX_BYTES ? file : null;
  }
  const edge = Math.max(bmp.width, bmp.height);
  if (accepted && file.size <= ATTACHMENT_MAX_BYTES && edge <= MAX_IMAGE_EDGE) {
    bmp.close();
    return file;
  }
  const scale = Math.min(1, MAX_IMAGE_EDGE / edge);
  const canvas = document.createElement("canvas");
  canvas.width = Math.max(1, Math.round(bmp.width * scale));
  canvas.height = Math.max(1, Math.round(bmp.height * scale));
  const g = canvas.getContext("2d");
  if (!g) return null;
  g.fillStyle = "#fff"; // transparent areas become white rather than black in JPEG
  g.fillRect(0, 0, canvas.width, canvas.height);
  g.drawImage(bmp, 0, 0, canvas.width, canvas.height);
  bmp.close();
  const encode = (type: string, q: number) => new Promise<Blob | null>((r) => canvas.toBlob(r, type, q));
  let out = await encode("image/webp", 0.9);
  if (!out || out.type !== "image/webp") out = await encode("image/jpeg", 0.88); // Safari cannot encode WebP
  if (out && out.size > ATTACHMENT_MAX_BYTES) out = await encode("image/jpeg", 0.7);
  return out && out.size <= ATTACHMENT_MAX_BYTES ? out : null;
}

/** A file the server can read as text (by type, or by extension: browsers often send no type for .md or .csv). */
const isReadableFile = (f: Blob) =>
  ATTACHMENT_FILE_TYPES.includes(f.type) || ATTACHMENT_FILE_EXTENSIONS.some((x) => ((f as File).name ?? "").toLowerCase().endsWith(x));

// ------------------------------------------------------------------ composer
/** Longest name the placeholder shows in full; longer ones (often an office or team) would be cut or wrap. */
const PLACEHOLDER_NAME_MAX = 20;

/** "Message Maria Rossi…" for a short name, else a generic "Write to the support team…". */
export function personPlaceholder(t: Strings, name: string): string {
  const n = name.trim().replace(/\s+/g, " ");
  return [...n].length <= PLACEHOLDER_NAME_MAX ? t.messagePerson.replace("{name}", n) : t.messageTeam;
}

export interface ComposerDeps {
  env: Env;
  nav: Nav;
  chat: ChatController;
  /** The acknowledgement of the privacy notice, shown above the input box until given. */
  ack: PrivacyAck;
  /** Language for dictation (the language asked for, see `languages`). */
  locale(): string | undefined;
  banner(text: string): void;
  clearBanner(): void;
  /** The panel's labels (dictation changes some of them). */
  labels(): void;
  /** The panel is open (or inline): dictation hands focus back to the input. */
  isOpen(): boolean;
}

export class Composer {
  readonly footer: HTMLDivElement;
  readonly input: HTMLTextAreaElement;
  /** Dictation under way. */
  recognition: Recognition | null = null;
  private pending: PendingFile[] = [];
  private readonly sendBtn: HTMLButtonElement;
  private readonly micBtn: HTMLButtonElement;
  private readonly notesBtn: HTMLButtonElement;
  private readonly attachBtn: HTMLButtonElement;
  private readonly attachHint: HTMLParagraphElement;
  private readonly fileInput: HTMLInputElement;
  private readonly tray: HTMLDivElement;
  private readonly disclaimer: HTMLParagraphElement;
  /** "3,650 / 4,000" near the longest question. */
  private readonly count: HTMLParagraphElement;
  /** The server takes no files in this chat (it said so): the attach button stays hidden. */
  filesOff = false;
  /** The send button has the focus. */
  private sendFocused = false;

  constructor(private readonly d: ComposerDeps) {
    const { chat } = d;
    const input = (this.input = h("textarea", { class: "ga-input", rows: "1", maxlength: String(QUESTION_MAX_CHARS), dir: "auto" }));
    this.count = h("p", { class: "ga-count", hidden: true });
    this.sendBtn = h("button", { class: "ga-send", type: "button", html: I.send, disabled: true });
    this.disclaimer = h("p", { class: "ga-disclaimer", id: "ga-notes" });
    this.notesBtn = h("button", { class: "ga-icon-btn ga-notes-btn", type: "button", html: I.info, hidden: true, "aria-expanded": "false", "aria-controls": "ga-notes" });
    this.micBtn = h("button", { class: "ga-icon-btn ga-mic", type: "button", html: I.mic, hidden: true, "aria-pressed": "false" });
    this.attachBtn = h("button", { class: "ga-icon-btn ga-attach", type: "button", html: I.plus, hidden: true, "aria-describedby": "ga-attach-hint" });
    this.attachHint = h("p", { class: "ga-attach-hint", id: "ga-attach-hint", hidden: true });
    this.fileInput = h("input", { type: "file", accept: ATTACHMENT_IMAGE_TYPES.join(","), multiple: true, hidden: true, tabindex: "-1" });
    this.tray = h("div", { class: "ga-tray", hidden: true });
    this.footer = h(
      "div",
      { class: "ga-footer" },
      this.tray,
      this.attachHint,
      d.ack.el,
      h("div", { class: "ga-composer" }, this.attachBtn, this.fileInput, input, this.micBtn, this.notesBtn, this.sendBtn),
      this.count,
      this.disclaimer,
    );

    this.notesBtn.addEventListener("click", () => {
      const open = !this.disclaimer.classList.contains("ga-notes-open");
      this.disclaimer.classList.toggle("ga-notes-open", open);
      this.notesBtn.setAttribute("aria-expanded", String(open));
    });
    this.sendBtn.addEventListener("click", () => {
      // Turned off while it had the focus (syncSendButton): a press does nothing, not even stop a dictation (submit would).
      if (this.sendBtn.getAttribute("aria-disabled") === "true") return;
      if (chat.answering) void chat.stop();
      else this.submit();
    });
    this.sendBtn.addEventListener("focus", () => (this.sendFocused = true));
    this.sendBtn.addEventListener("blur", () => {
      // The window lost the focus (another window, another tab): the button keeps it within the page.
      if (!document.hasFocus() && (this.sendBtn.getRootNode() as ShadowRoot).activeElement === this.sendBtn) return;
      this.sendFocused = false;
      this.syncSendButton();
    });
    this.micBtn.addEventListener("click", () => this.toggleVoice());
    this.attachBtn.addEventListener("click", () => this.fileInput.click());
    this.fileInput.addEventListener("change", () => {
      void this.addFiles([...(this.fileInput.files ?? [])]);
      this.fileInput.value = "";
    });
    input.addEventListener("paste", (e) => {
      const files = [...(e.clipboardData?.files ?? [])];
      if (files.length && this.canAttach()) {
        e.preventDefault();
        void this.addFiles(files);
        return;
      }
      // Longer than the box takes (the browser cuts it without a word): the visitor is told.
      const room = QUESTION_MAX_CHARS - input.value.length + (input.selectionEnd - input.selectionStart);
      if ((e.clipboardData?.getData("text") ?? "").length > room) this.cutNotice();
    });
    input.addEventListener("input", () => this.onInput());
    input.addEventListener("keydown", (e) => {
      if (e.key === "Enter" && !e.shiftKey && !e.isComposing && e.keyCode !== 229) {
        e.preventDefault();
        if (!chat.answering) this.submit();
      }
    });
  }

  /** Files dropped anywhere on the panel. */
  dropZone(panel: HTMLElement) {
    panel.addEventListener("dragover", (e) => {
      if (this.canAttach() && e.dataTransfer?.types.includes("Files")) {
        e.preventDefault();
        panel.classList.add("ga-drop");
      }
    });
    panel.addEventListener("dragleave", (e) => {
      if (e.target === panel || !panel.contains(e.relatedTarget as Node | null)) panel.classList.remove("ga-drop");
    });
    panel.addEventListener("drop", (e) => {
      panel.classList.remove("ga-drop");
      if (!this.canAttach() || !e.dataTransfer?.files.length) return;
      e.preventDefault();
      void this.addFiles([...e.dataTransfer.files]);
    });
  }

  /** The widget's settings: footer notice, dictation, attachments. */
  configure() {
    this.renderDisclaimer();
    this.d.ack.render();
    this.micBtn.hidden = !(this.d.env.cfg?.features.voice && speechRecognition());
    this.syncAttach();
  }

  /** Names of the buttons and the input. */
  labels() {
    const t = this.d.env.t;
    label(this.micBtn, this.recognition ? t.voiceStop : t.voiceStart);
    label(this.notesBtn, t.notes);
    this.syncPlaceholder();
    this.syncSendButton();
  }

  /** The footer notice, and the privacy link next to it. */
  private renderDisclaimer() {
    const { cfg, t } = this.d.env;
    // Not set in the console: the widget's own notice, in the visitor's language.
    const text = cfg?.assistant.disclaimer?.trim() || (cfg ? t.disclaimerDefault : "");
    const privacy = webUrl(cfg?.theme?.privacyUrl);
    this.disclaimer.replaceChildren();
    if (text) this.disclaimer.append(text);
    if (privacy) {
      if (text) this.disclaimer.append(" ");
      this.disclaimer.append(link(t, privacy, "inline", {}, t.privacy));
    }
    this.disclaimer.hidden = !text && !privacy;
    this.notesBtn.hidden = this.disclaimer.hidden;
  }

  /** The input's placeholder (and name): dictation, the person handling the chat, or the assistant. */
  syncPlaceholder() {
    const { cfg, t } = this.d.env;
    const { human } = this.d.chat;
    const person = human.mode === "human" && human.agentName?.trim() ? personPlaceholder(t, human.agentName) : null;
    this.input.placeholder = this.recognition ? t.listening : person || cfg?.assistant.placeholder || t.placeholder;
    this.input.setAttribute("aria-label", this.input.placeholder);
    this.onInput();
  }

  /** Grows the input with its text; an empty input stays one line whatever the placeholder. */
  private onInput() {
    const { input } = this;
    // Text set by dictation is not held to the box's limit.
    if (input.value.length > QUESTION_MAX_CHARS) {
      input.value = input.value.slice(0, QUESTION_MAX_CHARS);
      this.cutNotice();
    }
    this.fit();
    // Near the limit: how much is left.
    const n = input.value.length;
    this.count.hidden = n < QUESTION_MAX_CHARS * 0.9;
    if (!this.count.hidden) this.count.textContent = `${this.number(n)} / ${this.number(QUESTION_MAX_CHARS)}`;
    this.syncSendButton();
  }

  /** The input's height for its text; again once shown, as a hidden input (behind the paused view) has none to read. */
  fit() {
    const { input } = this;
    input.style.height = "auto";
    input.style.height = input.value ? `${Math.min(input.scrollHeight, 150)}px` : "";
  }

  private number(n: number): string {
    try {
      return new Intl.NumberFormat(this.d.env.lang).format(n);
    } catch {
      return String(n);
    }
  }

  /** The text was longer than a question can be: only the start of it was kept. */
  private cutNotice() {
    this.d.banner(this.d.env.t.textCut.replace("{n}", this.number(QUESTION_MAX_CHARS)));
  }

  syncSendButton() {
    const t = this.d.env.t;
    const btn = this.sendBtn;
    const busy = this.d.chat.answering;
    btn.innerHTML = busy ? I.stop : I.send;
    const off = !busy && !this.input.value.trim() && !this.pending.length;
    // Turned off while it has the focus (Stop pressed, the answer ended, a question sent from it): a disabled button
    // would drop the focus to the page, so it stays focusable, marked unavailable, until the focus moves on.
    const keep = off && this.sendFocused;
    btn.disabled = off && !keep;
    if (keep) btn.setAttribute("aria-disabled", "true");
    else btn.removeAttribute("aria-disabled");
    label(btn, busy ? t.stop : t.send);
  }

  /**
   * The focus to the input box after an action elsewhere in the panel, without scrolling: in an inline chat taller than
   * the window, scrolling would move the page away from what the visitor is reading (typing brings the box into view).
   */
  focus() {
    this.input.focus({ preventScroll: true });
  }

  /** A question that went nowhere: back in the box, unless the visitor typed something else. */
  restore(text: string) {
    if (this.input.value) return;
    this.input.value = text;
    this.onInput();
  }

  /** A message the person did not get: back in the box. */
  putBack(text: string) {
    this.input.value = text;
    this.onInput();
  }

  /**
   * Dictation with the browser's speech recognition: the words appear in the
   * input as they are recognized and are sent only when the user sends them.
   */
  private toggleVoice() {
    if (this.recognition) {
      this.recognition.stop();
      return;
    }
    const Ctor = speechRecognition();
    if (!Ctor) return;
    const rec = new Ctor();
    rec.lang = this.d.locale() ?? navigator.language;
    rec.interimResults = true;
    rec.continuous = false;
    const before = this.input.value.trim();
    rec.onresult = (e) => {
      let heard = "";
      for (let i = 0; i < e.results.length; i++) heard += e.results[i]![0]!.transcript;
      this.input.value = before ? `${before} ${heard.trim()}` : heard.trim();
      this.onInput();
    };
    const done = () => {
      if (this.recognition !== rec) return;
      this.recognition = null;
      this.micBtn.classList.remove("ga-mic-on");
      this.micBtn.setAttribute("aria-pressed", "false");
      this.d.labels();
      if (this.d.isOpen()) this.input.focus();
    };
    rec.onend = done;
    rec.onerror = (e) => {
      // Microphone permission refused or no speech service: hide the button for this page.
      if (e.error === "not-allowed" || e.error === "service-not-allowed") this.micBtn.hidden = true;
      done();
    };
    this.recognition = rec;
    this.micBtn.classList.add("ga-mic-on");
    this.micBtn.setAttribute("aria-pressed", "true");
    this.d.labels();
    try {
      rec.start();
    } catch {
      done();
    }
  }

  private submit() {
    const { chat, env } = this.d;
    this.recognition?.stop();
    const images = chat.human.mode === "assistant" ? this.pending : [];
    const text = this.input.value.trim() || (images.some((p) => !p.image) ? env.t.fileQuestion : images.length ? env.t.imageQuestion : "");
    if (!text || chat.answering || chat.sendWaiting) return;
    this.input.value = "";
    this.pending = [];
    this.renderTray();
    this.onInput();
    this.d.clearBanner();
    void chat.send(text, false, images);
  }

  // ---------------------------------------------------------------- images and files
  private canAttach(): boolean {
    const f = this.d.env.cfg?.features;
    return !!(f?.attachments || f?.files) && !this.filesOff && this.d.chat.human.mode === "assistant" && this.d.nav.view === "chat";
  }

  /**
   * Files the server did not take: back in the tray, each with its reason, and the question back in the box
   * (unless it was the default one sent with files alone). `off`: this chat takes no files at all.
   */
  filesBack(files: PendingFile[], text: string, off: boolean) {
    const t = this.d.env.t;
    if (text !== t.fileQuestion && text !== t.imageQuestion) this.restore(text);
    if (off) {
      this.filesOff = true;
      for (const p of files) this.revoke(p);
      this.d.banner(t.filesUnavailable);
    } else {
      const back = [...files, ...this.pending];
      for (const p of back.slice(ATTACHMENTS_PER_MESSAGE)) this.revoke(p);
      this.pending = back.slice(0, ATTACHMENTS_PER_MESSAGE);
    }
    this.renderTray();
    this.syncAttach();
    this.syncSendButton();
  }

  syncAttach() {
    const f = this.d.env.cfg?.features;
    const t = this.d.env.t;
    this.attachBtn.hidden = !this.canAttach();
    this.fileInput.accept = [...(f?.attachments ? ATTACHMENT_IMAGE_TYPES : []), ...(f?.files ? [...ATTACHMENT_FILE_TYPES, ...ATTACHMENT_FILE_EXTENSIONS] : [])].join(",");
    // Named by what this widget accepts: images only when the model can see them.
    label(this.attachBtn, f?.attachments && f.files ? t.attachAny : f?.files ? t.attachDocument : t.attachImage);
    this.attachHint.textContent = this.attachHintText();
    this.attachHint.hidden = !this.pending.length;
    if (this.attachBtn.hidden && this.pending.length && this.d.chat.human.mode !== "assistant") this.clearPending();
  }

  /** "Accepted formats: PDF, DOCX…. Maximum size per file: 10 MB." for this widget's settings. */
  private attachHintText(): string {
    const { cfg, lang, t } = this.d.env;
    const f = cfg?.features;
    const types = [
      ...(f?.attachments ? ["PNG", "JPEG", "GIF", "WebP"] : []),
      ...(f?.files ? ATTACHMENT_FILE_EXTENSIONS.filter((x) => x !== ".markdown").map((x) => x.slice(1).toUpperCase()) : []),
    ];
    if (!types.length) return "";
    // Images are resized here before sending, so only files have a size limit.
    const mb = `${new Intl.NumberFormat(lang, { maximumFractionDigits: 1 }).format(ATTACHMENT_FILE_MAX_BYTES / 1024 / 1024)} MB`;
    const size = f?.files ? ` ${t.attachLimit.replace("{size}", mb)}` : "";
    return `${t.attachTypes.replace("{types}", types.join(", "))}${size}`;
  }

  private async addFiles(files: Blob[]) {
    const t = this.d.env.t;
    const f = this.d.env.cfg?.features;
    for (const file of files) {
      if (this.pending.length >= ATTACHMENTS_PER_MESSAGE) {
        this.d.banner((f?.files ? t.tooManyFiles : t.tooManyImages).replace("{n}", String(ATTACHMENTS_PER_MESSAGE)));
        break;
      }
      const name = (file as File).name || "";
      if (f?.attachments && file.type.startsWith("image/")) {
        const blob = await prepareImage(file).catch(() => null);
        if (blob) {
          this.pending.push({ blob, name: name || "image", url: URL.createObjectURL(blob), image: true });
          continue;
        }
      } else if (f?.files && isReadableFile(file)) {
        if (file.size > ATTACHMENT_FILE_MAX_BYTES) this.d.banner(t.fileTooLarge);
        else this.pending.push({ blob: file, name: name || "file", url: null, image: false });
        continue;
      }
      this.d.banner(f?.files ? `${t.fileUnsupported} ${this.attachHintText()}` : t.imageUnsupported);
    }
    this.renderTray();
    this.syncSendButton();
    this.input.focus();
  }

  /** A picture's address freed, unless a question on screen (one not sent) still shows it. */
  private revoke(p: { url?: string | null }) {
    if (p.url && !this.d.chat.messages.some((m) => m.images?.some((i) => i.url === p.url))) URL.revokeObjectURL(p.url);
  }

  /** The pictures of a question removed unsent, freed unless `files` (sent now) or the tray still use them. */
  free(m: ViewMessage, files: PendingFile[]) {
    for (const i of m.images ?? []) if (![...files, ...this.pending].some((p) => p.url === i.url)) this.revoke(i);
  }

  clearPending() {
    for (const p of this.pending) this.revoke(p);
    this.pending = [];
    this.renderTray();
    this.syncSendButton();
  }

  private renderTray() {
    const t = this.d.env.t;
    this.tray.replaceChildren(
      ...this.pending.map((p) => {
        const what = p.image ? t.removeImage : t.removeFile;
        const remove = h("button", { class: "ga-tray-x", type: "button", html: I.x, "aria-label": `${what}: ${p.name}`, title: what });
        remove.addEventListener("click", () => {
          this.revoke(p);
          this.pending = this.pending.filter((x) => x !== p);
          this.renderTray();
          this.syncSendButton();
          this.input.focus();
        });
        const bad = p.error ? " ga-tray-bad" : "";
        if (p.image) return h("div", { class: `ga-tray-item${bad}`, title: p.error }, h("img", { src: p.url!, alt: p.name }), remove);
        return h("div", { class: `ga-tray-item ga-tray-file${bad}`, title: p.error }, fileLabel(p.name, p.blob.size), remove);
      }),
    );
    // Why the server did not take a file, under the tray.
    const errors = this.pending.filter((p) => p.error);
    if (errors.length) this.tray.appendChild(h("div", { class: "ga-tray-error", role: "alert" }, ...errors.map((p) => h("p", { text: `${p.name}: ${p.error}` }))));
    this.tray.hidden = !this.pending.length;
    this.attachHint.hidden = !this.pending.length || !this.attachHint.textContent;
  }
}
