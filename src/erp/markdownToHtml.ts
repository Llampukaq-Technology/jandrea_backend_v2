/**
 * Algunas fichas se escribieron en ERPNext en Markdown en vez de con el editor.
 * Convierte lo que usan: títulos, citas, tablas, listas, fotos y texto con
 * negrita, cursiva, código y enlaces. La salida pasa después por cleanRichText.
 */
/** El editor siempre guarda etiquetas: sin ninguna, es Markdown. */
export const isMarkdown = (text: string) => !/<\/?[a-z]/i.test(text);

const escape = (s: string) =>
  s.replace(/&(?!#?\w+;)/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");

const inline = (s: string) =>
  escape(s.trim())
    .replace(/!\[([^\]]*)\]\(\s*([^)\s]+)[^)]*\)/g, '<img src="$2" alt="$1">')
    .replace(/\[([^\]]+)\]\(\s*([^)\s]+)[^)]*\)/g, '<a href="$2">$1</a>')
    .replace(/`([^`]+)`/g, "<code>$1</code>")
    .replace(/\*\*(.+?)\*\*/g, "<strong>$1</strong>")
    .replace(/(^|[^*\w])\*([^*\s][^*]*)\*(?![*\w])/g, "$1<em>$2</em>");

const cells = (line: string) =>
  line.trim().replace(/^\||\|$/g, "").split("|").map(inline);

export function markdownToHtml(text: string): string {
  const lines = text.replace(/\r\n?/g, "\n").replace(/^(\s*)&gt;/gm, "$1>").split("\n");
  const kinds: [string, RegExp][] = [
    ["h", /^#{1,6}\s+/], ["blockquote", /^>\s?/], ["ul", /^[-*+]\s+/], ["ol", /^\d+[.)]\s+/], ["table", /^\|/],
  ];
  const kindOf = (line: string) => (line ? kinds.find(([, re]) => re.test(line))?.[0] ?? "p" : "");
  const out: string[] = [];
  for (let i = 0; i < lines.length; ) {
    const kind = kindOf(lines[i].trim());
    if (!kind) {
      i++;
      continue;
    }
    if (kind === "h") {
      const [, marks, title] = /^(#+)\s+(.*?)\s*#*$/.exec(lines[i++].trim())!;
      out.push(`<h${marks.length}>${inline(title)}</h${marks.length}>`);
      continue;
    }
    const group: string[] = [];
    while (i < lines.length && kindOf(lines[i].trim()) === kind) group.push(lines[i++].trim());
    if (kind === "p") out.push(`<p>${inline(group.join(" "))}</p>`);
    else if (kind === "table") {
      const head = /^\|?[\s:|-]+$/.test(group[1] ?? "") ? group[0] : null;
      const row = (line: string, tag: string) => `<tr>${cells(line).map((c) => `<${tag}>${c}</${tag}>`).join("")}</tr>`;
      const body = group.slice(head ? 2 : 0).map((l) => row(l, "td")).join("");
      out.push(`<table>${head ? `<thead>${row(head, "th")}</thead>` : ""}<tbody>${body}</tbody></table>`);
    } else {
      const items = group.map((l) => inline(l.replace(kinds.find(([k]) => k === kind)![1], "")));
      out.push(
        kind === "blockquote"
          ? `<blockquote>${items.join(" ")}</blockquote>`
          : `<${kind}>${items.map((t) => `<li>${t}</li>`).join("")}</${kind}>`
      );
    }
  }
  return out.join("");
}
