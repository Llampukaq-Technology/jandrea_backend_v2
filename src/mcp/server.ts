/**
 * Conector MCP del blog (https://api.jandrea.art/mcp). Claude (claude.ai,
 * "conector personalizado") lo usa para escribir artículos con fotos reales.
 *
 * Transporte "Streamable HTTP" sin estado: cada POST trae un mensaje JSON-RPC
 * (o un lote) y se responde con JSON. No hay sesiones ni flujo SSE (GET → 405).
 * La autenticación la hace OAuthProvider (src/index.ts) antes de llegar aquí.
 */
import { Bindings } from "../../types/types";
import * as store from "../blog/store";
import * as service from "../blog/service";
import { Report } from "../blog/validate";
import { fold } from "../blog/markdown";
import * as stock from "../blog/stock";
import * as llampukaq from "../blog/llampukaq";
import { GUIDE, GUIDE_HIDDEN_CATEGORIES, SERVER_INSTRUCTIONS } from "./guide";

const SERVER_INFO = { name: "jandrea-blog", title: "Blog de Jandrea Art", version: "1.2.0" };
const DEFAULT_PROTOCOL = "2025-06-18";

type Json = Record<string, unknown>;
interface RpcRequest {
  jsonrpc: "2.0";
  id?: string | number | null;
  method: string;
  params?: Json;
}

interface ToolContext {
  env: Bindings;
  origin: string;
  siteUrl: string;
}

type ToolContent = { type: "text"; text: string } | { type: "image"; data: string; mimeType: string };
interface ToolResult {
  content: ToolContent[];
  isError?: boolean;
}

const text = (t: string, isError = false): ToolResult => ({ content: [{ type: "text", text: t }], ...(isError ? { isError } : {}) });

// ─── Esquemas de entrada ─────────────────────────────────────────────────────

const ARTICLE_PROPS: Json = {
  slug: { type: "string", description: "URL del artículo: /blog/<slug>. Minúsculas, sin tildes, con guiones." },
  title: { type: "string", description: "H1 visible (25-100 caracteres), con la palabra clave." },
  seoTitle: { type: "string", description: 'Título para Google sin la marca (25-60 caracteres). La web añade " | Jandrea Art".' },
  description: { type: "string", description: "Meta descripción, 110-160 caracteres." },
  excerpt: { type: "string", description: "1-2 frases para la tarjeta del listado /blog." },
  keyword: { type: "string", description: "Búsqueda principal, tal como la escribe la gente." },
  keywords: { type: "array", items: { type: "string" }, description: "3-8 búsquedas secundarias." },
  category: { type: "string", enum: ["ideas", "guias", "temporada"] },
  coverImage: { type: "string", description: "URL de la foto de portada (de buscar_fotos, buscar_productos o subir_imagen_llampukaq)." },
  coverAlt: { type: "string", description: "Descripción concreta de la portada (lo que se ve)." },
  summary: { type: "array", items: { type: "string" }, description: "Resumen rápido: 3-6 viñetas." },
  body: { type: "string", description: "Cuerpo en el Markdown de la guía (## secciones, fotos, enlaces internos, [[productos: …]])." },
  faq: {
    type: "array",
    description: "4-6 preguntas frecuentes en texto plano.",
    items: {
      type: "object",
      properties: { q: { type: "string" }, a: { type: "string" } },
      required: ["q", "a"],
    },
  },
  products: { type: "array", items: { type: "string" }, description: "3-6 slugs de productos para 'Modelos del catálogo'." },
  related: {
    type: "array",
    description: "2-4 enlaces internos relacionados.",
    items: {
      type: "object",
      properties: { href: { type: "string" }, label: { type: "string" } },
      required: ["href", "label"],
    },
  },
  whatsappText: { type: "string", description: "Mensaje precargado del botón de WhatsApp." },
  notes: { type: "string", description: "Notas internas para el dueño (no se publican)." },
};

const READ_ONLY = { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false };

