/**
 * Whether a visitor's message asks to talk to a person, for answers written without a language
 * model (which cannot call the handoff tool). Conservative: a short message with a request to
 * talk next to a word for a person ("I want to speak to an operator"), or only the word for a
 * person on a help desk ("operator please"). Word lists per language; Chinese, Japanese and Korean
 * by pattern, since they do not separate words. A message that does nothing else (onlyAsksForPerson)
 * is handed over before any search or model call.
 */

const set = (...lists: string[]) => new Set(lists.join(" ").split(/\s+/).filter(Boolean));

/** Verbs of talking or writing to someone. */
const TALK = set(
  "talk speak chat write",
  "parlare parlo passare passami passarmi scrivere",
  "hablar hablo comunicarme pasar pasarme escribir",
  "parler joindre écrire",
  "sprechen reden verbinden schreiben",
  "falar conversar escrever",
  "vorbesc vorbi vorbească discut discuta scriu",
  "rozmawiać rozmawiac porozmawiać porozmawiac mówić połączyć polaczyc napisać",
  "flas flasë fol bisedoj shkruaj",
  "makausap kausapin kausap usap",
  "поговорить говорить связаться соедините соединить переключите позовите написать",
  "поговорити говорити зв'язатися з'єднайте з'єднати покличте написати",
  "التحدث أتحدث اتحدث التكلم أتكلم اتكلم أكلم اكلم التواصل أتواصل اتواصل",
);

/** Verbs that ask for a person only after "mi" ("mi passa un operatore?", not "passa l'operatore ecologico"). */
const TALK_AFTER_MI = set("passa passi");

/** Words for a person, after a verb of talking. */
const PERSON = set(
  "human person agent operator representative someone somebody staff advisor adviser",
  "operatore operatrice persona umano addetto addetta qualcuno impiegato impiegata consulente",
  "humano agente operador operadora alguien asesor asesora",
  "personne humain opérateur opératrice conseiller conseillère quelqu",
  "mensch menschen mitarbeiter mitarbeiterin berater beraterin jemandem ansprechpartner",
  "pessoa atendente alguém",
  "persoană persoana cineva om operatorul angajat consultant reprezentant funcționar functionar",
  "człowiekiem czlowiekiem konsultant konsultantem osobą osoba kimś kims pracownikiem operatorem doradcą doradca",
  "personi njeri njeriun dikë dike punonjës punonjes operatorin nëpunës nepunes",
  "tao ahente empleyado kawani tauhan",
  "оператором оператор человеком человек живым сотрудником специалистом консультантом менеджером кем",
  "людиною людина працівником співробітником консультантом спеціалістом кимось",
  "موظف بموظف شخص بشخص إنسان انسان بإنسان بانسان بشري مندوب ممثل مسؤول أحد احد",
);

/** Verb-last word orders ("mit einem Menschen sprechen", "с оператором поговорить"): these may come before it. */
const PERSON_BEFORE = set(
  "mensch menschen mitarbeiter mitarbeiterin berater beraterin jemandem ansprechpartner",
  "оператором человеком сотрудником специалистом консультантом людиною працівником співробітником",
);

/** Talking about someone is not asking for them ("talk about people", "parlare di qualcuno"). */
const ABOUT = set("about of di del della de du des sobre über despre për о об про عن tungkol");

/** Words for a person on a help desk, enough on their own. */
const DESK = set(
  "human operator representative operatore operatrice umano humano operador operadora atendente humain opérateur opératrice conseiller mensch mitarbeiter",
  "konsultant оператор оператора",
);

/** Words that may go with DESK in a message that only asks for a person. */
const FILLER = set(
  "a an the please real live human now agent",
  "un una uno per favore vero vera umano subito agente",
  "por favor real ahora",
  "s il vous plaît plait vrai réel maintenant",
  "bitte einen einem einer echten echter jetzt",
  "um uma pessoa agora",
  "vă va rog acum proszę prosze teraz пожалуйста будь ласка живой живий po",
);

