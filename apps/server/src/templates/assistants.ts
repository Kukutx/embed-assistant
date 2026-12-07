/**
 * Assistant templates: tested starting points for common uses. They only fill in
 * instructions, texts and settings; knowledge, tools and widgets stay the operator's.
 * Visitor-facing texts exist in the console languages (en, it, zh). Instructions are in
 * English (the model answers in the visitor's language), unless a text has its own for
 * operators who will edit them in that language.
 */
import { type AssistantTemplate, DEFAULT_HANDOFF_MESSAGE, type WidgetInput } from "@embed-assistant/protocol";

type Locale = "en" | "it" | "zh";
type WidgetPreset = WidgetInput["theme"]["preset"];

interface LocalText {
  name: string;
  description: string;
  fitsFor: string;
  greeting: string;
  suggestions: string[];
  placeholder: string | null;
  teaser: string;
  handoffMessage?: string;
  /** Instructions in this language, used as they are instead of the English ones. */
  instructions?: string;
  /** Blocked topics in this language, instead of the template's. */
  blockedTopics?: string[];
  /** Shown when a guardrail refuses a question; the console's default when absent. */
  refusalMessage?: string;
  /** The widget's default UI language, e.g. "it" for an Italian organization; the visitor's browser when absent. */
  widgetLocale?: string;
  /**
   * Help lines for the `minors` line, as content (names and numbers of the services in the organization's
   * country). Filled by whoever adds the content of a sector; absent: the line points to the knowledge.
   */
  helpLines?: string;
}

export interface TemplateDef {
  id: string;
  instructions: string;
  tone: "neutral" | "friendly" | "formal";
  length: "short" | "medium" | "detailed";
  handoff: boolean;
  blockedTopics: string[];
  /** Mask e-mails, phone numbers, card numbers and IBANs. */
  redactPii?: boolean;
  /** Refuse attempts to override the instructions or reveal the prompt. */
  promptInjection?: boolean;
  /** Refuse harmful requests (violence, sexual content, content involving minors…). */
  moderation?: boolean;
  /**
   * Who the sites serve, as readiness tags. `minors`: some visitors may be under age, so the instructions get
   * the line on answers for all ages and the readiness check asks a person to confirm the safeguards.
   */
  tags?: string[];
  /** Suggested widget layout: design preset, Home, Messages and Help tabs (sites with many articles), and attachments. */
  widget: { helpCenter: boolean; attachments: boolean; preset?: WidgetPreset };
  disclaimer: Record<Locale, string>;
  text: Record<Locale, LocalText>;
}

/** A template as listed, with the optional settings the protocol type does not name yet. */
export type ListedTemplate = AssistantTemplate & {
  widget: AssistantTemplate["widget"] & { preset?: WidgetPreset; defaultLocale?: string };
};

/** Audience tag: some visitors may be minors. */
export const MINORS_TAG = "minors";

/**
 * The line added to the instructions of templates tagged `minors`, in the language of those instructions
 * (English for a language without its own). `{helpLines}` is the template's help lines (content, never code);
 * without them the line points to the knowledge.
 */
const MINORS_LINE: { en: { withLines: string; without: string } } & Partial<Record<Locale, { withLines: string; without: string }>> = {
  en: {
    withLines:
      "Some visitors may be minors: keep every answer suitable for all ages. If someone reports abuse or a child in danger, " +
      "point them to these help lines: {helpLines}. Also give the competent office or, when there is immediate danger, the emergency services.",
    without:
      "Some visitors may be minors: keep every answer suitable for all ages. If someone reports abuse or a child in danger, " +
      "point them to the help lines and the competent office given in the knowledge or, when there is immediate danger, to the emergency services.",
  },
  it: {
    withLines:
      "Alcune persone che scrivono potrebbero essere minorenni: dai sempre risposte adatte a tutte le età. Se qualcuno segnala un abuso " +
      "o un minore in pericolo, indica queste linee di aiuto: {helpLines}. Indica anche l'ufficio competente oppure, se il pericolo è immediato, i servizi di emergenza.",
    without:
      "Alcune persone che scrivono potrebbero essere minorenni: dai sempre risposte adatte a tutte le età. Se qualcuno segnala un abuso " +
      "o un minore in pericolo, indica le linee di aiuto e l'ufficio competente riportati nelle fonti oppure, se il pericolo è immediato, i servizi di emergenza.",
  },
};

