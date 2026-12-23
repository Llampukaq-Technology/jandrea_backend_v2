/**
 * ERPNext → catálogo de la tienda. Funciones puras (sin red ni bindings).
 *
 * Cómo se lee cada dato:
 *   Item sin variantes        → producto con una sola opción
 *   Item con has_variants     → producto; cada Item con variant_of es una opción
 *   custom_archivos           → fotos (tipo Imagen, "mostrar"), en el orden de la tabla
 *   Color / Largo / Ancho / Alto → color y medidas; otro atributo → texto de la opción
 *   Tipo de producto / Ideal para / Color → filtros de la tienda, siempre del Item padre
 *   Item Price (B2C)          → precio; sin él, standard_rate
 *   custom_precio_base        → precio anterior (tachado)
 *   Etiquetas (_user_tags)    → etiquetas, colecciones, "recomendado", "nocolors"…
 *   Etiqueta "agotado"        → sin stock
 */
import { cleanRichText } from "./richText";
import { fold, formatWords } from "../blog/markdown";
import { IMPORT_CUTOFF, legacyCategories, legacyProducts } from "./legacy";
import {
  Category,
  ErpData,
  ErpItem,
  ErpItemAttribute,
  ErpItemFile,
  ErpItemPrice,
  Product,
  ProductVariant,
  Snapshot,
  WebBanner,
  WebCatalog,
} from "./types";

/** Subirla rehace la copia al publicar la API, sin esperar al cron (src/erp/sync.ts). */
export const SNAPSHOT_VERSION = 3;
const SOLD_OUT_TAG = "agotado";

export interface TransformOptions {
  empresa: string;
  /** Convierte un adjunto de ERPNext en URL pública; null si no se puede publicar. */
  fileUrl: (value: string | null) => string | null;
  /** Etiquetas tal como las escriben las colecciones ("graduacion", "3dCustom"). */
  knownTags: string[];
  now: Date;
}

// ─── Utilidades ──────────────────────────────────────────────────────────────

/** Fecha de Frappe (hora de Ecuador, sin zona) → ISO 8601 en UTC. */
export function frappeDate(value: string | null | undefined): string | null {
  if (!value) return null;
  const m = /^(\d{4}-\d{2}-\d{2})(?:[ T](\d{2}:\d{2}:\d{2})(?:\.(\d{1,3}))?)?/.exec(value);
  if (!m) return null;
  const d = new Date(`${m[1]}T${m[2] || "00:00:00"}.${(m[3] || "0").padEnd(3, "0")}-05:00`);
  return Number.isNaN(d.getTime()) ? null : d.toISOString();
}

const ENTITIES: Record<string, string> = {
  amp: "&", lt: "<", gt: ">", quot: '"', apos: "'", nbsp: " ",
  aacute: "á", eacute: "é", iacute: "í", oacute: "ó", uacute: "ú", ntilde: "ñ", uuml: "ü",
  Aacute: "Á", Eacute: "É", Iacute: "Í", Oacute: "Ó", Uacute: "Ú", Ntilde: "Ñ", Uuml: "Ü",
  iquest: "¿", iexcl: "¡", deg: "°", ndash: "–", mdash: "—", hellip: "…", bull: "•",
};

/** Text Editor de Frappe (HTML) → texto con saltos de línea, que es lo que pinta la ficha. */
export function htmlToText(html: string | null): string {
  if (!html) return "";
  return html
    .replace(/<(style|script)[\s\S]*?<\/\1>/gi, "")
    .replace(/\s*\n\s*/g, " ")
    .replace(/<li[^>]*>/gi, "• ")
    .replace(/<br\s*\/?>/gi, "\n")
    .replace(/<\/(p|div|li|h[1-6]|tr|ul|ol)>/gi, "\n")
    .replace(/<[^>]+>/g, "")
    .replace(/&(#x[0-9a-f]+|#\d+|[a-z]+);/gi, (all, code: string) => {
      if (code[0] !== "#") return ENTITIES[code] ?? all;
      const n = code[1].toLowerCase() === "x" ? parseInt(code.slice(2), 16) : parseInt(code.slice(1), 10);
      return n > 0 && n <= 0x10ffff ? String.fromCodePoint(n) : "";
    })
    .replace(/[^\S\n]+/g, " ")
    .replace(/ ?\n ?/g, "\n")
    .replace(/\n{3,}/g, "\n\n")
    .trim();
}

