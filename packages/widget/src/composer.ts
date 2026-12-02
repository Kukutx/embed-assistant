/** The composer: the input box and its buttons, dictation, images and files, and the footer notice. */
import type { ChatController } from "./chat/controller.js";
import type { PendingFile } from "./chat/model.js";
import { I, fileLabel, h, label, link } from "./dom.js";
import { webUrl } from "./links.js";
import {
  ATTACHMENT_FILE_EXTENSIONS,
  ATTACHMENT_FILE_MAX_BYTES,
  ATTACHMENT_FILE_TYPES,
  ATTACHMENT_IMAGE_TYPES,
  ATTACHMENT_MAX_BYTES,
  ATTACHMENTS_PER_MESSAGE,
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
export interface ComposerDeps {
  env: Env;
  nav: Nav;
  chat: ChatController;
  /** Language for dictation: the page's choice, else the browser's. */
  locale: string | undefined;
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

  constructor(private readonly d: ComposerDeps) {
    const { chat } = d;
    const input = (this.input = h("textarea", { class: "ea-input", rows: "1", maxlength: "4000", dir: "auto" }));
    this.sendBtn = h("button", { class: "ea-send", type: "button", html: I.send, disabled: true });
    this.disclaimer = h("p", { class: "ea-disclaimer", id: "ea-notes" });
    this.notesBtn = h("button", { class: "ea-icon-btn ea-notes-btn", type: "button", html: I.info, hidden: true, "aria-expanded": "false", "aria-controls": "ea-notes" });
    this.micBtn = h("button", { class: "ea-icon-btn ea-mic", type: "button", html: I.mic, hidden: true, "aria-pressed": "false" });
    this.attachBtn = h("button", { class: "ea-icon-btn ea-attach", type: "button", html: I.plus, hidden: true, "aria-describedby": "ea-attach-hint" });
    this.attachHint = h("p", { class: "ea-attach-hint", id: "ea-attach-hint", hidden: true });
    this.fileInput = h("input", { type: "file", accept: ATTACHMENT_IMAGE_TYPES.join(","), multiple: true, hidden: true, tabindex: "-1" });
    this.tray = h("div", { class: "ea-tray", hidden: true });
    this.footer = h(
      "div",
      { class: "ea-footer" },
      this.tray,
      this.attachHint,
      h("div", { class: "ea-composer" }, this.attachBtn, this.fileInput, input, this.micBtn, this.notesBtn, this.sendBtn),
      this.disclaimer,
    );

    this.notesBtn.addEventListener("click", () => {
      const open = !this.disclaimer.classList.contains("ea-notes-open");
      this.disclaimer.classList.toggle("ea-notes-open", open);
      this.notesBtn.setAttribute("aria-expanded", String(open));
    });
    this.sendBtn.addEventListener("click", () => (chat.answering ? void chat.stop() : this.submit()));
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
      }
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
        panel.classList.add("ea-drop");
      }
    });
    panel.addEventListener("dragleave", (e) => {
      if (e.target === panel || !panel.contains(e.relatedTarget as Node | null)) panel.classList.remove("ea-drop");
    });
    panel.addEventListener("drop", (e) => {
      panel.classList.remove("ea-drop");
      if (!this.canAttach() || !e.dataTransfer?.files.length) return;
      e.preventDefault();
      void this.addFiles([...e.dataTransfer.files]);
    });
  }

  /** The widget's settings: footer notice, dictation, attachments. */
  configure() {
    this.renderDisclaimer();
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
    const text = cfg?.assistant.disclaimer ?? "";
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
    // Only the first name: a long placeholder would be cut or wrap.
    const person = human.mode === "human" && human.agentName ? human.agentName.trim().split(/\s+/)[0] : null;
    this.input.placeholder = this.recognition ? t.listening : person ? t.messagePerson.replace("{name}", person) : cfg?.assistant.placeholder || t.placeholder;
    this.input.setAttribute("aria-label", this.input.placeholder);
    this.onInput();
  }

  /** Grows the input with its text; an empty input stays one line whatever the placeholder. */
  private onInput() {
    this.input.style.height = "auto";
    this.input.style.height = this.input.value ? `${Math.min(this.input.scrollHeight, 150)}px` : "";
    this.syncSendButton();
  }

  syncSendButton() {
    const t = this.d.env.t;
    const busy = this.d.chat.answering;
    this.sendBtn.innerHTML = busy ? I.stop : I.send;
    this.sendBtn.disabled = !busy && !this.input.value.trim() && !this.pending.length;
    label(this.sendBtn, busy ? t.stop : t.send);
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
    rec.lang = this.d.locale ?? navigator.language;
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
      this.micBtn.classList.remove("ea-mic-on");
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
    this.micBtn.classList.add("ea-mic-on");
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
    return !!(f?.attachments || f?.files) && this.d.chat.human.mode === "assistant" && this.d.nav.view === "chat";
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

  clearPending() {
    for (const p of this.pending) if (p.url) URL.revokeObjectURL(p.url);
    this.pending = [];
    this.renderTray();
    this.syncSendButton();
  }

  private renderTray() {
    const t = this.d.env.t;
    this.tray.replaceChildren(
      ...this.pending.map((p) => {
        const what = p.image ? t.removeImage : t.removeFile;
        const remove = h("button", { class: "ea-tray-x", type: "button", html: I.x, "aria-label": `${what}: ${p.name}`, title: what });
        remove.addEventListener("click", () => {
          if (p.url) URL.revokeObjectURL(p.url);
          this.pending = this.pending.filter((x) => x !== p);
          this.renderTray();
          this.syncSendButton();
          this.input.focus();
        });
        if (p.image) return h("div", { class: "ea-tray-item" }, h("img", { src: p.url!, alt: p.name }), remove);
        return h("div", { class: "ea-tray-item ea-tray-file" }, fileLabel(p.name, p.blob.size), remove);
      }),
    );
    this.tray.hidden = !this.pending.length;
    this.attachHint.hidden = !this.pending.length || !this.attachHint.textContent;
  }
}
