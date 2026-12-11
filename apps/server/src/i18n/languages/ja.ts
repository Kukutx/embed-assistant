/** Japanese: see types.ts. */
import type { ServerLanguage } from "./types.js";

export default {
  name: "日本語",
  englishName: "Japanese",
  address: { default: "formal" },
  messages: {
    extractiveIntro: "ドキュメントで見つかった内容は次のとおりです：",
    extractiveNothing:
      "参照できるドキュメントには、この件に関する情報が見つかりませんでした。質問の言い方を変えてお試しいただくか、担当窓口にお問い合わせください。",
    refusal: "申し訳ありませんが、このご依頼にはお応えできません。",
    failed: {
      model_error: "AI サービスは一時的に利用できません。しばらくしてからもう一度お試しください。",
      timeout: "回答に時間がかかりすぎました。もう一度お試しください。",
      internal_error: "回答中に問題が発生しました。もう一度お試しください。",
      executor_lost: "回答が中断されました。もう一度お試しください。",
    },
    paused: "アシスタントは現在一時停止中です。後でもう一度お試しください。",
    handoff: "お問い合わせを担当者に引き継ぎました。できるだけ早くご連絡いたします。",
    handoffOriginal: "お問い合わせを担当者に転送しました。以下は担当者からのメッセージ（原文）です：",
    guardrailRefusal: "申し訳ありませんが、その件についてはお手伝いできません。ほかにお役に立てることはありますか？",
    guardrailSupport:
      "つらい状況にいらっしゃるようです。一人で抱え込む必要はありません。信頼できる人に話してください。危険な状況にある場合は、地域の相談窓口や緊急通報番号に連絡してください。",
    draftPlaceholder: "[要確認：配達日]",
    draftNeedsModel: "下書きを作成するには言語モデルが必要です。「AI モデル」で接続してください（またはサーバーの設定で）。",
    draftNoVisitor: "訪問者はまだ何も書いていません。",
    draftNothingNew: "チームの最後の返信以降、訪問者は何も書いていません。",
    draftFailed: "モデルから下書きが返されませんでした。もう一度お試しいただくか、「AI モデル」でモデルを確認してください。",
    teamName: "サポート担当",
    quotesModeNotice: "アシスタントは要約を書かずに、情報源の該当箇所をそのまま引用して回答します。",
    handoffCard: {
      question: "担当者と話しますか？",
      line: "リクエストは窓口の担当者に届きます。",
      yes: "はい、担当者と話す",
      no: "いいえ、アシスタントを続ける",
      cancel: "リクエストを取り消す",
      busy: "ただいま担当者が全員対応中です。このままアシスタントにご質問いただけます。",
    },
    handoffUnavailable: "現在、対応できる担当者がいません。",
    nextAvailable: "担当者は{when}に対応を再開します。",
    availableUntil: "担当者は{time}まで対応しています。",
    handoffRecorded: "お問い合わせを担当者に引き継ぎました。現在対応できる担当者がいないため、{when}にこちらで返信いたします。",
    when: {
      at: { today: "本日{time}", tomorrow: "明日{time}", weekday: "{weekday}{time}", date: "{date}（{weekday}）{time}" },
      from: { today: "本日{time}以降", tomorrow: "明日{time}以降", weekday: "{weekday}{time}以降", date: "{date}（{weekday}）{time}以降" },
    },
    answersOnlyIn: "{languages}でのみ回答します。",
    languageInList: "{language}",
    officialIn: "{language}の正式な文面：{refs}",
  },
  newAssistant: {
    greeting: "こんにちは。ご用件をお聞かせください。",
    disclaimer: "AI アシスタントと会話しています。誤りを含む場合がありますので、重要な情報はご確認ください。",
  },
  seed: {
    assistantName: "アシスタント",
    greeting: "こんにちは。この製品について何でも質問してください。",
    suggestions: ["アシスタントをサイトに埋め込むには？", "サインインしたユーザーはどのように扱われますか？", "どの AI モデルに対応していますか？"],
    disclaimer: "AI の回答には誤りが含まれる場合があります。重要な情報はご確認ください。",
  },
} satisfies ServerLanguage;