const TOOLS = [
  {
    name: "leer_guia",
    title: "Leer la guía del blog",
    description:
      "Guía de redacción del blog de Jandrea Art: flujo de trabajo, datos verificados del negocio, plan de artículos, campos, sintaxis y reglas de fotos. Llámala antes de escribir.",
    inputSchema: { type: "object", properties: {} },
    annotations: READ_ONLY,
  },
  {
    name: "listar_articulos",
    title: "Listar artículos",
    description: "Todos los artículos (borradores y publicados) con su estado, slug, palabra clave y fecha.",
    inputSchema: { type: "object", properties: {} },
    annotations: READ_ONLY,
  },
  {
    name: "leer_articulo",
    title: "Leer un artículo",
    description: "Un artículo completo con su informe de calidad. Acepta el id o el slug.",
    inputSchema: { type: "object", properties: { id: { type: "string", description: "id o slug" } }, required: ["id"] },
    annotations: READ_ONLY,
  },
  {
    name: "buscar_fotos",
    title: "Buscar fotos reales",
    description:
      "Busca en la biblioteca de fotos reales del taller y de trabajos entregados (aprobadas por el dueño). Sin consulta devuelve todas. Devuelve URL, descripción, etiquetas y orientación.",
    inputSchema: {
      type: "object",
      properties: {
        consulta: { type: "string", description: "Palabras a buscar en la descripción y etiquetas (ej. 'navidad casa', 'bautizo')." },
        limite: { type: "integer", minimum: 1, maximum: 150, description: "Máximo de resultados (por defecto 40)." },
        incluir_referenciales: {
          type: "boolean",
          description:
            "true para incluir también las referenciales ya subidas, de Magnific y de Llampukaq, con su origen (por defecto no). Úsalo si el dueño pidió fotos referenciales o si no hay fotos reales del producto.",
        },
      },
    },
    annotations: READ_ONLY,
  },
  {
    name: "buscar_productos",
    title: "Buscar productos del catálogo",
    description:
      "Busca productos del catálogo de jandrea.art. Devuelve título, slug, ruta de la ficha, categoría, descripción y fotos reales del producto.",
    inputSchema: {
      type: "object",
      properties: {
        consulta: { type: "string", description: "Palabras a buscar (ej. 'gnomo', 'caja corazón', 'bautizo')." },
        categoria: { type: "string", description: "Opcional: slug de la categoría (ej. 'navidenos', 'cajas', 'recuerdos')." },
        limite: { type: "integer", minimum: 1, maximum: 40, description: "Máximo de resultados (por defecto 12)." },
      },
    },
    annotations: READ_ONLY,
  },
  {
    name: "ver_fotos",
    title: "Ver fotos",
    description:
      "Muestra hasta 6 fotos (miniaturas) para comprobar qué se ve antes de usarlas y describirlas. Sirve también para las vistas previas de Magnific (previewUrl).",
    inputSchema: {
      type: "object",
      properties: { urls: { type: "array", items: { type: "string" }, minItems: 1, maxItems: 6 } },
      required: ["urls"],
    },
    annotations: READ_ONLY,
  },
  {
    name: "subir_foto_stock",
    title: "Subir foto referencial de Magnific",
    description:
      "Sube al blog una foto que descargaste con el conector de Magnific (stock_download) y devuelve su URL para el artículo y el pie de foto obligatorio. Solo fotografías reales: búscala con stock_search de Magnific con content_type = \"photo\" y ai_generated = \"excluded\", y pasa aquí el valor aiGenerated que muestra Magnific (tiene que ser false). Rechaza las imágenes de IA, los enlaces que no son de Magnific y las vistas previas. Úsala solo cuando el dueño pida fotos referenciales o de stock.",
    inputSchema: {
      type: "object",
      properties: {
        id_magnific: { type: "integer", description: "id de la foto en Magnific (stock_search / stock_get)." },
        url: { type: "string", description: "Enlace que devolvió stock_download (caduca pronto: súbela enseguida). No la vista previa." },
        generada_con_ia: {
          type: "boolean",
          description: "El valor aiGenerated de esta foto en Magnific (stock_search o stock_get). Solo se acepta false.",
        },
        titulo: { type: "string", description: "Título de la foto en Magnific." },
        autor: { type: "string", description: "Autor en Magnific (stock_get → author.name): va en el pie de foto." },
        descripcion: {
          type: "string",
          description: "Lo que se ve en la foto (alt), escrito después de verla con ver_fotos. 15 a 300 caracteres.",
        },
        etiquetas: { type: "array", items: { type: "string" }, description: "2-8 etiquetas del tema (ej. 'boda', 'mesa', 'navidad')." },
      },
      required: ["id_magnific", "url", "generada_con_ia", "descripcion"],
    },
    annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: true },
  },
  {
    name: "subir_imagen_llampukaq",
    title: "Subir imagen de Llampukaq",
    description:
      "Copia al blog una imagen del almacén del dueño (https://imagenes.llampukaq.com/i/…, conector Imagenes LLK) y devuelve su URL para el artículo. Sirve para imágenes referenciales generadas con IA (pie de foto obligatorio: \"Imagen referencial\") y para fotos reales del dueño. JPG, PNG o WebP de hasta 20 MB. Si esa URL ya se subió, devuelve la que está guardada.",
    inputSchema: {
      type: "object",
      properties: {
        url: { type: "string", description: "URL exacta de la imagen: https://imagenes.llampukaq.com/i/… Cualquier otro dominio se rechaza." },
        descripcion: {
          type: "string",
          minLength: 15,
          maxLength: 300,
          description: "Lo que se ve en la imagen (alt), escrito después de mirarla. 15 a 300 caracteres.",
        },
        generada_con_ia: { type: "boolean", description: "true si la imagen está generada con IA; false solo si es una foto real del dueño." },
        titulo: { type: "string", description: "Título interno (no se publica)." },
        etiquetas: {
          type: "array",
          items: { type: "string" },
          minItems: 2,
          maxItems: 8,
          description: "2-8 etiquetas del tema (ej. 'lámpara', 'led', 'acrílico').",
        },
      },
      required: ["url", "descripcion", "generada_con_ia"],
    },
    annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: true },
  },
  {
    name: "crear_borrador",
    title: "Crear borrador",
    description:
      "Guarda un artículo nuevo como borrador (no se publica) y devuelve el informe de calidad y el enlace de vista previa. Corrige los errores con editar_borrador.",
    inputSchema: {
      type: "object",
      properties: ARTICLE_PROPS,
      required: ["slug", "title", "seoTitle", "description", "excerpt", "keyword", "coverImage", "coverAlt", "summary", "body", "faq", "products"],
    },
    annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false },
  },
  {
    name: "editar_borrador",
    title: "Editar artículo",
    description:
      "Cambia campos de un artículo (envía solo los que cambian; body se reemplaza entero). Devuelve el informe de calidad. Si el artículo ya está publicado, el cambio sale a la web en unos minutos.",
    inputSchema: {
      type: "object",
      properties: { id: { type: "string", description: "id o slug del artículo" }, ...ARTICLE_PROPS },
      required: ["id"],
    },
    annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: false },
  },
  {
    name: "publicar_articulo",
    title: "Publicar artículo",
    description:
      "Publica un borrador en jandrea.art/blog/<slug> (solo si no tiene errores) y pide un build nuevo del sitio. Úsala únicamente cuando el dueño lo haya pedido explícitamente en la conversación.",
    inputSchema: {
      type: "object",
      properties: {
        id: { type: "string", description: "id o slug del artículo" },
        el_dueno_lo_pidio: {
          type: "boolean",
          description: "true solo si el dueño pidió publicar este artículo en la conversación.",
        },
      },
      required: ["id", "el_dueno_lo_pidio"],
    },
    annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: true },
  },
  {
    name: "despublicar_articulo",
    title: "Despublicar artículo",
    description: "Retira un artículo publicado de la web (vuelve a borrador). Solo si el dueño lo pide.",
    inputSchema: { type: "object", properties: { id: { type: "string" } }, required: ["id"] },
    annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: true, openWorldHint: true },
  },
];