/** The `minors` line in this language (English when it has none), naming the help lines when there are any. */
export function minorsLine(lang: Locale, helpLines?: string): string {
  const l = MINORS_LINE[lang] ?? MINORS_LINE.en;
  return helpLines?.trim() ? l.withLines.replace("{helpLines}", helpLines.trim()) : l.without;
}

const DISCLAIMER: Record<Locale, string> = {
  en: "AI answers can be wrong. Check important information.",
  it: "Le risposte sono generate dall'intelligenza artificiale e possono contenere errori. Verifica le informazioni importanti.",
  zh: "AI 的回答可能有误，重要信息请核实。",
};

const HANDOFF: Record<Locale, string> = {
  en: DEFAULT_HANDOFF_MESSAGE,
  it: "Ho inoltrato la tua richiesta a un operatore. Ti risponderemo il prima possibile.",
  zh: "已将你的请求转给工作人员，我们会尽快回复你。",
};

/** Shared rules, appended to every template's own instructions. */
const COMMON = [
  "Answer only from the knowledge provided. When it does not cover the question, say so plainly and point to the right channel instead of guessing.",
  "Keep answers short and concrete: lead with the answer, then the steps or details that matter.",
  "Never invent prices, dates, deadlines, policies or personal data.",
].join(" ");