/** "Cajas - Jandrea" → "Cajas": ERPNext lleva el nombre de la empresa como sufijo. */
export function withoutCompany(name: string, empresa: string): string {
  const suffix = ` - ${empresa}`.toLowerCase();
  return (name.toLowerCase().endsWith(suffix) ? name.slice(0, -suffix.length) : name).trim();
}

const groupBy = <T>(rows: T[], key: (row: T) => string) => {
  const map = new Map<string, T[]>();
  for (const row of rows) {
    const k = key(row);
    const list = map.get(k);
    if (list) list.push(row);
    else map.set(k, [row]);
  }
  return map;
};

const byRow = (a: { fila: number | null }, b: { fila: number | null }) => (a.fila ?? 0) - (b.fila ?? 0);
const money = (n: number | null | undefined) => Math.max(0, Math.round((Number(n) || 0) * 100) / 100);

// ─── Colores y atributos ─────────────────────────────────────────────────────

/** Colores que el frontend no conoce por nombre (lib/product.ts → resolveSwatch). */
const HEX: Record<string, string> = {
  amarillo: "#facc15",
  naranja: "#f97316",
  cafe: "#6f4e37",
  sahara: "#d9b382",
  "acrilico tomate": "#f97316",
  "acrilico piel": "#f1c7a5",
  "acrilico azul": "#2563eb",
  "acrilico amarillo": "#facc15",
  "acrilico rosado": "#f4a6c1",
};

/** "PLA Rojo" → "plarojo", "Crudo" → "crudo", "Café" → "#6f4e37". */
export function colorKey(value: string): string {
  const k = fold(value).trim().replace(/\s+/g, " ");
  return HEX[k] ?? (k.startsWith("pla ") ? k.replace(/ /g, "") : k);
}

interface Attributes {
  tipo: string | null;
  /** Se pueden repetir: una fila por valor. */
  idealPara: string[];
  colores: string[];
  color: string | null;
  largo: number | null;
  ancho: number | null;
  alto: number | null;
  /** Otros atributos (Material, Peso…): se muestran como texto de la opción. */
  other: string[];
}

function readAttributes(rows: ErpItemAttribute[], empresa: string): Attributes {
  const out: Attributes = {
    tipo: null,
    idealPara: [],
    colores: [],
    color: null,
    largo: null,
    ancho: null,
    alto: null,
    other: [],
  };
  for (const row of [...rows].sort(byRow)) {
    const value = String(row.value ?? "").trim();
    if (!row.attribute || !value) continue;
    const name = fold(withoutCompany(row.attribute, empresa));
    if (name === "tipo de producto") out.tipo ??= withoutCompany(value, empresa);
    else if (name === "ideal para") out.idealPara.push(withoutCompany(value, empresa));
    else if (name === "color") {
      out.color = value;
      out.colores.push(value);
    }
    else if (name === "largo" || name === "ancho" || name === "alto") {
      out[name] = Number(value.replace(",", ".")) || null;
    } else out.other.push(value);
  }
  return out;
}

const sizeText = (a: Attributes) => {
  const parts = [a.largo, a.ancho, a.alto].filter((n): n is number => n !== null);
  return parts.length ? `${parts.join(" × ")} cm` : "";
};

// ─── Productos ───────────────────────────────────────────────────────────────