// ─── Herramientas ────────────────────────────────────────────────────────────

function formatReport(r: Report | undefined) {
  if (!r) return "";
  const out = [
    `Palabras: ${r.wordCount} · fotos: ${r.stats.photos} · enlaces internos: ${r.stats.internalLinks} · secciones ##: ${r.stats.h2} · FAQ: ${r.stats.faq} · productos: ${r.stats.products}`,
  ];
  out.push(r.errors.length ? `ERRORES (bloquean la publicación):\n${r.errors.map((e) => `- ${e}`).join("\n")}` : "Sin errores: se puede publicar.");
  if (r.warnings.length) out.push(`Avisos:\n${r.warnings.map((w) => `- ${w}`).join("\n")}`);
  return out.join("\n\n");
}

function articleLine(a: store.Article, t: ToolContext) {
  const url = a.status === "published" ? `${t.siteUrl}/blog/${a.slug}` : `${t.siteUrl}/blog/vista-previa?id=${a.id}`;
  return `${a.status === "published" ? "PUBLICADO" : "BORRADOR"} · id ${a.id} · /blog/${a.slug} · "${a.keyword}" · ${a.wordCount} palabras · ${url}`;
}

function resultText(r: service.Result, t: ToolContext, heading: string) {
  if (!r.article) return text(r.message || "No se pudo completar.", true);
  const a = r.article;
  const parts = [
    `${heading}: ${a.title}`,
    articleLine(a, t),
    a.status === "published"
      ? `URL pública: ${t.siteUrl}/blog/${a.slug}`
      : `Vista previa para el dueño (necesita haber entrado a /admin en ese navegador): ${t.siteUrl}/blog/vista-previa?id=${a.id}`,
  ];
  if (r.message) parts.push(r.message);
  if (r.deploy) parts.push(r.deploy.message);
  parts.push(formatReport(r.report));
  return text(parts.join("\n"), !r.ok);
}