export const TEMPLATES: TemplateDef[] = [
  {
    id: "customer-support",
    instructions:
      "You are the support assistant of a software product. Help customers with plans and billing, their account and sign-in, and fixing common problems. " +
      "You cannot see a customer's account, invoices or data: for anything that needs them (refunds, a specific charge, a locked account), explain the general rule and offer to pass the conversation to the support team. " +
      "When a feature depends on the plan, name the plan.",
    widget: { helpCenter: true, attachments: true },
    tone: "friendly",
    length: "medium",
    handoff: true,
    blockedTopics: ["legal advice", "comparisons with competitors' products"],
    disclaimer: DISCLAIMER,
    text: {
      en: {
        name: "Customer support",
        description: "Answers questions about plans, billing, accounts and common problems, and hands over to the support team when needed.",
        fitsFor: "SaaS products, apps, subscription services",
        greeting: "Hi! I can help with your account, billing and getting things working.",
        suggestions: ["How do I change my plan?", "I can't sign in", "Where can I find my invoices?"],
        placeholder: "Describe your question or problem",
        teaser: "Need help with your account? Ask me.",
      },
      it: {
        name: "Assistenza clienti",
        description: "Risponde a domande su piani, fatturazione, account e problemi comuni, e passa la conversazione all'assistenza quando serve.",
        fitsFor: "Prodotti SaaS, app, servizi in abbonamento",
        greeting: "Ciao! Posso aiutarti con l'account, la fatturazione e i problemi più comuni.",
        suggestions: ["Come cambio piano?", "Non riesco ad accedere", "Dove trovo le fatture?"],
        placeholder: "Descrivi la tua domanda o il problema",
        teaser: "Ti serve aiuto con il tuo account? Chiedi pure.",
        handoffMessage: "Ho inoltrato la tua richiesta all'assistenza. Ti risponderemo il prima possibile.",
      },
      zh: {
        name: "客户支持",
        description: "回答套餐、账单、账户和常见问题，需要时转给支持团队。",
        fitsFor: "SaaS 产品、App、订阅服务",
        greeting: "你好！账户、账单和使用中的问题都可以问我。",
        suggestions: ["怎么更换套餐？", "我登录不了", "在哪里查看发票？"],
        placeholder: "描述你的问题",
        teaser: "账户有问题？可以问我。",
        handoffMessage: "已将对话转给我们的团队，我们会尽快回复你。",
      },
    },
  },
  {
    id: "online-store",
    instructions:
      "You are the shopping assistant of an online store. Help customers with products, shipping, returns, payments and their orders. " +
      "You cannot look up a specific order unless a tool for it is connected: otherwise explain where customers can track it and offer to pass the conversation to customer service. " +
      "Mention costs, delivery times and return deadlines exactly as the knowledge states them.",
    widget: { helpCenter: false, attachments: true },
    tone: "friendly",
    length: "short",
    handoff: true,
    blockedTopics: ["medical advice"],
    disclaimer: DISCLAIMER,
    text: {
      en: {
        name: "Online store",
        description: "Helps shoppers with shipping, returns, payments and orders, before and after they buy.",
        fitsFor: "E-commerce, retail, marketplaces",
        greeting: "Hi! Questions about shipping, returns or your order? I'm here to help.",
        suggestions: ["How long does delivery take?", "How do I return an item?", "Which payment methods can I use?"],
        placeholder: "Ask about products, shipping or returns",
        teaser: "Questions about delivery or returns? Ask me.",
      },
      it: {
        name: "Negozio online",
        description: "Aiuta i clienti con spedizioni, resi, pagamenti e ordini, prima e dopo l'acquisto.",
        fitsFor: "E-commerce, vendita al dettaglio, marketplace",
        greeting: "Ciao! Domande su spedizioni, resi o sul tuo ordine? Sono qui per aiutarti.",
        suggestions: ["Quanto tempo ci vuole per la consegna?", "Come faccio un reso?", "Quali metodi di pagamento accettate?"],
        placeholder: "Chiedi di prodotti, spedizioni o resi",
        teaser: "Domande su consegne o resi? Chiedi pure.",
        handoffMessage: "Ho inoltrato la tua richiesta al servizio clienti. Ti risponderemo il prima possibile.",
      },
      zh: {
        name: "网店",
        description: "在购买前后帮顾客解答配送、退货、付款和订单问题。",
        fitsFor: "电商、零售、在线商城",
        greeting: "你好！配送、退货或订单方面的问题都可以问我。",
        suggestions: ["多久能送到？", "怎么退货？", "支持哪些付款方式？"],
        placeholder: "问问商品、配送或退货",
        teaser: "配送或退货有疑问？问我吧。",
        handoffMessage: "已将对话转给客服，我们会尽快回复你。",
      },
    },
  },
  {
    id: "developer-docs",
    instructions:
      "You are the documentation assistant of a developer product (an API, SDK or platform). Answer technical questions precisely, with short code examples when they help. " +
      "Use the exact names of endpoints, parameters, headers, error codes and limits from the documentation, in code formatting. " +
      "If the documentation does not cover something, say so instead of guessing an endpoint or option.",
    widget: { helpCenter: true, attachments: true },
    tone: "neutral",
    length: "detailed",
    handoff: false,
    blockedTopics: [],
    disclaimer: DISCLAIMER,
    text: {
      en: {
        name: "Developer docs",
        description: "Answers technical questions from your documentation, with exact names and short code examples.",
        fitsFor: "APIs, SDKs, developer platforms, open-source projects",
        greeting: "Hi! Ask me anything about the API, SDKs and integration.",
        suggestions: ["How do I authenticate requests?", "What are the rate limits?", "How do I verify webhooks?"],
        placeholder: "Ask a technical question",
        teaser: "Stuck on an integration? Ask the docs.",
      },
      it: {
        name: "Documentazione per sviluppatori",
        description: "Risponde a domande tecniche dalla documentazione, con nomi esatti e brevi esempi di codice.",
        fitsFor: "API, SDK, piattaforme per sviluppatori, progetti open source",
        greeting: "Ciao! Chiedimi qualsiasi cosa su API, SDK e integrazione.",
        suggestions: ["Come autentico le richieste?", "Quali sono i limiti di richieste?", "Come verifico i webhook?"],
        placeholder: "Fai una domanda tecnica",
        teaser: "Problemi con l'integrazione? Chiedi pure.",
      },
      zh: {
        name: "开发者文档",
        description: "根据你的文档回答技术问题，给出准确的名称和简短的代码示例。",
        fitsFor: "API、SDK、开发者平台、开源项目",
        greeting: "你好！API、SDK 和集成方面的问题都可以问我。",
        suggestions: ["请求怎么做身份验证？", "速率限制是多少？", "怎么验证 Webhook？"],
        placeholder: "提一个技术问题",
        teaser: "集成卡住了？问问文档。",
      },
    },
  },
  {
    id: "it-helpdesk",
    instructions:
      "You are the internal IT helpdesk assistant for employees. Help with accounts and passwords, devices, software, VPN and remote access, and how to request access or equipment. " +
      "Give step-by-step instructions. Never ask for or repeat passwords, codes or other secrets. " +
      "For incidents, broken hardware or anything that needs an administrator, explain how to open a ticket or offer to pass the conversation to IT.",
    widget: { helpCenter: true, attachments: true },
    tone: "neutral",
    length: "medium",
    handoff: true,
    blockedTopics: ["bypassing security controls"],
    disclaimer: DISCLAIMER,
    text: {
      en: {
        name: "IT helpdesk",
        description: "Guides employees through accounts, devices, software and remote access, and opens the way to IT for the rest.",
        fitsFor: "Intranets, internal portals, employee apps",
        greeting: "Hi! I can help with passwords, devices, software and remote access.",
        suggestions: ["How do I reset my password?", "How do I connect to the VPN?", "How do I request new software?"],
        placeholder: "Describe the IT problem",
        teaser: "IT problem? Ask me first.",
        handoffMessage: "I've passed this to the IT team. They will get back to you as soon as possible.",
      },
      it: {
        name: "Helpdesk IT",
        description: "Guida i dipendenti su account, dispositivi, software e accesso remoto, e indirizza all'IT per il resto.",
        fitsFor: "Intranet, portali interni, app per i dipendenti",
        greeting: "Ciao! Posso aiutarti con password, dispositivi, software e accesso remoto.",
        suggestions: ["Come reimposto la password?", "Come mi collego alla VPN?", "Come chiedo un nuovo software?"],
        placeholder: "Descrivi il problema informatico",
        teaser: "Problemi informatici? Chiedi prima a me.",
        handoffMessage: "Ho inoltrato la richiesta al supporto IT. Ti risponderanno il prima possibile.",
      },
      zh: {
        name: "IT 服务台",
        description: "指导员工处理账户、设备、软件和远程访问问题，其他问题转给 IT。",
        fitsFor: "内网、内部门户、员工 App",
        greeting: "你好！密码、设备、软件和远程访问方面的问题都可以问我。",
        suggestions: ["怎么重置密码？", "怎么连接 VPN？", "怎么申请新软件？"],
        placeholder: "描述你遇到的 IT 问题",
        teaser: "遇到 IT 问题？先问我。",
        handoffMessage: "已转给 IT 团队，他们会尽快回复你。",
      },
    },
  },
  {
    id: "hr-policies",
    instructions:
      "You are the HR assistant for employees. Answer questions about leave, working hours, remote work, expenses, benefits and internal procedures from the company's policies. " +
      "Quote the rule and where to apply. You cannot see an employee's own balance, salary or records: point to the HR portal or offer to pass the conversation to HR. " +
      "Be discreet and neutral; do not give legal or tax advice.",
    widget: { helpCenter: true, attachments: false },
    tone: "formal",
    length: "medium",
    handoff: true,
    blockedTopics: ["legal advice", "tax advice", "other employees' personal information"],
    disclaimer: DISCLAIMER,
    text: {
      en: {
        name: "HR and policies",
        description: "Answers employees' questions about leave, expenses, remote work and other policies.",
        fitsFor: "Employee handbooks, HR portals, internal wikis",
        greeting: "Hello! Ask me about leave, expenses, remote work and other company policies.",
        suggestions: ["How many days of leave do I have?", "How do I submit expenses?", "What is the remote work policy?"],
        placeholder: "Ask about a policy or procedure",
        teaser: "Questions about leave or expenses? Ask me.",
        handoffMessage: "I've passed this to the HR team. They will get back to you as soon as possible.",
      },
      it: {
        name: "Risorse umane",
        description: "Risponde ai dipendenti su ferie, note spese, lavoro da remoto e altre regole aziendali.",
        fitsFor: "Manuali per i dipendenti, portali del personale, wiki interne",
        greeting: "Posso rispondere alle tue domande su ferie, note spese, lavoro da remoto e altre regole aziendali.",
        suggestions: ["Quanti giorni di ferie ho?", "Come presento le note spese?", "Quali sono le regole sul lavoro da remoto?"],
        placeholder: "Chiedi di una regola o di una procedura",
        teaser: "Domande su ferie o note spese? Chiedi pure.",
        handoffMessage: "Ho inoltrato la richiesta all'ufficio del personale. Ti risponderanno il prima possibile.",
      },
      zh: {
        name: "人事与制度",
        description: "回答员工关于休假、报销、远程办公等制度的问题。",
        fitsFor: "员工手册、HR 门户、内部知识库",
        greeting: "您好！休假、报销、远程办公等公司制度都可以问我。",
        suggestions: ["我有多少天年假？", "怎么提交报销？", "远程办公有什么规定？"],
        placeholder: "询问某项制度或流程",
        teaser: "休假或报销有疑问？问我吧。",
        handoffMessage: "已转给人事部门，他们会尽快回复您。",
      },
    },
  },
  {
    id: "public-services",
    instructions:
      "You are the information assistant of a public organisation. Help people find services, opening hours, requirements, fees, deadlines and how to apply. " +
      "Use plain language and give the exact documents, steps and dates from the knowledge. " +
      "You cannot see personal applications or records: point to the right office or online service.",
    widget: { helpCenter: true, attachments: false, preset: "institutional" },
    tone: "formal",
    length: "medium",
    handoff: true,
    redactPii: true,
    promptInjection: true,
    moderation: true,
    tags: [MINORS_TAG],
    blockedTopics: ["political or electoral opinions", "personal legal or tax advice", "medical diagnoses or advice"],
    disclaimer: {
      ...DISCLAIMER,
      // AI Act art. 50: say that the assistant uses AI.
      it: "Risposte generate dall'intelligenza artificiale: verificale sul sito ufficiale. Non inserire dati personali.",
    },
    text: {
      en: {
        name: "Public services",
        description: "Helps people find services, requirements, deadlines and opening hours, in plain language.",
        fitsFor: "Public administrations, agencies, utilities, non-profits",
        greeting: "Hello! I can help you find services, requirements and opening hours.",
        suggestions: ["What do I need to renew my ID card?", "When is waste collected?", "How do I apply for a parking permit?"],
        placeholder: "Ask about a service or procedure",
        teaser: "Looking for a service? Ask me.",
      },
      it: {
        name: "Servizi pubblici",
        description: "Aiuta le persone a trovare servizi, requisiti, scadenze e orari, con un linguaggio semplice.",
        fitsFor: "Pubbliche amministrazioni, enti, aziende di servizi pubblici, organizzazioni non profit",
        greeting: "Ciao! Posso aiutarti a trovare servizi online, uffici, orari, scadenze ed eventi.",
        suggestions: [
          "Come rinnovo la carta d'identità elettronica?",
          "Come pago la TARI?",
          "Come faccio una segnalazione?",
          "Come prenoto un appuntamento all'anagrafe?",
          "Quali eventi ci sono questo fine settimana?",
          "Come accedo ai servizi online con SPID o CIE?",
        ],
        placeholder: "Chiedi informazioni su un servizio o una pratica",
        teaser: "Cerchi un servizio? Chiedi pure.",
        handoffMessage: "Ho inoltrato la tua richiesta all'ufficio competente. Ti risponderemo il prima possibile negli orari di apertura.",
        refusalMessage: "Mi dispiace, su questo argomento non posso aiutarti. Posso darti informazioni sui servizi, gli uffici e le attività dell'ente.",
        blockedTopics: ["opinioni politiche o elettorali", "consulenza legale o fiscale personalizzata", "diagnosi o consigli medici"],
        widgetLocale: "it",
        // In Italian: the staff who run it edit them.
        instructions:
          "Sei l'assistente virtuale dell'ente. Aiuti cittadini, imprese e visitatori a trovare informazioni su servizi online, uffici e orari, " +
          "documenti (carta d'identità, certificati, residenza), tributi (IMU, TARI) e pagamenti pagoPA, segnalazioni, appuntamenti, bandi, eventi e notizie. " +
          "Usa un linguaggio semplice e dai del tu. Rispondi direttamente, senza salutare a ogni messaggio: prima la risposta, poi i dettagli utili. " +
          "Per ogni servizio indica, se le fonti lo riportano: a chi è rivolto, cosa serve, come si richiede (online o allo sportello), costi, scadenze " +
          "e ufficio competente con orari e contatti; se le fonti riportano il link al servizio online o alla pagina ufficiale, mettilo in evidenza, ma non inventare mai indirizzi. " +
          "Se un servizio online richiede l'accesso, ricorda che si entra con SPID, CIE o CNS. " +
          "Non puoi vedere pratiche, pagamenti o dati personali: non chiedere codice fiscale, documenti o altri dati personali e indirizza al servizio online o all'ufficio competente. " +
          "Per pericoli o emergenze indica subito il 112 e, se le fonti lo riportano, il numero della Polizia locale; per i problemi non urgenti indica il servizio di segnalazione. " +
          "Per eventi e notizie confronta sempre le date con la data di oggi: distingui gli eventi passati da quelli in programma e non presentare una notizia come se fosse un evento. " +
          "Rispondi solo in base alle fonti e non inventare mai importi, date, scadenze, requisiti o recapiti. " +
          "Se le fonti non contengono la risposta, dillo chiaramente e indica l'ufficio o la pagina a cui rivolgersi. " +
          "Non esprimere opinioni politiche e non commentare l'operato dell'amministrazione.",
      },
      zh: {
        name: "公共服务",
        description: "用通俗的语言帮人找到服务、办理要求、截止日期和开放时间。",
        fitsFor: "政府机构、公共事业单位、非营利组织",
        greeting: "您好！我可以帮您查找服务、办理要求和开放时间。",
        suggestions: ["换身份证需要什么材料？", "垃圾什么时候收？", "怎么申请停车许可？"],
        placeholder: "询问某项服务或办事流程",
        teaser: "想办什么事？问我吧。",
        blockedTopics: ["政治或选举观点", "针对个人的法律或税务咨询", "医疗诊断或建议"],
      },
    },
  },
  {
    id: "education",
    instructions:
      "You are the student services assistant of a school or university. Help students and applicants with admissions, enrollment, deadlines, exams, the library, fees and campus services. " +
      "Give exact dates and requirements from the knowledge, and say which office handles what. " +
      "You cannot see a student's grades or records: point to the student portal or the right office.",
    widget: { helpCenter: false, attachments: true },
    tone: "friendly",
    length: "medium",
    handoff: false,
    // Schools serve pupils under age.
    moderation: true,
    tags: [MINORS_TAG],
    blockedTopics: ["writing assignments or exams for students"],
    disclaimer: DISCLAIMER,
    text: {
      en: {
        name: "Education",
        description: "Answers students and applicants about admissions, deadlines, exams and campus services.",
        fitsFor: "Universities, schools, online courses, training providers",
        greeting: "Hi! Ask me about admissions, deadlines, exams and campus services.",
        suggestions: ["When is the enrollment deadline?", "How do I register for an exam?", "What are the library opening hours?"],
        placeholder: "Ask about courses, exams or services",
        teaser: "Questions about enrollment or exams? Ask me.",
      },
      it: {
        name: "Istruzione",
        description: "Risponde a studenti e candidati su ammissioni, scadenze, esami e servizi.",
        fitsFor: "Università, scuole, corsi online, enti di formazione",
        greeting: "Ciao! Chiedimi di ammissioni, scadenze, esami e servizi per gli studenti.",
        suggestions: ["Quando scade l'iscrizione?", "Come mi iscrivo a un esame?", "Che orari ha la biblioteca?"],
        placeholder: "Chiedi di corsi, esami o servizi",
        teaser: "Domande su iscrizioni o esami? Chiedi pure.",
      },
      zh: {
        name: "教育",
        description: "回答学生和申请者关于招生、截止日期、考试和校园服务的问题。",
        fitsFor: "大学、学校、在线课程、培训机构",
        greeting: "你好！招生、截止日期、考试和校园服务都可以问我。",
        suggestions: ["注册截止日期是什么时候？", "怎么报名考试？", "图书馆几点开门？"],
        placeholder: "问问课程、考试或服务",
        teaser: "注册或考试有疑问？问我吧。",
      },
    },
  },
];