/** Precio vigente de la lista (sin precios de un cliente concreto); el más reciente gana. */
function currentPrices(prices: ErpItemPrice[], now: Date): Map<string, number> {
  const today = new Date(now.getTime() - 5 * 3600_000).toISOString().slice(0, 10); // Quito
  const best = new Map<string, ErpItemPrice>();
  const rank = (p: ErpItemPrice) => `${p.valid_from || ""}|${p.modified}`;
  for (const p of prices) {
    if (p.customer || !(Number(p.price_list_rate) > 0)) continue;
    if ((p.valid_from && p.valid_from > today) || (p.valid_upto && p.valid_upto < today)) continue;
    const prev = best.get(p.item_code);
    if (!prev || rank(p) > rank(prev)) best.set(p.item_code, p);
  }
  return new Map([...best].map(([code, p]) => [code, Number(p.price_list_rate)]));
}

function imagesOf(item: ErpItem, files: ErpItemFile[], fileUrl: TransformOptions["fileUrl"]): string[] {
  const fromTable = [...files]
    .sort(byRow)
    .filter((f) => f.tipo === "Imagen" && f.mostrar)
    .map((f) => f.archivo);
  // Sin filas en "Archivos", los campos de imagen del propio Item.
  const list = fromTable.length
    ? fromTable
    : [item.image, item.custom_imagen_2, item.custom_imagen_3, item.custom_imagen_4];
  return [...new Set(list.map(fileUrl).filter((u): u is string => !!u))];
}

