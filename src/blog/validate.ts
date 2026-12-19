/**
 * Control de calidad de un artículo del blog. Lo usan la API (/articles) y el
 * conector de Claude (src/mcp): un borrador se guarda aunque tenga errores, pero
 * NO se puede publicar mientras quede alguno. Los avisos no bloquean.
 *
 * Las reglas salen de la guía de redacción (src/mcp/guide.ts): fotos del banco de
 * la tienda (las referenciales, con su pie), sin precios, enlaces internos que existan, FAQ, etc.
 */
import { Bindings } from "../../types/types";
import * as md from "./markdown";
import { isStockPhotoUrl } from "./stock";
import { AI_CAPTION, isAiReferenceUrl } from "./llampukaq";
import {
  ArticleInput,
  CatalogProduct,
  FaqItem,
  RelatedLink,
  catalogCategories,
  catalogProducts,
  slugTaken,
} from "./store";

export interface Report {
  errors: string[];
  warnings: string[];
  wordCount: number;
  stats: {
    photos: number;
    internalLinks: number;
    h2: number;
    faq: number;
    products: number;
  };
}

export const CATEGORIES = ["ideas", "guias", "temporada"] as const;

/** Páginas fijas de la tienda a las que un artículo puede enlazar. */
export const STATIC_PAGES = [
  "/",
  "/catalogo",
  "/blog",
  "/corte-laser",
  "/impresion-3d",
  "/tazas",
  "/llaveros",
  "/botones",
  "/rompecabezas",
  "/camisetas",
  "/gorras",
  "/regalos-personalizados",
  "/regalos-corporativos",
  "/contacto",
  "/catalogos",
  "/punto-de-venta-fisico",
  "/politica-de-envios",
  "/formas-de-pago",
  "/atencion-al-cliente",
  "/acerca-de-nosotros",
  "/cart",
];

/**
 * Hosts de los que puede salir una foto: la tienda y su API (R2). Así un
 * artículo solo puede mostrar fotos guardadas por Jandrea: las propias, las
 * referenciales de banco importadas con subir_foto_stock (src/blog/stock.ts,
 * que rechaza las generadas con IA) y las del almacén del dueño copiadas con
 * subir_imagen_llampukaq (src/blog/llampukaq.ts), nunca enlaces directos a otros sitios.
 */
export function allowedImageHosts(apiOrigin: string) {
  const hosts = new Set(["jandrea.art", "store.jandrea.art", "api.jandrea.art", "jandrea-backend.llampukaq.workers.dev", "archivos.llampukaq.com"]);
  try {
    hosts.add(new URL(apiOrigin).host);
  } catch {}
  return hosts;
}

export function isAllowedImage(url: string, hosts: Set<string>) {
  try {
    const u = new URL(url);
    const local = u.hostname === "localhost" || u.hostname === "127.0.0.1";
    return (u.protocol === "https:" || local) && hosts.has(u.host);
  } catch {
    return false;
  }
}

// ─── Normalización ───────────────────────────────────────────────────────────

const str = (v: unknown, max: number) => (typeof v === "string" ? v.trim().slice(0, max) : "");
const oneLine = (v: unknown, max: number) => str(v, max * 2).replace(/\s+/g, " ").slice(0, max);
const strList = (v: unknown, maxItems: number, maxLen: number) =>
  (Array.isArray(v) ? v : typeof v === "string" ? v.split(/\n|,/) : [])
    .map((x) => oneLine(x, maxLen))
    .filter(Boolean)
    .slice(0, maxItems);

