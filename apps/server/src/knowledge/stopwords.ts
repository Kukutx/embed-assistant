/**
 * Words of a question that carry no topic, per language: articles, prepositions, pronouns and
 * possessives, auxiliary and modal verbs, question words, greetings and fillers ("information").
 * Judging how well a passage fits a question (answers that only quote passages) leaves them out, so
 * "voglio iscrivere mio figlio alla mensa" counts "iscrivere", "figlio" and "mensa". All languages
 * apply to every question (its language is not known there): a word that is a topic in one of them
 * stays out of the lists ("son", "car", "mes", "may", "via", "ora", "tag"), unless it is one of the
 * TOPIC_HOMOGRAPHS below. Lowercase; a form without accents is left out too. Words of one letter
 * never count.
 */
export const STOP_WORDS: Readonly<Record<string, readonly string[]>> = {
  it: [
    "il", "lo", "la", "le", "gli", "un", "uno", "una",
    "di", "da", "in", "con", "su", "per", "tra", "fra",
    "del", "dello", "della", "dei", "degli", "delle", "dell", "al", "allo", "alla", "ai", "agli", "alle", "all",
    "dal", "dallo", "dalla", "dai", "dagli", "dalle", "dall", "nel", "nello", "nella", "nei", "negli", "nelle", "nell",
    "sul", "sullo", "sulla", "sui", "sugli", "sulle", "sull", "col", "coi",
    "io", "tu", "lui", "lei", "noi", "voi", "loro", "mi", "ti", "si", "ci", "vi", "ne", "me", "te", "se", "ce", "ve", "li",
    "mio", "mia", "miei", "mie", "tuo", "tua", "tuoi", "tue", "suo", "sua", "suoi", "sue",
    "nostro", "nostra", "nostri", "nostre", "vostro", "vostra", "vostri", "vostre",
    "questo", "questa", "questi", "queste", "quello", "quella", "quelli", "quelle", "quel", "quei", "quegli", "quest", "quell",
    "ed", "od", "ma", "che", "perché", "però", "quindi", "anche", "oppure", "né", "cioè",
    "come", "cosa", "chi", "quale", "quali", "qual", "quando", "dove", "quanto", "quanta", "quanti", "quante",
    "è", "sono", "sei", "siamo", "siete", "era", "erano", "essere", "ho", "hai", "ha", "abbiamo", "avete", "hanno", "avere",
    "posso", "puoi", "può", "possiamo", "potete", "possono", "potrei", "potrebbe",
    "devo", "devi", "deve", "dobbiamo", "dovete", "devono", "dovrei", "vorrei", "voglio", "vuoi", "vuole", "vogliamo", "volete", "vogliono",
    "fare", "faccio", "fai", "fa", "facciamo", "serve", "servono", "bisogna", "bisogno", "occorre", "sapere", "sai", "sapete", "dire",
    "ciao", "salve", "buongiorno", "buonasera", "grazie", "prego", "scusi", "scusate", "favore", "gentilmente", "cortesemente",
    "qualche", "qualcosa", "tutto", "tutti", "tutta", "tutte", "molto", "più", "già", "ancora", "solo", "non", "no", "sì", "ecco",
    "stesso", "stessa", "altro", "altra", "altri", "altre", "ogni", "info", "informazione", "informazioni",
  ],
  en: [
    "a", "an", "the", "and", "or", "but", "if", "then", "so", "as", "at", "by", "for", "from", "in", "into", "of", "on", "to",
    "with", "without", "about", "than", "too", "very", "also", "just", "only", "even", "here", "there", "now",
    "this", "that", "these", "those", "i", "me", "my", "mine", "you", "your", "yours", "we", "us", "our", "ours",
    "they", "them", "their", "he", "him", "his", "she", "her", "it", "its",
    "what", "which", "who", "whom", "whose", "when", "where", "why", "how",
    "is", "are", "was", "were", "be", "been", "am", "do", "does", "did", "have", "has", "had",
    "can", "could", "will", "would", "shall", "should", "might", "must", "need", "want", "like", "get", "make", "know", "tell", "find", "help",
    "please", "thanks", "thank", "hello", "hi", "hey", "any", "some", "all", "each", "every", "no", "not", "yes", "ok", "okay", "info", "information",
  ],
  es: [
    "el", "la", "los", "las", "lo", "un", "una", "unos", "unas", "de", "del", "al", "en", "con", "por", "para", "sin", "sobre", "entre", "hasta", "desde",
    "y", "ni", "pero", "que", "qué", "como", "cómo", "cuál", "cuáles", "cuándo", "cuando", "dónde", "donde", "quién", "quien", "quiénes",
    "cuánto", "cuánta", "cuántos", "cuántas", "porque",
    "es", "está", "están", "ser", "estar", "soy", "eres", "somos", "fue", "hay", "he", "has", "ha", "hemos", "han",
    "tengo", "tiene", "tienen", "puedo", "puede", "puedes", "podemos", "pueden", "podría", "quiero", "quiere", "quieres", "queremos", "quisiera",
    "necesito", "necesita", "debo", "debe", "deben", "hacer", "hago", "hace", "saber",
    "mi", "mis", "tu", "tus", "su", "sus", "nuestro", "nuestra", "nuestros", "nuestras", "me", "te", "se", "nos", "os", "le", "les",
    "yo", "tú", "usted", "ustedes", "él", "ella", "ellos", "ellas", "este", "esta", "estos", "estas", "ese", "esa", "esos", "esas",
    "aquí", "allí", "ahí", "muy", "también", "sólo", "ya", "no", "sí", "hola", "gracias", "buenos", "buenas", "favor", "algo", "información",
  ],
  fr: [
    "le", "la", "les", "un", "une", "des", "du", "de", "au", "aux", "en", "dans", "par", "pour", "sur", "sous", "avec", "sans", "chez", "entre",
    "et", "ou", "mais", "donc", "ni", "que", "qu", "qui", "quoi", "quel", "quelle", "quels", "quelles", "quand", "où", "comment", "combien", "pourquoi",
    "est", "sont", "être", "suis", "es", "sommes", "êtes", "été", "ai", "as", "avons", "avez", "ont", "avoir",
    "puis", "peux", "peut", "pouvons", "pouvez", "peuvent", "pourrais", "pourrait", "veux", "veut", "voulons", "voulez", "veulent", "voudrais",
    "dois", "doit", "devons", "devez", "faut", "faire", "fais", "fait", "savoir",
    "je", "tu", "il", "elle", "on", "nous", "vous", "ils", "elles", "me", "te", "se", "moi", "toi", "lui", "leur", "leurs",
    "mon", "ma", "ton", "ta", "tes", "sa", "ses", "notre", "nos", "votre", "vos", "ce", "cet", "cette", "ces", "ceci", "cela", "ça",
    "ici", "là", "très", "aussi", "seulement", "déjà", "encore", "ne", "pas", "plus", "non", "oui", "bonjour", "bonsoir", "merci", "svp", "plaît",
    "information", "informations",
  ],
  de: [
    "der", "die", "das", "den", "dem", "des", "ein", "eine", "einen", "einem", "einer", "eines", "und", "oder", "aber", "wenn", "dann", "als",
    "wie", "was", "wer", "wen", "wem", "wessen", "wo", "wann", "warum", "wieso", "weshalb", "welche", "welcher", "welches", "welchen", "woher", "wohin",
    "ist", "sind", "war", "waren", "bin", "bist", "sein", "seid", "habe", "hast", "hat", "haben", "hatte",
    "kann", "kannst", "können", "könnte", "könnten", "muss", "musst", "müssen", "soll", "sollte", "will", "willst", "wollen", "möchte", "möchten",
    "darf", "dürfen", "werden", "wird", "würde", "gibt", "geben", "wissen", "machen",
    "ich", "du", "er", "sie", "es", "wir", "ihr", "mich", "mir", "dich", "dir", "uns", "euch", "sich",
    "mein", "meine", "meinen", "meinem", "meiner", "dein", "deine", "seine", "ihre", "unser", "unsere", "euer", "eure",
    "zu", "zum", "zur", "im", "am", "an", "auf", "aus", "bei", "mit", "nach", "von", "vor", "für", "über", "unter", "durch", "ohne", "um", "bis", "seit",
    "nicht", "kein", "keine", "keinen", "ja", "nein", "auch", "nur", "noch", "schon", "sehr", "hier", "dort", "da", "jetzt",
    "bitte", "danke", "hallo", "guten", "info", "infos", "information", "informationen",
  ],
  pt: [
    "o", "os", "as", "um", "uma", "uns", "umas", "do", "da", "dos", "das", "em", "no", "na", "nos", "nas", "num", "numa", "ao", "aos", "à", "às",
    "pelo", "pela", "pelos", "pelas", "para", "com", "sem", "sobre", "entre", "até", "ou", "mas", "que", "quê", "como", "qual", "quais",
    "quando", "onde", "quem", "quanto", "quanta", "quantos", "quantas", "porque", "porquê",
    "é", "são", "está", "estão", "ser", "estar", "sou", "foi", "há", "tenho", "tem", "têm", "ter",
    "posso", "pode", "podem", "podemos", "poderia", "quero", "quer", "queremos", "queria", "gostaria", "preciso", "precisa", "devo", "deve",
    "fazer", "faço", "faz", "saber",
    "meu", "minha", "meus", "minhas", "teu", "tua", "seu", "sua", "seus", "suas", "nosso", "nossa", "me", "te", "se", "lhe", "lhes",
    "eu", "tu", "você", "vocês", "ele", "ela", "eles", "elas", "este", "esta", "estes", "estas", "esse", "essa", "esses", "essas", "isto", "isso",
    "aqui", "ali", "lá", "muito", "também", "só", "já", "não", "sim", "olá", "obrigado", "obrigada", "bom", "boa", "algum", "alguma",
    "informação", "informações",
  ],
};

