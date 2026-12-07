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
  return `${lines.join("\n")}\n\n${flatHeadings(answer)}`;
}

/** Markdown headings as bold lines; lines inside fenced code blocks (a "# comment" in a script) stay as they are. */
export function flatHeadings(text: string): string {
  let fence: string | null = null;
  return text
    .split("\n")
    .map((line) => {
      const m = /^ {0,3}(`{3,}|~{3,})(.*)$/.exec(line);
      if (m) {
        const [, marker, rest] = m as unknown as [string, string, string];
        if (!fence) {
          // An opening backtick fence cannot have backticks in its info string (CommonMark).
          if (marker[0] !== "`" || !rest.includes("`")) {
            fence = marker;
            return line;
          }
        } else if (marker[0] === fence[0] && marker.length >= fence.length && !rest.trim()) {
          // A closing fence has nothing but spaces after its marker.
          fence = null;
          return line;
        }
      }
      // At most three spaces before "#": four make an indented code line, not a heading.
      return fence ? line : line.replace(/^ {0,3}#{1,6}\s+(.*)$/, "**$1**");
    })
    .join("\n");
}

/** Where the question lines of a verified passage end (see indexedText), or -1 when it does not start with them. */
const questionsEnd = (p: { title: string; content: string }) => {
  const cut = p.content.indexOf("\n\n");
  return p.content.startsWith(p.title) && cut > 0 ? cut : -1;
};

/** The answer part of a verified passage: the text after its question lines, when the passage starts with them. */
export function answerPart(p: { title: string; content: string }): string {
  const cut = questionsEnd(p);
  return cut > 0 ? p.content.slice(cut + 2).trim() : p.content;
}

/** The question lines of a verified passage (every way the question is asked), or "" when it does not start with them. */
export function questionPart(p: { title: string; content: string }): string {
  const cut = questionsEnd(p);
  return cut > 0 ? p.content.slice(0, cut) : "";
}