/** Convierte lo que llega (JSON de /admin o argumentos de Claude) en un ArticleInput limpio. */
export function normalize(raw: Record<string, unknown>, base?: Partial<ArticleInput>): ArticleInput {
  const pick = <K extends keyof ArticleInput>(k: K) => (k in raw ? raw[k] : base?.[k]);
  const faq: FaqItem[] = (Array.isArray(pick("faq")) ? (pick("faq") as unknown[]) : [])
    .map((x) => {
      const o = (x || {}) as Record<string, unknown>;
      return { q: oneLine(o.q ?? o.pregunta, 200), a: str(o.a ?? o.respuesta, 1200) };
    })
    .filter((f) => f.q && f.a)
    .slice(0, 10);
  const related: RelatedLink[] = (Array.isArray(pick("related")) ? (pick("related") as unknown[]) : [])
    .map((x) => {
      const o = (x || {}) as Record<string, unknown>;
      return { href: oneLine(o.href ?? o.url, 300), label: oneLine(o.label ?? o.texto, 120) };
    })
    .filter((r) => r.href && r.label)
    .slice(0, 8);
  const category = oneLine(pick("category"), 20);
  return {
    slug: md.formatWords(oneLine(pick("slug"), 90)),
    title: oneLine(pick("title"), 120),
    seoTitle: oneLine(pick("seoTitle"), 90),
    description: oneLine(pick("description"), 220),
    excerpt: oneLine(pick("excerpt"), 300),
    keyword: oneLine(pick("keyword"), 80),
    keywords: strList(pick("keywords"), 12, 80),
    category: (CATEGORIES as readonly string[]).includes(category) ? category : "ideas",
    coverImage: oneLine(pick("coverImage"), 600),
    coverAlt: oneLine(pick("coverAlt"), 200),
    summary: strList(pick("summary"), 8, 240),
    body: str(pick("body"), 60000),
    faq,
    products: strList(pick("products"), 12, 120).map(md.formatWords).filter(Boolean),
    related,
    whatsappText: oneLine(pick("whatsappText"), 200) || null,
    notes: str(pick("notes"), 4000) || null,
  };
}

// ─── Reglas ──────────────────────────────────────────────────────────────────

const PRICE = /(\$\s?\d|\d\s?(usd|dólares|dolares)\b|\bUSD\b)/i;
const HYPE = /\b(l[ií]der(es)? (en|del)|n[uú]mero uno|el mejor de|la mejor de|los mejores de|las mejores de|incomparable|insuperable)\b/i;

function checkLength(label: string, value: string, min: number, max: number, errors: string[]) {
  if (!value) errors.push(`Falta ${label}.`);
  else if (value.length < min || value.length > max)
    errors.push(`${label}: ${value.length} caracteres (debe tener entre ${min} y ${max}).`);
}

/** Rutas fijas dentro de /blog (pages/blog/*). */
const RESERVED_SLUGS = new Set(["vista-previa", "page", "categoria", "index"]);