function buildProducts(data: ErpData, categories: Category[], opts: TransformOptions, warn: (m: string) => void) {
  const files = groupBy(data.files.filter((f) => f.archivo), (f) => f.name);
  const attributes = groupBy(data.attributes.filter((a) => a.attribute), (a) => a.name);
  const prices = currentPrices(data.prices, opts.now);
  const children = groupBy(data.items.filter((i) => i.variant_of), (i) => i.variant_of!);
  const categoryByTitle = new Map(categories.map((c) => [fold(c.title), c.id]));
  const canonicalTag = new Map(opts.knownTags.map((t) => [fold(t).trim(), t]));

  const products: (Product & { order: number })[] = [];
  for (const item of data.items) {
    if (item.variant_of) continue;
    const title = (item.item_name || "").trim();
    if (!formatWords(title)) {
      warn(`${item.name}: sin nombre, no se publica`);
      continue;
    }
    const legacy = legacyProducts.get(item.name);
    const id = legacy?.id ?? item.name;

    // Orden de creación = orden en que se cargaron las opciones.
    const options = item.has_variants
      ? [...(children.get(item.name) ?? [])].sort((a, b) => a.creation.localeCompare(b.creation))
      : [item];
    if (!options.length) {
      warn(`${item.name} (${title}): tiene variantes activadas pero ninguna publicada, no se publica`);
      continue;
    }

    const read = options.map((o) => readAttributes(attributes.get(o.name) ?? [], opts.empresa));
    const colorCount = new Map<string | null, number>();
    for (const a of read) colorCount.set(a.color, (colorCount.get(a.color) ?? 0) + 1);
    const own = readAttributes(attributes.get(item.name) ?? [], opts.empresa);
    const others = read.map((a) => a.other.join(" · "));
    const sizes = read.map(sizeText);
    const varies = (values: unknown[]) => new Set(values).size > 1;

    const variants: ProductVariant[] = options.map((o, i) => {
      const a = read[i];
      // Nombre de la opción. Si el color no se repite, la opción es su color (la
      // web lo muestra con su círculo) más el diseño si cambia. Si se repite, solo
      // lo que la distingue de las demás: "Momia", "10 × 15 cm"…
      const ambiguous = options.length > 1 && colorCount.get(a.color)! > 1;
      const distinct = [
        varies(others) ? others[i] : "",
        ambiguous && varies(sizes) ? sizes[i] : "",
        ambiguous && varies(read.map((r) => r.color)) ? a.color : "",
      ].filter(Boolean);
      const label =
        options.length < 2 ? a.other : distinct.length || !ambiguous ? distinct : [a.color, sizes[i], ...a.other];
      let images = imagesOf(o, files.get(o.name) ?? [], opts.fileUrl);
      if (!images.length && o !== item && i === 0) {
        images = imagesOf(item, files.get(item.name) ?? [], opts.fileUrl);
      }
      const price = money(prices.get(o.name) ?? o.standard_rate);
      if (!price) warn(`${o.name} (${title}): sin precio, sale "Precio en proforma"`);
      return {
        id: o.name,
        productoId: id,
        description: label.filter(Boolean).join(" · ") || null,
        sizes_x: a.largo,
        sizes_y: a.ancho,
        sizes_z: a.alto,
        precioDocena: null,
        price,
        priceWithoutOff: money(o.custom_precio_base),
        images: images.map((src, n) => ({
          id: `${o.name}-${n + 1}`,
          src,
          isVideo: null,
          needContrast: null,
          variantId: o.name,
        })),
        colors: a.color
          ? [{ id: `${o.name}-color`, name: a.color, color: colorKey(a.color), variantId: o.name }]
          : [],
      };
    });
    if (!variants.some((v) => v.images.length)) warn(`${item.name} (${title}): sin fotos`);

    const group = withoutCompany(item.item_group || "", opts.empresa);
    const categoryId = categoryByTitle.get(fold(group)) ?? "";
    if (!categoryId) warn(`${item.name} (${title}): su grupo "${item.item_group}" no es una categoría de la tienda`);

    const tags = [
      ...new Set(
        (item._user_tags || "")
          .split(",")
          .map((t) => t.trim())
          .filter(Boolean)
          .map((t) => canonicalTag.get(fold(t)) ?? t)
      ),
    ];
    const text = htmlToText(item.description);
    const modified = frappeDate(item.modified) ?? opts.now.toISOString();

    products.push({
      id,
      identificador: item.name,
      title,
      // ERPNext copia el nombre en la descripción cuando se deja vacía.
      description: fold(text) === fold(title) ? "" : text,
      ficha: cleanRichText(item.custom_ficha_ecommerce, opts.fileUrl),
      categoryId,
      price: variants[0].price,
      inStock: !tags.some((t) => fold(t) === SOLD_OUT_TAG),
      isPrivate: false,
      cantidad: null,
      productId: null,
      docena: null,
      createdAt: legacy?.createdAt ?? frappeDate(item.creation) ?? modified,
      updatedAt: legacy && modified < IMPORT_CUTOFF ? legacy.updatedAt : modified,
      tipo: own.tipo,
      idealPara: [...new Set(own.idealPara)],
      colores: [...new Set([own, ...read].flatMap((a) => a.colores))],
      topicTags: tags.map((tag, n) => ({ id: `${item.name}-tag-${n + 1}`, tag, productoId: id })),
      variants,
      order: legacy?.order ?? Number.MAX_SAFE_INTEGER,
    });
  }

  // El orden decide qué producto se queda la URL si dos títulos dan la misma.
  products.sort(
    (a, b) =>
      a.order - b.order ||
      a.createdAt.localeCompare(b.createdAt) ||
      a.identificador.localeCompare(b.identificador)
  );
  return products.map(({ order: _order, ...p }) => p as Product);
}

// ─── Categorías ──────────────────────────────────────────────────────────────

function buildCategories(data: ErpData, opts: TransformOptions): Category[] {
  const saved = new Map(legacyCategories.map((c, order) => [fold(c.title), { ...c, order }]));
  return data.groups
    .filter((g) => !g.is_group && fold(g.name) !== fold(opts.empresa))
    .map((g) => {
      const title = withoutCompany(g.name, opts.empresa);
      const old = saved.get(fold(title));
      // Lo que se llene en el Item Group manda sobre los textos guardados.
      return {
        id: old?.id ?? formatWords(title),
        seoTitle: htmlToText(g.description) || old?.seoTitle || title,
        categoryId: old?.categoryId ?? formatWords(title),
        position: old?.position ?? 99,
        img: opts.fileUrl(g.image) ?? old?.img ?? "",
        foto: opts.fileUrl(g.image),
        imagenPrefijo: (g.website_title || "").trim() || old?.imagenPrefijo || "",
        title: old?.title ?? title,
        order: old?.order ?? 999,
      };
    })
    .filter((c) => c.id)
    .sort((a, b) => a.position - b.position || a.order - b.order || a.title.localeCompare(b.title))
    .map(({ order: _order, ...c }) => c);
}