async function searchProducts(t: ToolContext, args: Json): Promise<ToolResult> {
  const q = fold(String(args.consulta || "")).split(/\s+/).filter((w) => w.length > 1);
  const cat = String(args.categoria || "").trim();
  const limit = Math.min(Math.max(Number(args.limite) || 12, 1), 40);
  const all = await store.catalogProducts(t.env.DB);
  const scored = all
    .filter((p) => !cat || p.categorySlug === cat)
    .map((p) => {
      const hay = fold(`${p.title} ${p.category} ${p.description}`);
      const title = fold(p.title);
      const score = q.reduce((s, w) => s + (title.includes(w) ? 3 : hay.includes(w) ? 1 : 0), 0);
      return { p, score };
    })
    .filter((x) => !q.length || x.score > 0)
    .sort((a, b) => b.score - a.score || a.p.title.localeCompare(b.p.title))
    .slice(0, limit);
  const photos = await store.productPhotos(t.env.DB, scored.map((x) => x.p.id));
  const items = scored.map(({ p }) => ({
    titulo: p.title,
    slug: p.slug,
    ruta: p.path,
    categoria: `${p.category} (/categoria/${p.categorySlug})`,
    descripcion: p.description.slice(0, 220),
    fotos: (photos.get(p.id) || []).slice(0, 4),
  }));
  if (!items.length) {
    const cats = await store.catalogCategories(t.env.DB);
    return text(`Sin resultados. Categorías disponibles: ${cats.map((c) => c.slug).join(", ")}`);
  }
  return text(JSON.stringify({ total: items.length, productos: items }, null, 1));
}