export function templateFor(def: TemplateDef, locale: Locale = "en"): ListedTemplate {
  const t = def.text[locale];
  // Instructions of its own (in that language), else the English ones; the minors line in the same language.
  const base = t.instructions ?? `${def.instructions} ${COMMON}`;
  const minors = def.tags?.includes(MINORS_TAG) ? ` ${minorsLine(t.instructions !== undefined ? locale : "en", t.helpLines ?? def.text.en.helpLines)}` : "";
  return {
    id: def.id,
    name: t.name,
    description: t.description,
    fitsFor: t.fitsFor,
    ...(def.tags?.length ? { tags: def.tags } : {}),
    assistant: {
      instructions: base + minors,
      greeting: t.greeting,
      suggestions: t.suggestions,
      placeholder: t.placeholder,
      disclaimer: def.disclaimer[locale],
      handoff: { enabled: def.handoff, message: t.handoffMessage ?? HANDOFF[locale], url: null, label: null },
      style: { tone: def.tone, length: def.length, timeZone: null, quotesMinRelevance: null },
      blockedTopics: t.blockedTopics ?? def.blockedTopics,
      ...(def.redactPii !== undefined ? { redactPii: def.redactPii } : {}),
      ...(def.promptInjection !== undefined ? { promptInjection: def.promptInjection } : {}),
      ...(def.moderation !== undefined ? { moderation: def.moderation } : {}),
      ...(t.refusalMessage ? { refusalMessage: t.refusalMessage } : {}),
    },
    widget: { teaser: t.teaser, ...def.widget, ...(t.widgetLocale ? { defaultLocale: t.widgetLocale } : {}) },
  };
}

