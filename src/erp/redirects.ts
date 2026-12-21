/**
 * Redirecciones de productos. La dirección sale del título: al cambiarlo en
 * ERPNext, /producto/<slug> cambia y la anterior (la que Google y los clientes
 * ya tienen) quedaría en 404. Cada sincronización anota las que desaparecen y
 * el build del sitio las publica como 301 (jandrea/scripts/generate-redirects.js).
 */
import type { Catalog } from "./sync";
import { legacySlugs } from "./legacy";
import { formatWords } from "../blog/markdown";
import { OldSlugs, Product, Snapshot } from "./types";

/** Suma a las ya anotadas las direcciones que cambian entre dos sincronizaciones. */
export function trackOldSlugs(previous: Snapshot | null, products: Product[]): OldSlugs {
  const current = new Map(products.map((p) => [p.id, formatWords(p.title)]));
  const out: OldSlugs = { ...previous?.oldSlugs };
  for (const p of previous?.products ?? []) {
    const slug = formatWords(p.title);
    if (slug && current.get(p.id) !== slug) out[slug] = { id: p.id, categoryId: p.categoryId };
  }
  return out;
}

/**
 * Se resuelven al pedirlas: si el producto se vuelve a renombrar, la dirección
 * vieja va directo a la última. Sin producto, va a su categoría. Si otro
 * producto usa hoy esa dirección, no se redirige.
 */
export function productRedirects(catalog: Catalog): { from: string; to: string }[] {
  const live = new Set(catalog.products.map((p) => formatWords(p.title)));
  const categories = new Map(catalog.categories.map((c) => [c.id, formatWords(c.title)]));
  return Object.entries({ ...legacySlugs, ...catalog.oldSlugs }).flatMap(([slug, { id, categoryId }]) => {
    if (live.has(slug)) return [];
    const product = catalog.byId.get(id);
    const category = categories.get(categoryId);
    const to = product ? `/producto/${formatWords(product.title)}` : category ? `/categoria/${category}` : null;
    return to ? [{ from: `/producto/${slug}`, to }] : [];
  });
}
