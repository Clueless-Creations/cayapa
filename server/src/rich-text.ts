import MarkdownIt, { type Token } from "markdown-it";
import type { SendBody } from "./content";

const markdown = MarkdownIt("zero", { breaks: true, maxNesting: 16 }).enable([
  "paragraph", "newline", "list", "fence", "backticks", "emphasis", "strikethrough", "link", "escape", "entity",
]);
markdown.validateLink = url => /^https?:\/\//i.test(url) && URL.canParse(url);

export function markdownHtml(source: string): string {
  return markdown.render(source);
}

function plainTokens(tokens: Token[]): string {
  const parts: string[] = [];
  let link = "";
  for (const token of tokens) {
    switch (token.type) {
      case "inline": parts.push(plainTokens(token.children ?? [])); break;
      case "link_open": link = String(token.attrGet("href") ?? ""); break;
      case "link_close": parts.push(" (" + link + ")"); break;
      case "list_item_open": parts.push("• "); break;
      case "hardbreak":
      case "softbreak":
      case "paragraph_close": parts.push("\n"); break;
      case "text":
      case "code_inline":
      case "fence": parts.push(token.content); break;
    }
  }
  return parts.join("");
}

export function markdownText(source: string): string {
  return plainTokens(markdown.parse(source, {})).trim() || source;
}

export function composerBody(text: string, format: string | null): SendBody {
  if (format !== "markdown" || !text.trim()) return { text };
  return { content: { mediaType: "text/markdown", encoding: "utf-8", data: text, fallback: markdownText(text) } };
}
