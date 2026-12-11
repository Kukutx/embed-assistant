/** Chinese: see types.ts. */
import type { ServerLanguage } from "./types.js";

export default {
  name: "中文",
  englishName: "Chinese",
  address: { default: "informal" },
  messages: {
    extractiveIntro: "以下是我在文档中找到的内容：",
    extractiveNothing: "在我能查阅的文档中没有找到相关内容。请换一种方式提问，或联系客服团队。",
    refusal: "抱歉，我无法协助处理这个请求。",
    failed: {
      model_error: "AI 服务暂时不可用，请稍后再试。",
      timeout: "回答用时过长，请重试。",
      internal_error: "回答时出现问题，请重试。",
      executor_lost: "回答已中断，请重试。",
    },
    paused: "助手暂时停用，请稍后再试。",
    handoff: "已将你的请求转给人工客服，我们会尽快回复你。",
    handoffOriginal: "你的请求已转交给工作人员。以下是工作人员的留言（原文）：",
    guardrailRefusal: "抱歉，这个问题我无法协助。还有其他可以帮你的吗？",
    guardrailSupport: "你似乎正在经历一段艰难的时期。你不必独自面对：请联系你信任的人；如果你身处危险，请拨打当地的危机热线或急救电话。",
    draftPlaceholder: "[待核实：交付日期]",
    draftNeedsModel: "起草回复需要一个语言模型：请在“AI 模型”中连接一个（或在服务器配置中设置）。",
    draftNoVisitor: "访客还没有写任何内容。",
    draftNothingNew: "访客在团队上次回复后还没有写新内容。",
    draftFailed: "模型没有返回草稿。请重试，或在“AI 模型”中检查模型。",
    teamName: "人工客服",
    quotesModeNotice: "助手直接引用资料来源中的段落作答，不另写摘要。",
    handoffUnavailable: "目前没有工作人员在线。",
    nextAvailable: "工作人员将于{when}回来。",
    availableUntil: "工作人员在线至{time}。",
    handoffRecorded: "已将你的请求转给工作人员。目前没有人在线，工作人员将于{when}在这里回复你。",
    when: {
      at: { today: "今天{time}", tomorrow: "明天{time}", weekday: "{weekday}{time}", date: "{date}（{weekday}）{time}" },
      from: { today: "今天{time}起", tomorrow: "明天{time}起", weekday: "{weekday}{time}起", date: "{date}（{weekday}）{time}起" },
    },
    answersOnlyIn: "我只用{languages}回答。",
    languageInList: "{language}",
    officialIn: "{refs}的官方原文为{language}。",
  },
  newAssistant: {
    greeting: "你好！今天有什么可以帮你？",
    disclaimer: "你正在与 AI 助手对话，它可能会出错：请核实重要信息。",
  },
  seed: {
    assistantName: "助手",
    greeting: "你好！关于这个产品，有什么都可以问我。",
    suggestions: ["如何把助手嵌入网站？", "已登录用户如何使用？", "支持哪些 AI 模型？"],
    disclaimer: "AI 的回答可能有误，重要信息请核实。",
  },
} satisfies ServerLanguage;
