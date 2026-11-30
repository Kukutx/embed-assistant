/** Text helpers for verified answers, free of database code so the prompt builder can use them. */

/** Question lines without blanks or repeats; the first is the question, the rest other ways to ask it. */
export function questionLines(question: string): string[] {
  const seen = new Set<string>();
  return question
    .split(/\r?\n/)
    // A leading "#" would make the line a Markdown heading of its own.
    .map((l) => l.trim().replace(/^#+\s*/, ""))
    .filter((l) => {
      const k = l.toLowerCase();
      if (!l || seen.has(k)) return false;
      seen.add(k);
      return true;
    });
}

/**
 * The text search indexes: the question lines, then the answer. Markdown headings become bold lines,
 * so the answer is not split away from its question into sections of its own.
 */
export function indexedText(lines: string[], answer: string): string {
  const flat = (t: string) => t.replace(/^\s*#{1,6}\s+(.*)$/gm, "**$1**");
  return `${lines.join("\n")}\n\n${flat(answer)}`;
}

/** The answer part of a verified passage: the text after its question lines, when the passage starts with them. */
export function answerPart(p: { title: string; content: string }): string {
  const cut = p.content.indexOf("\n\n");
  return p.content.startsWith(p.title) && cut > 0 ? p.content.slice(cut + 2).trim() : p.content;
}
