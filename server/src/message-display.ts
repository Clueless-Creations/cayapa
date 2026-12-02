import { markdownHtml, markdownText } from "./rich-text";
import { esc } from "./ui";
import type { Contribution } from "./store";

export function messageDisplay(message: Pick<Contribution, "text" | "content">): { body: string; detail: string | null } {
  const content = message.content;
  if (!content) return { body: message.text ?? "", detail: null };
  if (content.mediaType === "text/plain" && content.encoding === "utf-8") {
    return { body: content.data || "Empty text message.", detail: null };
  }
  if (content.mediaType === "text/markdown" && content.encoding === "utf-8") {
    return { body: markdownText(content.data) || "Empty text message.", detail: null };
  }
  if (content.fallback !== undefined) return { body: content.fallback, detail: `Summary from sender · ${content.mediaType}` };
  return { body: "This message uses a format this view can't display.", detail: content.mediaType };
}

export function messageHtml(message: Pick<Contribution, "text" | "content">): string {
  const content = message.content;
  if (content?.mediaType === "text/markdown" && content.encoding === "utf-8" && content.data.trim()) {
    return markdownHtml(content.data);
  }
  return esc(messageDisplay(message).body);
}

export function messagePreview(message: Pick<Contribution, "text" | "content" | "removed">): string {
  if (message.removed) return "Message removed";
  const display = messageDisplay(message);
  return `${display.detail ? display.detail + ": " : ""}${display.body}`.slice(0, 160);
}