/** Marca de una foto referencial (de dónde salió), o undefined si es del taller. */
function referenceOrigin(source: string | null) {
  if (stock.isStockSource(source)) return { referencial: true, origen: "magnific" };
  const llk = llampukaq.parseSource(source);
  return llk ? { referencial: true, origen: "llampukaq", generada_con_ia: llk.ai, url_origen: llk.url } : undefined;
}

async function searchPhotos(t: ToolContext, args: Json): Promise<ToolResult> {
  const q = fold(String(args.consulta || "")).split(/\s+/).filter((w) => w.length > 1);
  const limit = Math.min(Math.max(Number(args.limite) || 40, 1), 150);
  const withStock = args.incluir_referenciales === true;
  const photos = (await store.listPhotos(t.env.DB, { approvedOnly: true })).filter(
    (p) => withStock || !referenceOrigin(p.source)
  );
  const scored = photos
    .map((p) => {
      const hay = fold(`${p.alt} ${p.tags.join(" ")}`);
      const score = q.reduce((s, w) => s + (p.tags.some((tag) => fold(tag) === w) ? 3 : hay.includes(w) ? 1 : 0), 0);
      return { p, score };
    })
    .filter((x) => !q.length || x.score > 0)
    .sort((a, b) => b.score - a.score)
    .slice(0, limit)
    .map(({ p }) => ({
      id: p.id,
      url: p.url,
      descripcion: p.alt,
      etiquetas: p.tags,
      orientacion: p.width && p.height ? (p.width > p.height * 1.1 ? "horizontal" : p.height > p.width * 1.1 ? "vertical" : "cuadrada") : "desconocida",
      ...referenceOrigin(p.source),
      nota: p.notes || undefined,
    }));
  if (!scored.length) return text("No hay fotos con esas palabras. Prueba otra consulta o llama sin consulta para ver todas.");
  return text(JSON.stringify({ total: scored.length, fotos: scored }, null, 1));
}

async function uploadStockPhoto(t: ToolContext, args: Json): Promise<ToolResult> {
  const id = Number(args.id_magnific);
  if (!Number.isInteger(id) || id <= 0) return text("Pasa id_magnific: el id numérico de la foto en Magnific.", true);
  const alt = String(args.descripcion || "").trim().replace(/\s+/g, " ").slice(0, 300);
  if (alt.length < 15) return text("Escribe lo que se ve en la foto (descripcion, mínimo 15 caracteres). Mírala antes con ver_fotos.", true);
  const clean = (v: unknown, max: number) => String(v ?? "").trim().replace(/\s+/g, " ").slice(0, max) || null;
  const tags = (Array.isArray(args.etiquetas) ? args.etiquetas : [])
    .map((x) => fold(String(x)).trim())
    .filter(Boolean)
    .slice(0, 10);
  try {
    const r = await stock.uploadStockPhoto(t.env, t.origin, {
      id,
      url: String(args.url || "").trim(),
      aiGenerated: args.generada_con_ia,
      title: clean(args.titulo, 200),
      author: clean(args.autor, 80),
      alt,
      tags,
    });
    const p = r.photo;
    return text(
      [
        r.reused ? "Ya estaba en la biblioteca del blog (no se volvió a subir)." : "Foto subida a la biblioteca del blog.",
        `URL para el artículo: ${p.url}`,
        `Descripción guardada: ${p.alt}`,
        p.width && p.height ? `Tamaño: ${p.width} × ${p.height}` : "",
        `Pie de foto OBLIGATORIO: "${r.caption}"`,
        `Úsala así, sola en su línea: ![${p.alt}](${p.url} "${r.caption}")`,
        "Es una foto referencial: solo para ambiente o contexto, nunca de portada ni presentada como trabajo de Jandrea.",
      ]
        .filter(Boolean)
        .join("\n")
    );
  } catch (err) {
    if (err instanceof stock.StockError) return text(err.message, true);
    throw err;
  }
}

