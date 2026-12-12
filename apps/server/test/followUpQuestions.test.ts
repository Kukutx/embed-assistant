import { describe, expect, it } from "vitest";
import { ModelRegistry } from "../src/models/registry.js";
import type { ChatChunk, ChatModel, ChatRequest, SourcePassage } from "../src/models/types.js";
import { isQuestionLine, plainFollowUp, suggestFollowUps } from "../src/runs/assist.js";

/** A helper model that answers every call with the same text, and counts the calls. */
class Helper implements ChatModel {
  readonly id = "helper";
  readonly provider = "anthropic";
  readonly model = "helper";
  calls = 0;
  constructor(public text: string) {}
  available() {
    return true;
  }
  async *stream(_req: ChatRequest): AsyncIterable<ChatChunk> {
    this.calls++;
    yield { type: "text", text: this.text };
    yield { type: "usage", inputTokens: 1, outputTokens: 1 };
  }
}

function registry(text: string): { models: ModelRegistry; helper: Helper } {
  const models = new ModelRegistry({ deployments: [{ id: "extractive", provider: "builtin-extractive" }], aliases: { fast: ["extractive"] } });
  const helper = new Helper(text);
  models.register(helper, ["fast"]);
  return { models, helper };
}

const passage: SourcePassage = { index: 1, documentId: "d1", title: "Biblioteca comunale", url: null, heading: null, content: "La biblioteca apre alle 9." };

// Lines a helper model gave instead of questions: notes on why it had nothing to suggest, and keywords.
const notQuestions = [
  "Since there are no documentation topics listed and the visitor has said they have no further questions, no useful follow-up exists.",
  "Since the documentation topics list is empty, there are no answerable follow-up questions to suggest.",
  "Output nothing, since the visitor's message is off-topic and no documentation topics are listed to base a follow-up on.",
  "orari estivi della biblioteca 2024",
  "come posso iscrivermi alla biblioteca comunale",
  "come si partecipa alla selezione per bibliotecario",
];

