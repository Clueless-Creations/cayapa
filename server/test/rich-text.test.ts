import { describe, expect, it } from "vitest";
import { composerBody } from "../src/rich-text";
import { messageHtml, messagePreview } from "../src/message-display";

describe("formatted conversation content", () => {
  it("renders supported marks, lists and literal code while escaping pasted markup", () => {
    const text = "**Bold** and *italic* and ~~done~~\n\n1. `code`\n2. [Link](https://example.org)\n\n```\n<article>\n```\n\n<span>pasted</span>";
    const message = { text: null, content: composerBody(text, "markdown").content! };
    const output = messageHtml(message);
    for (const markup of ["<strong>Bold</strong>", "<em>italic</em>", "<s>done</s>", "<ol>", "<code>code</code>", '<a href="https://example.org">Link</a>', "<pre><code>&lt;article&gt;", "&lt;span&gt;pasted&lt;/span&gt;"]) expect(output).toContain(markup);
    expect(messagePreview({ ...message, removed: null })).toContain("Bold and italic and done");
    expect(messageHtml({ text: "**plain** <tag>", content: null })).toBe("**plain** &lt;tag&gt;");
  });

  it("leaves embedded media and unsupported links inert", () => {
    const text = "![Image](https://example.org/image) and [File](file:///example.txt)";
    const output = messageHtml({ text: null, content: composerBody(text, "markdown").content! });
    expect(output).not.toContain("<img");
    expect(output).not.toContain('href="file:');
  });
});