/** A negation shortly before the verb, in the same clause ("I don't want to talk to a human"); "no" only right before it. */
const NOT = set("not don dont doesn didn never non nicht nie kein keine pas jamais não nunca nu nuk mos hindi ayaw не ні нет لا لن لم");

/** Words that start a new clause: a negation before them does not reach the request ("non funziona e vorrei parlare..."). */
const CLAUSE = set("and but so then e ed ma però quindi poi y pero entonces et mais donc puis und aber dann mas então și dar iar ale więc dhe por at pero і але и но و");

/** Chinese requests for a human agent ("人工" alone would also match "人工智能", artificial intelligence). */
const ZH = /转人工|接人工|找人工|要人工|人工客服|人工服务|人工坐席|真人客服|[跟和与找]真人/;

/** Japanese and Korean: a word for staff with a verb of talking or connecting, unless declined. */
const JA = /(?:オペレーター|担当者|担当の(?:人|方)|スタッフ|係の(?:人|方)|人間|有人|誰か|だれか)(?:さん)?(?:と|に|へ)?(?:話|はな|相談|つな|繋|代わ|かわ|お願い)/;
const JA_NOT = /たくない|しないで|必要(?:は)?ない|不要/;
const KO = /(?:상담원|상담사|담당자|직원)(?:과|와|이랑|랑|하고|에게|한테|을|를)?\s*(?:연결|통화|이야기|대화|얘기)/;
const KO_NOT = /싶지 않|필요 없|안 해도/;

/** Lowercase, one apostrophe, Arabic without its vowel marks. */
const lower = (message: string) => message.toLowerCase().replace(/[’ʼ]/g, "'").replace(/[ً-ٰٟ]/g, "");