describe("follow-up questions: only questions are kept", () => {
  it("drops notes about having nothing to suggest, and keyword lines", () => {
    for (const line of notQuestions) {
      expect(isQuestionLine(line, "Orari della biblioteca?")).toBe(false);
      expect(isQuestionLine(line, "我没问题了")).toBe(false);
    }
    expect(isQuestionLine("none", "Orari?")).toBe(false);
    expect(isQuestionLine("N/A", "Orari?")).toBe(false);
  });

  it("keeps a question in each writing's own way of asking", () => {
    const asked = "Quando apre?";
    for (const line of [
      "Come posso iscrivermi alla biblioteca?",
      "¿Cuánto cuesta el pasaporte?",
      "身份证怎么办理？",
      "办理身份证需要预约吗",
      "パスポートはどこで申請できますか",
      "パスポートはどこで申請できますか。",
      "هل أحتاج إلى موعد؟",
      "Πόσο κοστίζει το διαβατήριο;",
      "Πόσο κοστίζει το διαβατήριο\u037e",
      "Որտե՞ղ կարող եմ դիմել անձնագրի համար",
      "ፓስፖርት ስንት ያስከፍላል፧",
      "Is it open on Sunday‽",
      "«Quanto costa la tessera?»",
      "Quanto costa (per i residenti)?)",
    ])
      expect(isQuestionLine(line, asked), line).toBe(true);
  });

  it("keeps a Thai, Lao, Khmer or Burmese line only when the visitor asked in that script", () => {
    const thai = "ต้องนัดหมายล่วงหน้าไหม";
    expect(isQuestionLine(thai, "ทำบัตรประชาชนได้ที่ไหน")).toBe(true);
    expect(isQuestionLine(thai, "Where do I get an identity card?")).toBe(false);
    expect(isQuestionLine("ຕ້ອງນັດລ່ວງໜ້າບໍ່", "ເຮັດບັດປະຈຳຕົວໄດ້ຢູ່ໃສ")).toBe(true);
    expect(isQuestionLine("តើត្រូវណាត់ជួបជាមុនទេ", "ធ្វើអត្តសញ្ញាណប័ណ្ណនៅឯណា")).toBe(true);
    expect(isQuestionLine("ကြိုတင်ချိန်းဆိုရန်လိုပါသလား", "မှတ်ပုံတင်ဘယ်မှာလုပ်ရမလဲ")).toBe(true);
    // A note in English under a Thai question is still not a question, also with a Thai or Lao word in it.
    expect(isQuestionLine(notQuestions[0]!, "ทำบัตรประชาชนได้ที่ไหน")).toBe(false);
    expect(isQuestionLine("There are no follow-up questions about บัตรประชาชน in the documentation topics.", "ทำบัตรประชาชนได้ที่ไหน")).toBe(false);
    expect(isQuestionLine("บัตรประชาชน has no useful follow-up", "ทำบัตรประชาชนได้ที่ไหน")).toBe(false);
    expect(isQuestionLine("No useful follow-up exists for ບັດປະຈຳຕົວ.", "ເຮັດບັດປະຈຳຕົວໄດ້ຢູ່ໃສ")).toBe(false);
    // A line that ends like a heading or a statement is not one either.
    expect(isQuestionLine("นี่คือคำถามที่คุณอาจสนใจ:", "ทำบัตรประชาชนได้ที่ไหน")).toBe(false);
    expect(isQuestionLine("ต้องนัดหมายล่วงหน้า.", "ทำบัตรประชาชนได้ที่ไหน")).toBe(false);
    // The line ends in the script: a question may name an office or a document in Latin letters.
    expect(isQuestionLine("ต้องใช้ PDF หรือ JPG ไหม", "ทำบัตรประชาชนได้ที่ไหน")).toBe(true);
    expect(isQuestionLine("ต้องใช้ Codice Fiscale ไหม", "ทำบัตรประชาชนได้ที่ไหน")).toBe(true);
    expect(isQuestionLine("ขอ Permesso di soggiorno ได้ที่ไหน", "ทำบัตรประชาชนได้ที่ไหน")).toBe(true);
    expect(isQuestionLine("ขอ Carta d'identità elettronica ได้ที่ไหน", "ทำบัตรประชาชนได้ที่ไหน")).toBe(true);
    expect(isQuestionLine("ຕ້ອງມີ Codice Fiscale ບໍ່", "ເຮັດບັດປະຈຳຕົວໄດ້ຢູ່ໃສ")).toBe(true);
    expect(isQuestionLine("Permesso di soggiorno ဘယ်မှာရနိုင်လဲ", "မှတ်ပုံတင်ဘယ်မှာလုပ်ရမလဲ")).toBe(true);
    // A note that ends with a word in one of these scripts cannot be told from a question here: it still passes.
    expect(isQuestionLine("ไม่มีคำถามติดตามที่เป็นประโยชน์", "ทำบัตรประชาชนได้ที่ไหน")).toBe(true);
  });

  it("takes a semicolon as a question mark in Greek only", () => {
    expect(isQuestionLine("orari della biblioteca;", "Orari?")).toBe(false);
    expect(isQuestionLine("orari della biblioteca\u037e", "Orari?")).toBe(false);
  });
});