/**
 * Stop words of one language above that carry the topic in another ("bin" and "war" are German for
 * "am" and "was", English for a waste bin and a war; "fare" is Italian for "do", English for a ticket
 * price). They are kept only when more of the question's other stop words belong to languages that
 * do not list them than to languages that do (words in lists of both kinds do not count), so it is
 * probably in another language: "Where can I get a bin?" and "Can you tell me the bus fare?" keep
 * them; "Ich bin umgezogen", "Cosa devo fare?" and, with no telling word, "fare passaporto online"
 * do not.
 */
export const TOPIC_HOMOGRAPHS: readonly string[] = ["bin", "hat", "war", "fare"];

/**
 * Chinese and Japanese, written without spaces: stop sequences and single stop characters are cut
 * out of a run of characters before it is split into character pairs ("我想给孩子报名" keeps
 * "给孩子报名"). Single characters only where they are almost never part of a word (not 在 of 在线,
 * 请 of 申请, 可 of 许可). A run with kana is Japanese; any other run of Han characters is Chinese.
 */
export const CJK_STOP: Readonly<Record<"zh" | "ja", { sequences: readonly string[]; characters: readonly string[] }>> = {
  zh: {
    sequences: [
      "怎么办", "怎么样", "怎么", "怎样", "如何", "为什么", "什么", "哪里", "哪儿", "哪个", "哪些", "可以", "能否", "是否", "能不能", "可不可以",
      "有没有", "是不是", "请问", "你好", "您好", "谢谢", "我想", "我要", "我们", "你们", "他们", "她们", "一下", "一个", "这个", "那个",
      "这些", "那些", "需要", "应该", "的话",
      "怎麼辦", "怎麼樣", "怎麼", "為什麼", "什麼", "哪裡", "哪個", "請問", "謝謝", "我們", "你們", "他們", "一個", "這個", "這些", "應該",
    ],
    characters: ["的", "了", "吗", "嗎", "呢", "吧", "啊", "呀", "我", "你", "您", "们", "們"],
  },
  ja: {
    sequences: [
      "でしょうか", "できますか", "ありますか", "いますか", "ですか", "ますか", "ください", "下さい", "できます", "あります", "います",
      "ました", "ません", "です", "ます", "どうやって", "どうすれば", "どうしたら", "どこで", "どこに", "どこ", "どう", "どの", "どれ",
      "なに", "なん", "何", "いつ", "だれ", "誰", "について", "には", "では", "とは", "から", "まで", "より", "など",
      "この", "その", "あの", "これ", "それ", "あれ", "ここ", "そこ", "わたし", "私", "ぼく", "僕", "したい", "たい", "ほしい", "欲しい",
      "こんにちは", "ありがとう", "すみません", "お願い",
    ],
    characters: ["の", "は", "が", "を", "に", "で", "へ"],
  },
};