// ─── Banners y catálogos ─────────────────────────────────────────────────────

/** Ruta interna o URL http(s). Cualquier otra cosa ("javascript:"…) se descarta. */
const safeLink = (value: string | null) => {
  const s = (value || "").trim();
  return /^https?:\/\//i.test(s) || /^\/(?!\/)/.test(s) ? s : null;
};

function buildBanners(data: ErpData, opts: TransformOptions, warn: (m: string) => void): WebBanner[] {
  const out: WebBanner[] = [];
  for (const b of data.banners) {
    const image = opts.fileUrl(b.image);
    if (!image) {
      if (b.enabled) warn(`Banner ${b.name} (${b.title}): sin imagen pública, no se muestra`);
      continue;
    }
    out.push({
      id: b.name,
      title: b.title,
      alt: (b.alt_text || b.title || "Banner de Jandrea Art").trim(),
      image,
      imageMobile: opts.fileUrl(b.mobile_image),
      link: safeLink(b.link_url),
      openInNewTab: !!b.open_in_new_tab,
      position: b.sort_order ?? 0,
      isActive: !!b.enabled,
      startsAt: frappeDate(b.publish_from),
      endsAt: frappeDate(b.publish_to),
      createdAt: frappeDate(b.creation)!,
      updatedAt: frappeDate(b.modified)!,
    });
  }
  return out.sort((a, b) => a.position - b.position || a.id.localeCompare(b.id));
}

/** "Catálogo del día del padre" → "dia-del-padre" (igual que jandrea/lib/catalogs.js). */
export function catalogSlug(title: string): string {
  const short = title.trim().replace(/^cat[aá]logos?\s+(?:(?:de|del|de la)\s+)?/i, "");
  return formatWords(short) || formatWords(title);
}

/** `source` queda vacío: lo resuelve la sincronización (src/erp/sync.ts). */
function buildCatalogs(data: ErpData, opts: TransformOptions, warn: (m: string) => void): WebCatalog[] {
  const seen = new Set<string>();
  return [...data.catalogs]
    .sort((a, b) => (a.sort_order ?? 0) - (b.sort_order ?? 0) || a.name.localeCompare(b.name))
    .flatMap((c) => {
      const title = (c.title || "").trim();
      const slug = catalogSlug(title);
      const file = opts.fileUrl(c.file);
      if (!slug || !file) {
        if (c.enabled) warn(`Catálogo ${c.name} (${title}): sin archivo público, no se muestra`);
        return [];
      }
      if (c.enabled && seen.has(slug)) {
        warn(`Catálogo ${c.name} (${title}): repite la URL /catalogos/${slug}.pdf, no se muestra`);
        return [];
      }
      if (c.enabled) seen.add(slug);
      return [
        {
          id: c.name,
          title,
          description: (c.description || "").trim(),
          slug,
          icon: (c.icon || "").trim() || null,
          coverImage: opts.fileUrl(c.cover_image),
          file,
          source: "",
          position: c.sort_order ?? 0,
          isActive: !!c.enabled,
          startsAt: frappeDate(c.publish_from),
          endsAt: frappeDate(c.publish_to),
          createdAt: frappeDate(c.creation)!,
          updatedAt: frappeDate(c.modified)!,
        },
      ];
    });
}

// ─── Todo junto ──────────────────────────────────────────────────────────────

export function transform(data: ErpData, opts: TransformOptions): Omit<Snapshot, "hash"> {
  const warnings: string[] = [];
  const warn = (m: string) => warnings.push(m);
  const categories = buildCategories(data, opts);
  return {
    version: SNAPSHOT_VERSION,
    empresa: opts.empresa,
    syncedAt: opts.now.toISOString(),
    products: buildProducts(data, categories, opts, warn),
    categories,
    banners: buildBanners(data, opts, warn),
    catalogs: buildCatalogs(data, opts, warn),
    warnings,
  };
}
