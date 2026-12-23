/**
 * Limpia el HTML del editor de ERPNext (Quill) para poder pintarlo en la tienda:
 * solo quedan las etiquetas de la lista, sin estilos, clases ni scripts, y
 * siempre bien cerradas.
 */
import { isMarkdown, markdownToHtml } from "./markdownToHtml";

const ALLOWED = new Set([
  "h2", "h3", "h4", "p", "br", "strong", "em", "u", "s", "code", "blockquote",
  "ul", "ol", "li", "table", "thead", "tbody", "tr", "th", "td", "a", "img",
]);
const RENAME: Record<string, string> = { h1: "h2", h5: "h4", h6: "h4", b: "strong", i: "em" };
const VOID = new Set(["br", "img"]);

const TOKEN = /<(\/?)([a-z][a-z0-9]*)((?:"[^"]*"|'[^']*'|[^'">])*)>|</gi;

function attribute(attrs: string, name: string): string {
  const m = new RegExp(`(?:^|\\s)${name}\\s*=\\s*(?:"([^"]*)"|'([^']*)')`, "i").exec(attrs);
  return (m?.[1] ?? m?.[2] ?? "").trim();
}

const quote = (s: string) => s.replace(/"/g, "&quot;").replace(/</g, "&lt;").replace(/>/g, "&gt;");

export function cleanRichText(
  html: string | null | undefined,
  fileUrl: (value: string | null) => string | null
): string | null {
  if (!html) return null;
  const source = (isMarkdown(html) ? markdownToHtml(html) : html)
    .replace(/<!--[\s\S]*?-->/g, "")
    .replace(/<(script|style|iframe|object|svg|math|template|noscript)\b[\s\S]*?<\/\1\s*>/gi, "");

  const open: string[] = [];
  let out = "";
  let from = 0;
  for (const m of source.matchAll(TOKEN)) {
    out += source.slice(from, m.index);
    from = m.index + m[0].length;
    if (!m[2]) {
      out += "&lt;"; // un "<" suelto es texto
      continue;
    }
    const raw = m[2].toLowerCase();
    const tag = RENAME[raw] ?? raw;
    if (!ALLOWED.has(tag)) continue; // se quita la etiqueta y queda su texto
    if (m[1]) {
      if (VOID.has(tag) || !open.includes(tag)) continue;
      let last: string;
      do out += `</${(last = open.pop()!)}>`;
      while (last !== tag);
      continue;
    }
    if (tag === "img") {
      const src = fileUrl(attribute(m[3], "src"));
      if (src) out += `<img src="${quote(src)}" alt="${quote(attribute(m[3], "alt"))}" loading="lazy">`;
      continue;
    }
    if (tag === "a") {
      const href = attribute(m[3], "href");
      out += /^(https?:\/\/|mailto:|tel:|\/(?!\/))/i.test(href) ? `<a href="${quote(href)}">` : "<a>";
    } else out += `<${tag}>`;
    if (!VOID.has(tag)) open.push(tag);
  }
  out += source.slice(from);
  while (open.length) out += `</${open.pop()}>`;

  const clean = out
    // El editor no distingue encabezados de tabla: lo es la primera fila si va toda en negrita.
    .replace(/<table><tbody><tr>((?:<td><strong>(?:(?!<\/?td>|<\/strong>).)*<\/strong><\/td>)+)<\/tr>/gs, (_, cells: string) => {
      const head = cells.replace(/<td><strong>/g, "<th>").replace(/<\/strong><\/td>/g, "</th>");
      return `<table><thead><tr>${head}</tr></thead><tbody>`;
    })
    .replace(/<(p|h2|h3|h4|blockquote)>(?:\s|&nbsp;|<br>)*<\/\1>/g, "")
    .trim();
  // Un editor vaciado guarda etiquetas sin contenido.
  return /<img /.test(clean) || clean.replace(/<[^>]+>|&nbsp;|\s/g, "") ? clean : null;
}