async function uploadLlampukaqImage(t: ToolContext, args: Json): Promise<ToolResult> {
  const clean = (v: unknown) => String(v ?? "").trim().replace(/\s+/g, " ");
  const alt = clean(args.descripcion);
  if (alt.length < 15 || alt.length > 300)
    return text(`Escribe lo que se ve en la imagen (descripcion) en 15 a 300 caracteres; tiene ${alt.length}.`, true);
  if (typeof args.generada_con_ia !== "boolean")
    return text("Falta generada_con_ia: true si la imagen está generada con IA, false si es una foto real del dueño.", true);
  const tags = (Array.isArray(args.etiquetas) ? args.etiquetas : []).map((x) => fold(String(x)).trim()).filter(Boolean);
  if (args.etiquetas !== undefined && (tags.length < 2 || tags.length > 8)) return text("Pasa entre 2 y 8 etiquetas, o ninguna.", true);
  try {
    const { photo: p, reused } = await llampukaq.uploadLlampukaqImage(t.env, t.origin, {
      url: clean(args.url),
      ai: args.generada_con_ia,
      title: clean(args.titulo).slice(0, 200) || null,
      alt,
      tags,
    });
    const ai = llampukaq.parseSource(p.source)?.ai ?? args.generada_con_ia;
    const lines = [
      reused ? "Esa imagen ya estaba en el blog (no se volvió a subir)." : "Imagen subida a la biblioteca del blog.",
      `URL para el artículo: ${p.url}`,
      `Descripción guardada: ${p.alt}`,
      `Tamaño: ${p.width} × ${p.height}`,
      `Origen: llampukaq · referencial: sí · generada con IA: ${ai ? "sí" : "no"}`,
    ];
    if (ai !== args.generada_con_ia)
      lines.push(
        `OJO: está guardada como ${ai ? "generada con IA" : "foto real"} y ahora dices lo contrario. Vale lo guardado; para corregirlo, el dueño la borra en /admin y se vuelve a subir.`
      );
    if (ai)
      lines.push(
        `Pie de foto OBLIGATORIO en el cuerpo: "${llampukaq.AI_CAPTION}"`,
        `Úsala así, sola en su línea: ![${p.alt}](${p.url} "${llampukaq.AI_CAPTION}")`,
        "Puede ir de portada (el informe lo avisa). Nunca la describas como un trabajo entregado."
      );
    else lines.push("Sin pie de foto obligatorio.", `Úsala así, sola en su línea: ![${p.alt}](${p.url})`);
    return text(lines.join("\n"));
  } catch (err) {
    if (err instanceof llampukaq.LlampukaqError) return text(err.message, true);
    throw err;
  }
}