export async function validateArticle(
  env: Bindings,
  a: ArticleInput,
  opts: { apiOrigin: string; articleId?: string; catalog?: CatalogProduct[] }
): Promise<Report> {
  const db = env.DB;
  const errors: string[] = [];
  const warnings: string[] = [];
  const hosts = allowedImageHosts(opts.apiOrigin);

  // Slug
  if (!a.slug) errors.push("Falta el slug (URL): minúsculas, sin tildes, palabras separadas por guiones.");
  else {
    if (a.slug.length > 70) errors.push(`El slug tiene ${a.slug.length} caracteres (máximo 70).`);
    if (RESERVED_SLUGS.has(a.slug)) errors.push(`El slug "${a.slug}" está reservado por el sitio; elige otro.`);
    if (await slugTaken(db, a.slug, opts.articleId)) errors.push(`Ya existe un artículo con el slug "${a.slug}".`);
  }

  // Textos de cabecera
  checkLength("El título (H1)", a.title, 25, 100, errors);
  checkLength("El título SEO (seoTitle, sin la marca)", a.seoTitle, 25, 60, errors);
  checkLength("La meta descripción (description)", a.description, 110, 160, errors);
  checkLength("El extracto (excerpt)", a.excerpt, 60, 240, errors);
  if (a.seoTitle && /jandrea/i.test(a.seoTitle))
    warnings.push('El seoTitle no debe llevar la marca: la web añade " | Jandrea Art".');

  // Palabra clave
  const kw = md.fold(a.keyword);
  if (!a.keyword) errors.push("Falta la palabra clave principal (keyword).");
  else {
    if (!md.fold(a.title).includes(kw) && !md.fold(a.seoTitle).includes(kw))
      warnings.push(`La palabra clave "${a.keyword}" no aparece tal cual ni en el H1 ni en el seoTitle.`);
    if (!md.fold(md.firstWords(a.body, 120)).includes(kw))
      warnings.push(`La palabra clave "${a.keyword}" no aparece en las primeras ~100 palabras.`);
    if (!md.fold(a.description).includes(kw))
      warnings.push(`La palabra clave "${a.keyword}" no aparece en la meta descripción.`);
  }

  // Cuerpo
  const text = md.plainText(a.body);
  const wordCount = md.countWords(text) + md.countWords(a.summary.join(" ")) + md.countWords(a.faq.map((f) => `${f.q} ${f.a}`).join(" "));
  const bodyWords = md.countWords(text);
  if (bodyWords < 800) errors.push(`El cuerpo tiene ${bodyWords} palabras (mínimo 800; ideal 1.000-1.600).`);
  if (bodyWords > 2600) warnings.push(`El cuerpo tiene ${bodyWords} palabras: es largo, revisa si sobra relleno.`);
  if (md.hasRawHtml(a.body)) errors.push("El cuerpo tiene etiquetas HTML: usa solo la sintaxis Markdown de la guía.");

  const hs = md.headings(a.body);
  const h2 = hs.filter((h) => h.level === 2).length;
  if (hs.some((h) => h.level === 1)) errors.push('No uses "# " (H1) en el cuerpo: el H1 es el campo title.');
  if (hs.some((h) => h.level > 3)) errors.push("Usa solo ## (H2) y ### (H3) en el cuerpo.");
  if (h2 < 3) errors.push(`El cuerpo tiene ${h2} secciones ## (mínimo 3).`);
  let prev = 2;
  for (const h of hs) {
    if (h.level === 3 && prev < 2) errors.push(`"${h.text}" es ### pero no hay un ## antes.`);
    prev = h.level;
  }

  if (PRICE.test(text) || a.faq.some((f) => PRICE.test(f.a)) || a.summary.some((s) => PRICE.test(s)))
    errors.push("No escribas precios en el texto (cambian); las tarjetas de producto ya los muestran.");
  if (HYPE.test(text)) warnings.push('Evita superlativos sin prueba ("líder en", "número uno", "el mejor de…").');

  // Fotos
  const imgs = md.images(a.body);
  if (md.inlineImages(a.body)) errors.push("Hay fotos dentro de un párrafo: cada foto va sola en su propia línea.");
  const allPhotos: { url: string; alt: string; caption: string | null; line: number }[] = [
    { url: a.coverImage, alt: a.coverAlt, caption: null, line: 0 },
    ...imgs,
  ];
  let stockPhotos = 0;
  let aiPhotos = 0;
  for (const img of allPhotos) {
    const where = img.line ? `línea ${img.line}` : "portada";
    if (!img.url) {
      errors.push(`Falta la URL de la foto (${where}).`);
      continue;
    }
    if (!isAllowedImage(img.url, hosts))
      errors.push(
        `La foto de la ${where} (${img.url.slice(0, 80)}) no es de la tienda. Solo se aceptan las URLs de buscar_fotos, buscar_productos, subir_foto_stock o subir_imagen_llampukaq (una foto de Magnific o de imagenes.llampukaq.com hay que subirla primero).`
      );
    else if (isStockPhotoUrl(img.url)) {
      // Foto referencial de banco (Magnific): ambiente o contexto, nunca trabajo de Jandrea.
      stockPhotos++;
      if (!img.line)
        errors.push("La portada es una foto referencial de banco: la portada tiene que ser una foto real de Jandrea (buscar_fotos o buscar_productos).");
      else if (!/referencial/i.test(img.caption || ""))
        errors.push(
          `La foto de la línea ${img.line} es referencial (banco de imágenes): ponle el pie de foto que devolvió subir_foto_stock, p. ej. ![…](URL "Foto referencial · Autor / Magnific").`
        );
    } else if (isAiReferenceUrl(img.url)) {
      // Imagen generada con IA (Llampukaq): permitida, siempre identificada como referencial.
      aiPhotos++;
      if (!img.line) warnings.push("La portada es una imagen referencial (generada con IA): cámbiala por una foto real cuando la haya.");
      else if (!/imagen referencial/i.test(img.caption || ""))
        errors.push(`La imagen de la línea ${img.line} está generada con IA: ponle el pie de foto "${AI_CAPTION}", así: ![…](URL "${AI_CAPTION}").`);
    }
    if (!img.alt || img.alt.length < 15) errors.push(`La foto de la ${where} necesita una descripción (alt) de al menos 15 caracteres.`);
  }
  const uniquePhotos = new Set(allPhotos.map((p) => p.url)).size;
  if (allPhotos.length < 5) errors.push(`Hay ${allPhotos.length} fotos contando la portada (mínimo 5).`);
  if (uniquePhotos < allPhotos.length) warnings.push("Hay fotos repetidas en el artículo.");
  if (stockPhotos > allPhotos.length - stockPhotos)
    warnings.push(
      `Hay ${stockPhotos} fotos referenciales de banco y ${allPhotos.length - stockPhotos - aiPhotos} de Jandrea: las propias deberían ser mayoría.`
    );
  if (aiPhotos > allPhotos.length / 2)
    warnings.push(`${aiPhotos} de las ${allPhotos.length} fotos son imágenes referenciales generadas con IA: más de la mitad. Usa más fotos reales si las hay.`);

  // Enlaces
  const catalog = opts.catalog ?? (await catalogProducts(env));
  const productSlugs = new Set(catalog.map((p) => p.slug));
  const categorySlugs = new Set((await catalogCategories(env)).map((c) => c.slug));
  const articleSlugs = new Set(
    (await db.prepare(`SELECT "slug" FROM "Article"`).all<{ slug: string }>()).results.map((r) => r.slug)
  );
  articleSlugs.add(a.slug);

  const checkInternal = (href: string, where: string): boolean => {
    const path = href.split(/[?#]/)[0].replace(/\/+$/, "") || "/";
    let m: RegExpMatchArray | null;
    if (STATIC_PAGES.includes(path)) return true;
    if ((m = path.match(/^\/producto\/([a-z0-9-]+)$/))) {
      if (productSlugs.has(m[1])) return true;
      errors.push(`${where}: el producto "${m[1]}" no existe (usa la URL que da buscar_productos).`);
      return false;
    }
    if ((m = path.match(/^\/categoria\/([a-z0-9-]+)$/))) {
      if (categorySlugs.has(m[1])) return true;
      errors.push(`${where}: la categoría "${m[1]}" no existe.`);
      return false;
    }
    if ((m = path.match(/^\/blog\/([a-z0-9-]+)$/))) {
      if (articleSlugs.has(m[1])) return true;
      errors.push(`${where}: el artículo "/blog/${m[1]}" no existe todavía.`);
      return false;
    }
    if (/^\/coleccion\/[a-z0-9-]+$/.test(path)) {
      warnings.push(`${where}: no se pudo comprobar la colección ${path}; revisa que exista.`);
      return true;
    }
    errors.push(`${where}: la ruta ${path} no es una página conocida de la tienda.`);
    return false;
  };

  let internal = 0;
  for (const l of md.links(a.body)) {
    if (l.href.startsWith("/")) {
      if (checkInternal(l.href, `Enlace "${l.text}"`)) internal++;
    } else if (/^https:\/\/(www\.)?jandrea\.art(\/|$)/.test(l.href)) {
      errors.push(`Enlace "${l.text}": usa la ruta interna (${l.href.replace(/^https:\/\/(www\.)?jandrea\.art/, "") || "/"}), no la URL completa.`);
    } else if (/^https:\/\//.test(l.href)) {
      warnings.push(`Enlace externo "${l.text}" (${l.href}): úsalo solo si aporta (fuente o norma), nunca a competidores.`);
    } else {
      errors.push(`Enlace "${l.text}": "${l.href}" no es válido (ruta que empiece por / o https://).`);
    }
  }
  if (internal < 3) errors.push(`Hay ${internal} enlaces internos válidos en el cuerpo (mínimo 3: categorías, productos, landings).`);

  for (const r of a.related) {
    if (!r.href.startsWith("/")) errors.push(`Relacionado "${r.label}": usa una ruta interna que empiece por "/".`);
    else checkInternal(r.href, `Relacionado "${r.label}"`);
  }

  // Productos
  const blocks = md.productBlocks(a.body);
  const shown = [...a.products, ...blocks.flat()];
  for (const s of shown) if (!productSlugs.has(s)) errors.push(`Producto "${s}": no existe ese slug en el catálogo.`);
  if (a.products.length < 3) errors.push(`La sección "Modelos del catálogo" (products) tiene ${a.products.length} productos (mínimo 3).`);
  for (const b of blocks) if (b.length < 2 || b.length > 4) warnings.push("Cada bloque [[productos: …]] queda mejor con 2 a 4 productos.");

  // Resumen y FAQ
  if (a.summary.length < 3 || a.summary.length > 6)
    errors.push(`El resumen rápido (summary) tiene ${a.summary.length} viñetas (entre 3 y 6).`);
  if (a.faq.length < 3 || a.faq.length > 8) errors.push(`Hay ${a.faq.length} preguntas frecuentes (entre 3 y 8).`);
  for (const f of a.faq) {
    if (!/\?$/.test(f.q)) warnings.push(`La pregunta "${f.q.slice(0, 50)}" debería terminar en "?".`);
    if (f.a.length < 40) errors.push(`La respuesta a "${f.q.slice(0, 50)}" es muy corta (mínimo 40 caracteres).`);
    if (/\[|\]\(|\*\*/.test(f.a)) warnings.push(`La respuesta a "${f.q.slice(0, 50)}" lleva Markdown: en las FAQ va texto plano.`);
  }

  return {
    errors,
    warnings,
    wordCount,
    stats: { photos: allPhotos.length, internalLinks: internal, h2, faq: a.faq.length, products: a.products.length },
  };
}
