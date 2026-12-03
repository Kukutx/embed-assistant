import { describe, expect, it } from "vitest";
import { parseSse } from "../src/client.js";
import { stringsFor } from "../src/i18n.js";
import * as protocol from "@embed-assistant/protocol";
import { ATTACHMENT_FILE_MAX_BYTES, ATTACHMENT_FILE_TYPES, ATTACHMENT_IMAGE_TYPES, ATTACHMENT_MAX_BYTES, ATTACHMENTS_PER_MESSAGE } from "../src/shared.js";

describe("attachment limits", () => {
  it("match the server's", () => {
    expect(ATTACHMENT_IMAGE_TYPES).toEqual([...protocol.ATTACHMENT_IMAGE_TYPES]);
    expect(ATTACHMENT_FILE_TYPES).toEqual([...protocol.ATTACHMENT_FILE_TYPES]);
    expect(ATTACHMENT_MAX_BYTES).toBe(protocol.ATTACHMENT_MAX_BYTES);
    expect(ATTACHMENT_FILE_MAX_BYTES).toBe(protocol.ATTACHMENT_FILE_MAX_BYTES);
    expect(ATTACHMENTS_PER_MESSAGE).toBe(protocol.ATTACHMENTS_PER_MESSAGE);
  });
});

function streamOf(...parts: string[]): ReadableStream<Uint8Array> {
  const enc = new TextEncoder();
  return new ReadableStream({
    start(c) {
      for (const p of parts) c.enqueue(enc.encode(p));
      c.close();
    },
  });
}

describe("parseSse", () => {
  it("parses frames split across chunks, ignoring comments", async () => {
    const out = [];
    for await (const e of parseSse(streamOf(": keepalive\n\n", "event: message.delta\nda", "ta: {\"a\":1}\nid: 4\n\r\n", "data: x\ndata: y\n\n"))) out.push(e);
    expect(out).toEqual([
      { event: "message.delta", data: '{"a":1}', id: "4" },
      { event: "message", data: "x\ny", id: "4" },
    ]);
  });
});

describe("stringsFor", () => {
  it("picks the base language and falls back to English", () => {
    expect(stringsFor("zh-CN").lang).toBe("zh");
    expect(stringsFor(undefined, "it-IT").lang).toBe("it");
    expect(stringsFor("xx").lang).toBe("en");
  });
});

describe("texts in every language", () => {
  const LANGS = ["en", "zh", "it", "es", "fr", "de", "ja", "pt"];
  const marks = (s: string) => (s.match(/\{\w+\}/g) ?? []).sort().join();

  it("every language has every text, with the same placeholders as English", () => {
    const en = stringsFor("en").t as unknown as Record<string, string>;
    for (const lang of LANGS) {
      const { lang: got, t } = stringsFor(lang);
      expect(got).toBe(lang);
      const table = t as unknown as Record<string, string>;
      expect(Object.keys(table).sort()).toEqual(Object.keys(en).sort());
      for (const [k, v] of Object.entries(table)) {
        expect(typeof v === "string" && v.trim().length > 0, `${lang}.${k}`).toBe(true);
        expect(marks(v), `${lang}.${k}`).toBe(marks(en[k]!));
      }
    }
  });

  it("the texts added in 1.0.42 are translated, not copied from English", () => {
    const keys = ["stillWriting", "waitingPrevious", "fileUnavailable", "imageUnavailable", "fileEmpty", "fileUnreadable", "storageFull", "filesUnavailable", "reconnecting", "textCut", "disclaimerDefault", "quotesOnly", "personUnread", "handoffReleased", "handoffWaitLong", "aiAssistant"] as const;
    const en = stringsFor("en").t;
    for (const lang of LANGS.filter((l) => l !== "en")) {
      const t = stringsFor(lang).t;
      for (const k of keys) expect(t[k], `${lang}.${k}`).not.toBe(en[k]);
    }
  });

  it("the AI tag is a short abbreviation in every language", () => {
    for (const lang of LANGS) expect(stringsFor(lang).t.aiTag, lang).toMatch(/^\p{Lu}{2,3}$/u);
  });
});