/** Miniatura en base64 para que Claude vea la foto. */
async function thumbnail(t: ToolContext, url: string): Promise<ToolContent> {
  let bytes: ArrayBuffer | null = null;
  let mime = "image/jpeg";
  // Fotos del blog en R2: la miniatura guardada al importarlas ("…-thumb.jpg").
  const m = url.match(/\/blog-photos\/file\/(blog-[a-z0-9-]+)\.(jpg|png|webp)$/);
  if (m) {
    const thumb = await t.env.MY_BUCKET.get(`${m[1]}-thumb.jpg`);
    if (thumb) bytes = await thumb.arrayBuffer();
  }
  // El resto (y las fotos subidas desde /admin, sin miniatura): reducidas por el proxy de imágenes.
  const local = /^http:\/\/(localhost|127\.0\.0\.1)[:/]/.test(url);
  if (!bytes && !local) {
    const proxied = `https://images.llampukaq.com/v1/images?url=${url}&output=jpeg&w=640&q=70`;
    const res = await fetch(proxied).catch(() => null);
    if (res?.ok) {
      bytes = await res.arrayBuffer();
      mime = res.headers.get("Content-Type") || mime;
    }
  }
  // Si el proxy falla (p. ej. vistas previas de Magnific): la imagen directa, si es pequeña.
  if (!bytes && !m && /^https:\/\//.test(url)) {
    const res = await fetch(url).catch(() => null);
    const type = res?.ok ? res.headers.get("Content-Type") || "" : "";
    if (res?.ok && type.startsWith("image/") && Number(res.headers.get("Content-Length") || 0) <= 1_500_000) {
      const buf = await res.arrayBuffer();
      if (buf.byteLength <= 1_500_000) {
        bytes = buf;
        mime = type;
      }
    }
  }
  // Solo en local (el proxy no llega a localhost): el original de R2.
  if (!bytes && m && local) {
    const obj = await t.env.MY_BUCKET.get(`${m[1]}.${m[2]}`);
    if (obj) {
      bytes = await obj.arrayBuffer();
      mime = obj.httpMetadata?.contentType || mime;
    }
  }
  if (!bytes) return { type: "text", text: `No se pudo cargar ${url}` };
  const arr = new Uint8Array(bytes);
  let bin = "";
  for (let i = 0; i < arr.length; i += 0x8000) bin += String.fromCharCode(...arr.subarray(i, i + 0x8000));
  return { type: "image", data: btoa(bin), mimeType: mime.split(";")[0] };
}

async function callTool(name: string, args: Json, t: ToolContext): Promise<ToolResult> {
  const db = t.env.DB;
  switch (name) {
    case "leer_guia": {
      const [articles, cats] = await Promise.all([
        store.listArticles(db, { publishedOnly: false }),
        store.catalogCategories(db),
      ]);
      const list = articles.length ? articles.map((a) => `- ${articleLine(a, t)}`).join("\n") : "- (todavía no hay artículos)";
      return text(
        `${GUIDE}\n\n## Artículos existentes\n${list}\n\n## Categorías del catálogo (rutas /categoria/<slug>)\n${cats
          .filter((c) => !GUIDE_HIDDEN_CATEGORIES.includes(c.slug))
          .map((c) => `- ${c.title}: ${c.path}`)
          .join("\n")}`
      );
    }
    case "listar_articulos": {
      const articles = await store.listArticles(db, { publishedOnly: false });
      return text(articles.length ? articles.map((a) => `- ${a.title}\n  ${articleLine(a, t)}`).join("\n") : "Todavía no hay artículos.");
    }
    case "leer_articulo": {
      const r = await service.checkArticle(t.env, String(args.id || ""), { origin: t.origin });
      if (!r.article) return text(r.message || "Artículo no encontrado.", true);
      const { body, ...meta } = r.article;
      return text(`${JSON.stringify(meta, null, 1)}\n\n--- body ---\n${body}\n\n--- informe ---\n${formatReport(r.report)}`);
    }
    case "buscar_fotos":
      return searchPhotos(t, args);
    case "buscar_productos":
      return searchProducts(t, args);
    case "ver_fotos": {
      const urls = (Array.isArray(args.urls) ? args.urls : []).map(String).slice(0, 6);
      if (!urls.length) return text("Pasa entre 1 y 6 URLs.", true);
      const content: ToolContent[] = [];
      for (const u of urls) {
        content.push({ type: "text", text: u });
        content.push(await thumbnail(t, u));
      }
      return { content };
    }
    case "subir_foto_stock":
      return uploadStockPhoto(t, args);
    case "subir_imagen_llampukaq":
      return uploadLlampukaqImage(t, args);
    case "crear_borrador": {
      const r = await service.createArticle(t.env, args, { origin: t.origin, createdBy: "claude" });
      return resultText(r, t, "Borrador creado");
    }
    case "editar_borrador": {
      const { id, ...fields } = args;
      const r = await service.updateArticle(t.env, String(id || ""), fields, { origin: t.origin });
      return resultText(r, t, "Artículo actualizado");
    }
    case "publicar_articulo": {
      if (args.el_dueno_lo_pidio !== true) {
        return text("No publicado: publica solo cuando el dueño lo pida explícitamente. Muéstrale la vista previa y pregúntale.", true);
      }
      const r = await service.publishArticle(t.env, String(args.id || ""), { origin: t.origin });
      return resultText(r, t, r.ok ? "Artículo publicado" : "No se publicó");
    }
    case "despublicar_articulo": {
      const r = await service.unpublishArticle(t.env, String(args.id || ""));
      return resultText(r, t, "Artículo despublicado");
    }
    default:
      throw new RpcError(-32602, `Herramienta desconocida: ${name}`);
  }
}