describe("follow-up questions: the line as the visitor reads it", () => {
  // As models write them: list marks, bold or italics, quotes or brackets of each language, invisible characters.
  const shown: [string, string][] = [
    ["**Quanto costa la tessera?**", "Quanto costa la tessera?"],
    ["1. **Serve una foto?**", "Serve una foto?"],
    ["* __Serve la residenza?__", "Serve la residenza?"],
    ["*Posso prenotare online?*", "Posso prenotare online?"],
    ["_Posso delegare qualcuno?_", "Posso delegare qualcuno?"],
    ["„Wie viel kostet der Ausweis?“", "Wie viel kostet der Ausweis?"],
    ["‚Brauche ich einen Termin?‘", "Brauche ich einen Termin?"],
    ["「予約は必要ですか？」", "予約は必要ですか？"],
    ["『予約は必要ですか』", "予約は必要ですか"],
    ["（需要预约吗？）", "需要预约吗？"],
    ["‹ Combien ça coûte ? ›", "Combien ça coûte ?"],
    ["需要预约吗。", "需要预约吗。"],
    ["האם צריך לקבוע תור?\u200f", "האם צריך לקבוע תור?"],
    ["Quanto costa?\u200b", "Quanto costa?"],
    ["Quanto costa❓", "Quanto costa❓"],
    ["Quanto costa❓\ufe0f", "Quanto costa❓"],
    ["Serve davvero⁇", "Serve davvero⁇"],
    ["1.Quanto costa la tessera?", "Quanto costa la tessera?"],
    ["-Quanto costa la tessera?", "Quanto costa la tessera?"],
    ["“**Quanto costa la tessera?**”", "Quanto costa la tessera?"],
    ["***Quanto costa la tessera?***", "Quanto costa la tessera?"],
  ];

  it("keeps each, without the marks around it", () => {
    for (const [line, plain] of shown) {
      expect(isQuestionLine(line, "Quando apre?"), line).toBe(true);
      expect(plainFollowUp(line), line).toBe(plain);
      expect(isQuestionLine(plainFollowUp(line), "Quando apre?"), plain).toBe(true);
    }
  });

  it("takes a list mark only when a space follows it", () => {
    expect(plainFollowUp("3.000 euro bastano?")).toBe("3.000 euro bastano?");
    expect(plainFollowUp("- 3.000 euro bastano?")).toBe("3.000 euro bastano?");
    expect(plainFollowUp("2) Serve una foto?")).toBe("Serve una foto?");
    expect(plainFollowUp("• Serve una foto?")).toBe("Serve una foto?");
  });

  it("keeps the joiners Persian and Sinhala spelling needs", () => {
    for (const line of [
      "آیا می\u200cتوانم آنلاین وقت بگیرم؟",
      "مدارک لازم برای گذرنامه\u200cها چیست؟",
      "ශ්\u200dරී ලංකා ගමන් බලපත්\u200dරය ලබා ගන්නේ කොහෙන්ද?",
    ]) {
      expect(plainFollowUp(line)).toBe(line);
      expect(isQuestionLine(line, "Quando apre?"), line).toBe(true);
    }
    expect(plainFollowUp("آیا می\u200cتوانم آنلاین وقت بگیرم؟\u200f")).toBe("آیا می\u200cتوانم آنلاین وقت بگیرم؟");
  });

  it("removes a stray quote, and keeps quotes that belong to the question", () => {
    for (const line of ['"Quanto costa la tessera?', 'Quanto costa la tessera?"', "“Quanto costa la tessera?", "Quanto costa la tessera?”", '"Quanto costa la tessera?”', '“Quanto costa la tessera?"'])
      expect(plainFollowUp(line), line).toBe("Quanto costa la tessera?");
    expect(plainFollowUp("'Quanto costa l'abbonamento?")).toBe("Quanto costa l'abbonamento?");
    expect(plainFollowUp("Quanto costa l'abbonamento?'")).toBe("Quanto costa l'abbonamento?");
    for (const line of ['«"SPID" come si attiva?»', '**"SPID" come si attiva?**', '"SPID" come si attiva?'])
      expect(plainFollowUp(line), line).toBe('"SPID" come si attiva?');
    expect(plainFollowUp("“SPID”: come si attiva?")).toBe("“SPID”: come si attiva?");
    expect(plainFollowUp("'SPID' come si attiva?")).toBe("'SPID' come si attiva?");
    expect(plainFollowUp('Cosa significa "ISEE"?')).toBe('Cosa significa "ISEE"?');
    expect(plainFollowUp('Cosa vuol dire "ISEE?"')).toBe('Cosa vuol dire "ISEE?"');
    expect(plainFollowUp("Cosa vuol dire “ISEE?”")).toBe("Cosa vuol dire “ISEE?”");
  });

  it("leaves brackets that do not wrap the whole question", () => {
    expect(plainFollowUp("(Facoltativo) serve la foto? (tessera)")).toBe("(Facoltativo) serve la foto? (tessera)");
    expect(plainFollowUp("«Carta» o «passaporto»?")).toBe("«Carta» o «passaporto»?");
  });
});

describe("follow-up questions: the helper call", () => {
  it("asks no model after an answer without passages", async () => {
    const { models, helper } = registry("Come posso iscrivermi?");
    expect(await suggestFollowUps(models, { alias: "fast", question: "我没问题了", answer: "好的，祝你愉快！", sources: [] })).toEqual([]);
    expect(helper.calls).toBe(0);
  });

  it("keeps up to three of the questions the model gave, without numbering or quotes", async () => {
    const { models, helper } = registry(
      ["Here are some follow-up questions:", "1. Quali sono gli orari estivi?", "- \"Come mi iscrivo?\"", "orari estivi della biblioteca 2024", "Serve un documento?", "Posso prenotare online?"].join("\n"),
    );
    const got = await suggestFollowUps(models, { alias: "fast", question: "Quando apre la biblioteca?", answer: "Apre alle 9.", sources: [passage] });
    expect(got).toEqual(["Quali sono gli orari estivi?", "Come mi iscrivo?", "Serve un documento?"]);
    expect(helper.calls).toBe(1);
  });

  it("gives none when the model only explains why it has none", async () => {
    const { models } = registry(notQuestions[1]!);
    expect(await suggestFollowUps(models, { alias: "fast", question: "Quando apre la biblioteca?", answer: "Apre alle 9.", sources: [passage] })).toEqual([]);
  });
});