/** Words and punctuation of a lowercased message, and its words split at apostrophes ("qu'un", "l'operatore"). */
function wordsOf(clean: string) {
  const words = clean.match(/[\p{L}']+|[,.;:!?¿¡()\n]/gu)?.map((w) => w.replace(/^'+|'+$/g, "")).filter(Boolean) ?? [];
  // Ukrainian keeps its apostrophe inside words.
  const parts = words.flatMap((w) => (/\p{Script=Cyrillic}/u.test(w) ? [w] : w.split("'"))).filter(Boolean);
  return { words, parts, wordParts: parts.filter((w) => /\p{L}/u.test(w)) };
}

export function asksForPerson(text: string): boolean {
  const message = text.trim();
  if (!message || message.length > 200) return false;
  if (ZH.test(message)) return message.length <= 40 && !message.includes("人工智能");
  if (JA.test(message)) return message.length <= 60 && !JA_NOT.test(message);
  if (KO.test(message)) return message.length <= 60 && !KO_NOT.test(message);
  const { words, parts, wordParts } = wordsOf(lower(message));
  if (!wordParts.length || words.filter((w) => /\p{L}/u.test(w)).length > 20) return false;
  if (wordParts.length <= 5 && wordParts.some((w) => DESK.has(w)) && wordParts.every((w) => DESK.has(w) || FILLER.has(w) || w.length === 1)) return true;
  // Clauses end at punctuation and at words that join clauses (not right after a negation: "nu e nevoie").
  const clauses: string[][] = [[]];
  for (const w of parts) {
    const clause = clauses.at(-1)!;
    if (!/\p{L}/u.test(w) || (CLAUSE.has(w) && !NOT.has(clause.at(-1) ?? ""))) clauses.push([]);
    else clause.push(w);
  }
  return clauses.some(asksInClause);
}

function asksInClause(parts: string[]): boolean {
  for (let v = 0; v < parts.length; v++) {
    const verb = parts[v]!;
    if (!TALK.has(verb) && !(TALK_AFTER_MI.has(verb) && parts[v - 1] === "mi")) continue;
    const before = parts.slice(Math.max(0, v - 4), v);
    if (before.some((w) => NOT.has(w)) || before.slice(-2).includes("no") || ABOUT.has(parts[v + 1] ?? "")) continue;
    if (parts.slice(v + 1, v + 6).some((w) => PERSON.has(w))) return true;
    if (before.some((w) => PERSON_BEFORE.has(w))) return true;
  }
  return false;
}

/**
 * Words that may stand next to the request in a message that does nothing else ("vorrei parlare con una persona
 * dell'ufficio", "can I speak with someone, please?"): wanting and being able to, yes, greetings and thanks, articles
 * and prepositions, the office or team asked for. Only in languages the server has texts for; no negations and no
 * question words ("when", "how"), which ask something else.
 */
const ASKING = set(
  "vorrei voglio volevo desidero devo dovrei ho bisogno posso potrei può puo puoi potete potreste potrebbe possibile è e c ci mi si sì",
  "con il lo la l i gli le al all alla allo ad del dell della dello dei degli delle dal dall dalla di da voi vostri vostro",
  "ufficio sportello comune servizio essere umana reale adesso ora grazie gentilmente cortesia piacere buongiorno buonasera salve ciao scusi scusate scusa",
  "i d m want would like need can could may let me to with from of your it is possible someone being member office team right yes ok okay",
  "hi hello hey good morning afternoon evening thanks thank you pls plz",
  "quiero quisiera querría querria necesito puedo podría podria me gustaría gustaria sí con del de la el oficina ser es posible ahora",
  "hola buenos buenas días dias tardes noches gracias",
  "je j voudrais veux souhaite souhaiterais aimerais peux pourrais puis est ce que oui avec à au de la le l du service possible bonjour bonsoir salut merci",
  "ich möchte moechte will würde wuerde gerne gern kann könnte koennte darf ja mit ein hallo guten tag morgen abend danke",
  "eu quero queria gostaria preciso posso poderia sim de com é possível possivel olá ola oi bom boa dia tarde noite obrigado obrigada",
);

/** Every word a message that only asks for a person may hold. */
const REQUEST = new Set([...TALK, ...TALK_AFTER_MI, ...PERSON, ...PERSON_BEFORE, ...DESK, ...FILLER, ...ASKING]);

/** What a Chinese request may hold besides the request (I want, please, help me, hello, thanks): no negation, no topic. */
const ZH_REST = /^[我要想请帮给一下吧呢啊呀哦嗯你您好谢麻烦可以能吗的转接找人工客服务真跟和与说话聊沟通联系直马上现在立刻快点坐席\s,，.。!！?？、~～…]*$/u;
/** What a Japanese request may hold besides the request: "excuse me" before it, "I would like to", "please" after it. */
const JA_REST =
  /^(?:すみません|すいません|あの|こんにちは)?[、,。.\s]*(?:が|を)?(?:し(?:たい(?:です)?|てください|て下さい|てほしい(?:です)?|てもらえますか|ていただけますか)|させて(?:ください|下さい|もらえますか|いただけますか)|せますか|せませんか|いで(?:ください|下さい|ほしい(?:です)?|もらえますか|いただけますか)|げて(?:ください|下さい)|って(?:ください|下さい|もらえますか)|します|いします|いたします)?[。.!！?？\s]*$/u;

/**
 * Whether a message does nothing but ask for a person ("vorrei parlare con un operatore", "operatore per favore",
 * "转人工"), so that it can be handed over without asking a model: a request (asksForPerson) whose other words are only
 * those of asking, greeting and thanking (ASKING), in a language the server has texts for. A question, a topic, a
 * complaint, a number, a negation or any word not in these lists may need an answer too: false.
 */
export function onlyAsksForPerson(text: string): boolean {
  if (!asksForPerson(text)) return false;
  const message = text.trim();
  if (ZH.test(message)) return ZH_REST.test(message.replace(new RegExp(ZH.source, "gu"), ""));
  if (JA.test(message)) return JA_REST.test(message.replace(new RegExp(JA.source, "gu"), ""));
  if (KO.test(message)) return false;
  const clean = lower(message);
  // Digits, symbols, brackets (a masked "[email]"), emoji: something more than the request.
  if (/[^\p{L}\s',.;:!?¿¡()\-–—…"«»“”]/u.test(clean)) return false;
  return wordsOf(clean).wordParts.every((w) => REQUEST.has(w));
}
