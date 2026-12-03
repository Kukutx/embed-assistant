// ------------------------------------------------------------------ visitors waiting for a person
// Their number in the tab title and on the Inbox menu item, for whoever can read conversations; and,
// when turned on in this browser, a sound and a browser notification for each new one. Open tabs share
// one check: the last answer is kept in localStorage, and a tab asks the server only when it is old.
import { allowed, me } from "./auth.js";
import { titleCount } from "./brand.js";
import { plural, tx } from "./i18n.js";
import { api, fmtNumber, h, srOnly } from "./ui.js";

/** How often to check while the tab is in view, and while it is hidden (only with alerts on). */
const EVERY = 25_000;
const HIDDEN_EVERY = 60_000;
/** A new request is announced only against a recent answer (not the one from yesterday's visit). */
const RECENT = 5 * 60_000;
/** Requests counted at most (pages of 200); more shows as "1000+". */
const MOST = 1000;
const SETTINGS = "embed-assistant-admin-inbox-alerts";
const sharedKey = () => `embed-assistant-admin-waiting:${me?.tenantId ?? ""}`;

let timer = null;
let started = false;
let audio = null;

const watching = () => !!me && allowed("conversations:read");
const hidden = () => document.visibilityState === "hidden";

/** Sound and notification, as chosen in this browser (both off at first). */
export function alertSettings() {
  try {
    return { sound: false, notify: false, ...JSON.parse(localStorage.getItem(SETTINGS) ?? "{}") };
  } catch {
    return { sound: false, notify: false };
  }
}
export function saveAlertSettings(changes) {
  try {
    localStorage.setItem(SETTINGS, JSON.stringify({ ...alertSettings(), ...changes }));
  } catch {}
}

function readShared() {
  try {
    return JSON.parse(localStorage.getItem(sharedKey()) ?? "null");
  } catch {
    return null;
  }
}
function writeShared(state) {
  try {
    localStorage.setItem(sharedKey(), JSON.stringify(state));
  } catch {}
}

/** The count in the tab title and on the Inbox menu item; nothing when nobody waits. */
function show(state) {
  const n = watching() && state ? state.ids.length : 0;
  const text = n ? `${fmtNumber(n)}${state.more ? "+" : ""}` : "";
  titleCount(text);
  const item = document.querySelector('.nav [data-view="inbox"]');
  if (!item) return;
  item.querySelector(".nav-count")?.remove();
  if (n) item.append(h("span", { class: "nav-count" }, h("span", { "aria-hidden": "true", text }), srOnly(plural(n, tx("{0} visitor waiting", text), tx("{0} visitors waiting", text)))));
}

/** A short two-note chime, made in the browser (no sound file). */
export function chime() {
  try {
    audio ??= new AudioContext();
    if (audio.state === "suspended") audio.resume().catch(() => {});
    const t = audio.currentTime + 0.02;
    for (const [freq, at] of [[880, 0], [660, 0.2]]) {
      const osc = audio.createOscillator();
      const gain = audio.createGain();
      osc.frequency.value = freq;
      gain.gain.setValueAtTime(0.0001, t + at);
      gain.gain.exponentialRampToValueAtTime(0.25, t + at + 0.02);
      gain.gain.exponentialRampToValueAtTime(0.0001, t + at + 0.18);
      osc.connect(gain).connect(audio.destination);
      osc.start(t + at);
      osc.stop(t + at + 0.2);
    }
  } catch {}
}

function announceNew(ids) {
  const s = alertSettings();
  if (s.sound) chime();
  if (s.notify && "Notification" in window && Notification.permission === "granted") {
    try {
      // No visitor text: notifications can show on a locked or shared screen.
      const n = new Notification(plural(ids.length, tx("A visitor is waiting for a person"), tx("{0} visitors are waiting for a person", fmtNumber(ids.length))), {
        body: tx("Open the Inbox to answer."),
        tag: "embed-assistant-waiting",
      });
      n.onclick = () => {
        window.focus();
        location.hash = `#/inbox?tab=waiting&c=${encodeURIComponent(ids[0])}`;
        n.close();
      };
    } catch {}
  }
}

let running = null;
/** One check at a time: focus and visibility often arrive together. */
const check = (force = false) => (running ??= runCheck(force).finally(() => (running = null)));

/** Asks the server when the shared answer is old (or `force`), shows the count, announces new requests. */
async function runCheck(force) {
  clearTimeout(timer);
  timer = null;
  if (!watching()) return show(null);
  const s = alertSettings();
  // A hidden tab waits for its next visit, unless someone asked to be told meanwhile.
  if (hidden() && !s.sound && !s.notify) return;
  const before = readShared();
  if (!force && before && Date.now() - before.at < EVERY - 3000) show(before);
  else {
    try {
      const ids = [];
      let cursor = null;
      // Page after page in the server's stable order, so every waiting request is counted once.
      do {
        const r = await api("GET", `/conversations?handoff=waiting&sort=waiting_oldest&limit=200${cursor ? `&cursor=${encodeURIComponent(cursor)}` : ""}`);
        ids.push(...r.items.map((c) => c.id));
        cursor = r.nextCursor;
      } while (cursor && ids.length < MOST);
      if (!watching()) return show(null);
      // Read again: another tab may have answered meanwhile, and told about the same requests.
      const prev = readShared();
      const known = new Set(prev?.ids ?? []);
      const fresh = prev && Date.now() - prev.at < RECENT ? ids.filter((id) => !known.has(id)) : [];
      const state = { at: Date.now(), ids, more: !!cursor };
      writeShared(state);
      show(state);
      if (fresh.length) announceNew(fresh);
    } catch {
      // Tried again at the next check.
    }
  }
  // A little random, so tabs opened together do not ask together.
  timer = setTimeout(() => check(), (hidden() ? HIDDEN_EVERY : EVERY) + Math.random() * 5000);
}

/** Starts (or, after the menu was drawn again, shows again) the count. Safe to call many times. */
export function watchWaiting() {
  if (!started) {
    started = true;
    document.addEventListener("visibilitychange", () => !hidden() && check());
    window.addEventListener("focus", () => check());
    // Another tab asked: show its answer here too.
    window.addEventListener("storage", (e) => e.key === sharedKey() && watching() && show(readShared()));
    // Browsers play sound only after a click or a key in the page: get ready at the first one.
    const unlock = () => {
      if (!alertSettings().sound) return;
      audio ??= new AudioContext();
      if (audio.state === "suspended") audio.resume().catch(() => {});
    };
    window.addEventListener("pointerdown", unlock, true);
    window.addEventListener("keydown", unlock, true);
  }
  const known = readShared();
  show(known && Date.now() - known.at < RECENT ? known : null);
  check();
}

/** Asks again now, such as after taking over or resolving a request. */
export const checkWaitingNow = () => watching() && check(true);

/** Signed out: no count and no checks. */
export function stopWaiting() {
  clearTimeout(timer);
  timer = null;
  titleCount("");
}
