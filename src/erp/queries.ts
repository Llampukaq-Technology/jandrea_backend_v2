/**
 * Filtros, orden, paginación y formas de respuesta de los productos. Las formas
 * son las mismas que devolvía la base de datos anterior: el frontend no cambia.
 */
import { Context } from "hono";
import { fold } from "../blog/markdown";
import { Product, ProductVariant } from "./types";

/**
 * El frontend descarta la primera foto de cada opción en los listados: antes
 * era el recorte transparente (main.png). ERPNext solo guarda fotos reales, así
 * que se repite la primera para que no se pierda ninguna.
 */
export const withCutout = (v: ProductVariant) => (v.images.length ? [v.images[0], ...v.images] : []);

const CARD_IMAGES = 3; // "recorte" + 2 fotos: la tarjeta usa la 2ª foto en el hover

/** Sin la ficha larga: solo la lleva la página del producto. */
const base = ({ variants: _v, topicTags: _t, ficha: _f, ...p }: Product) => p;

/** Tarjeta: recomendados, nuevos, recientes, similares y búsqueda. */
export const toCard = (p: Product) => ({
  ...base(p),
  topicTags: p.topicTags,
  variants: p.variants.map((v) => ({
    price: v.price,
    priceWithoutOff: v.priceWithoutOff,
    images: withCutout(v).slice(0, CARD_IMAGES).map(({ src }) => ({ src })),
  })),
});

/** Listado por categoría: solo la primera opción, con su primer color. */
export const toCategoryItem = (p: Product) => ({
  ...base(p),
  variants: p.variants.slice(0, 1).map((v) => ({
    ...v,
    colors: v.colors.slice(0, 1),
    images: withCutout(v).slice(0, CARD_IMAGES),
  })),
});

/** Listado de una colección: todas las opciones, sin colores. */
export const toCollectionItem = (p: Product) => ({
  ...base(p),
  variants: p.variants.map(({ colors: _c, ...v }) => ({
    ...v,
    images: withCutout(v as ProductVariant).slice(0, CARD_IMAGES),
  })),
});

/** Ficha completa. `skip` = imágenes que se saltan por opción (1 = sin "recorte"). */
export const toFull = (p: Product, skip: number) => ({
  ...base(p),
  ficha: p.ficha ?? null,
  topicTags: p.topicTags,
  variants: p.variants.map((v) => ({ ...v, images: withCutout(v).slice(skip) })),
});

type Direction = string | undefined;
const isDirection = (d: Direction) => d === "asc" || d === "desc";

/** Ordena por los campos pedidos, en orden de prioridad. Sin ninguno, deja el orden de la tienda. */
export function sortProducts(
  list: Product[],
  criteria: { field: "updatedAt" | "createdAt" | "price"; direction: Direction }[]
): Product[] {
  const active = criteria.filter((c) => isDirection(c.direction));
  if (!active.length) return list;
  return [...list].sort((a, b) => {
    for (const { field, direction } of active) {
      const x = a[field];
      const y = b[field];
      if (x !== y) return (x < y ? -1 : 1) * (direction === "asc" ? 1 : -1);
    }
    return 0;
  });
}

const positive = (value: unknown, fallback: number) => {
  const n = parseInt(String(value ?? ""), 10);
  return n > 0 ? n : fallback;
};

export function paginate<T>(list: T[], page: unknown, limit: unknown, defaultLimit: number) {
  const p = positive(page, 1);
  const size = positive(limit, defaultLimit);
  const start = (p - 1) * size;
  const items = list.slice(start, start + size);
  return {
    items,
    page: p,
    limit: size,
    total: list.length,
    totalPages: Math.ceil(list.length / size),
    hasNextPage: start + items.length < list.length,
    hasPrevPage: p > 1,
  };
}

export const hasTag = (p: Product, tags: string[]) => {
  const wanted = new Set(tags.map((t) => fold(t).trim()));
  return p.topicTags.some((t) => wanted.has(fold(t.tag).trim()));
};

/** Respuesta de las rutas que escribían en la base de datos retirada. */
export const managedInErp = (doctype: string) => (c: Context) => {
  const message = `Esto ahora se administra en ERPNext (${doctype}). Los cambios llegan a la tienda al sincronizar.`;
  return c.json({ success: false, message, error: message }, 410);
};