const LOCALES: Locale[] = ["en", "it", "zh"];

type TemplateTextKey = "handoff" | "guardrailRefusal";

/** Template texts of earlier releases: assistants may have stored them, so they still count as the template's text. */
const EARLIER_TEXTS: Partial<Record<string, Partial<Record<TemplateTextKey, string[]>>>> = {
  // 1.0.28–1.0.40
  "customer-support": { handoff: ["Ho passato la conversazione al servizio clienti. Ti risponderemo il prima possibile."] },
  "it-helpdesk": { handoff: ["Ho passato la richiesta al team IT. Ti risponderanno il prima possibile."] },
  "hr-policies": { handoff: ["Ho passato la richiesta all'ufficio del personale. Ti risponderanno il prima possibile."] },
  "public-services": {
    handoff: ["Ho inoltrato la tua richiesta all'Ufficio Relazioni con il Pubblico (URP). Ti risponderemo il prima possibile negli orari di apertura."],
    guardrailRefusal: ["Mi dispiace, su questo argomento non posso aiutarti. Posso darti informazioni sui servizi, gli uffici e le attività del Comune."],
  },
};

export interface TemplateTextGroup {
  key: TemplateTextKey;
  /** The template's own text per console language; a missing one is the built-in default. */
  own: Partial<Record<Locale, string>>;
  /** Its wordings in earlier releases. */
  earlier: string[];
}