/**
 * The keyword search's own, shorter list (questions only; documents keep every word). Its filter
 * "more than a third of the question's words" is tuned to it: without more fillers one word passes
 * it more easily, so "che tempo fa domani?" found pages on the "temporaneo" use of sports halls. The
 * lists above only judge passages already found.
 */
export const SEARCH_STOP_WORDS: readonly string[] = (
  "a an and are as at be but by can could did do does for from had has have how i if in into is it its me my " +
  "no not of on or our please should so that the their them then there these they this to us was we were what " +
  "when where which who why will with would you your " +
  // Question words, modal verbs and articles: they carry no topic, and as query terms they make a
  // focused question ("Come posso cambiare la password?") look like a weak match.
  "il lo la le gli i un una uno di da del della dei delle e è che per con su come cosa sono non " +
  "al allo alla ai agli alle dal dalla dai nel nella nei nelle sul sulla ci mi ti si vi ne ho hai ha " +
  "posso puoi può possiamo potete possono devo devi deve dobbiamo vorrei voglio quale quali quando dove chi " +
  "quanto quanta quanti quante perché qual sei siamo c l " +
  "der die das und ist ein eine zu den mit wie was ich kann kannst können möchte welche welcher welches " +
  "wann wo wer im am von für " +
  "el los las de y en que un una por para como es del al lo mi se puedo puede puedes podemos quiero " +
  "cuál cuáles cuándo dónde quién qué hay " +
  "le les des du et est une pour dans comment je nous vous puis peux peut pouvons veux voudrais " +
  "quel quelle quels quelles quand où qui au aux " +
  "do da dos das no na nos nas em um uma os as ao pode quero qual quais onde quem"
).split(" ");
/** The keyword search's CJK stop list: character pairs (and single characters) left out of the query. */
export const SEARCH_CJK_STOP: readonly string[] = ["的", "了", "吗", "呢", "是", "我", "你", "怎么", "如何", "什么", "可以", "一个", "请问"];