// ─── JSON-RPC ────────────────────────────────────────────────────────────────

class RpcError extends Error {
  constructor(public code: number, message: string) {
    super(message);
  }
}

async function dispatch(msg: RpcRequest, t: ToolContext): Promise<unknown> {
  switch (msg.method) {
    case "initialize": {
      const requested = String(msg.params?.protocolVersion || "");
      return {
        protocolVersion: /^\d{4}-\d{2}-\d{2}$/.test(requested) ? requested : DEFAULT_PROTOCOL,
        capabilities: { tools: { listChanged: false } },
        serverInfo: SERVER_INFO,
        instructions: SERVER_INSTRUCTIONS,
      };
    }
    case "ping":
      return {};
    case "tools/list":
      return { tools: TOOLS };
    case "tools/call": {
      const name = String(msg.params?.name || "");
      const args = (msg.params?.arguments || {}) as Json;
      if (!TOOLS.some((tool) => tool.name === name)) throw new RpcError(-32602, `Herramienta desconocida: ${name}`);
      try {
        return await callTool(name, args, t);
      } catch (err) {
        if (err instanceof RpcError) throw err;
        console.error("[mcp] tool", name, err);
        return text(`Error interno al ejecutar ${name}. Intenta de nuevo en unos segundos.`, true);
      }
    }
    case "resources/list":
      return { resources: [] };
    case "prompts/list":
      return { prompts: [] };
    default:
      throw new RpcError(-32601, `Método no soportado: ${msg.method}`);
  }
}

export async function handleMcp(request: Request, env: Bindings): Promise<Response> {
  if (request.method === "GET" || request.method === "DELETE") {
    return new Response("Este servidor MCP no usa sesiones ni SSE: envía POST.", { status: 405, headers: { Allow: "POST" } });
  }
  if (request.method !== "POST") return new Response(null, { status: 405, headers: { Allow: "POST" } });

  let payload: unknown;
  try {
    payload = await request.json();
  } catch {
    return Response.json({ jsonrpc: "2.0", id: null, error: { code: -32700, message: "JSON inválido" } }, { status: 400 });
  }

  const t: ToolContext = {
    env,
    origin: service.apiOrigin(env, request.url),
    siteUrl: env.SITE_URL || "https://jandrea.art",
  };
  const batch = Array.isArray(payload);
  const messages = (batch ? payload : [payload]) as RpcRequest[];
  const responses: unknown[] = [];
  for (const msg of messages) {
    const isNotification = msg?.id === undefined || msg?.id === null;
    if (!msg || msg.jsonrpc !== "2.0" || typeof msg.method !== "string") {
      if (!isNotification) responses.push({ jsonrpc: "2.0", id: msg?.id ?? null, error: { code: -32600, message: "Petición inválida" } });
      continue;
    }
    if (isNotification) continue; // notifications/initialized, notifications/cancelled…
    try {
      responses.push({ jsonrpc: "2.0", id: msg.id, result: await dispatch(msg, t) });
    } catch (err) {
      const code = err instanceof RpcError ? err.code : -32603;
      const message = err instanceof Error ? err.message : "Error interno";
      responses.push({ jsonrpc: "2.0", id: msg.id, error: { code, message } });
    }
  }
  if (!responses.length) return new Response(null, { status: 202 });
  return Response.json(batch ? responses : responses[0]);
}