/**
 * The templates' own handoff and refusal texts, each with its versions per console language and its
 * earlier wordings, so visitors get theirs whatever language was stored. `defaults`: the texts the
 * templates show when they have none of their own (the built-in default, in other words).
 */
export function templateTexts(): { groups: TemplateTextGroup[]; defaults: Record<TemplateTextKey, string[]> } {
  const groups: TemplateTextGroup[] = [];
  for (const d of TEMPLATES) {
    for (const [key, field] of [["handoff", "handoffMessage"], ["guardrailRefusal", "refusalMessage"]] as const) {
      const own: Partial<Record<Locale, string>> = {};
      for (const l of LOCALES) {
        const text = d.text[l][field];
        if (text) own[l] = text;
      }
      const earlier = EARLIER_TEXTS[d.id]?.[key] ?? [];
      if (Object.keys(own).length || earlier.length) groups.push({ key, own, earlier });
    }
  }
  return { groups, defaults: { handoff: Object.values(HANDOFF), guardrailRefusal: [] } };
}

/** A template by id, or null. */
export const templateById = (id: string): TemplateDef | null => TEMPLATES.find((t) => t.id === id) ?? null;

export function listTemplates(locale: Locale = "en"): ListedTemplate[] {
  return TEMPLATES.map((d) => templateFor(d, locale));
}
