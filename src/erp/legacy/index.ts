/**
 * Datos congelados de la base anterior que ERPNext no guarda (19-dic-2026).
 *
 * productos.json: [item_code, id, createdAt, updatedAt] de los productos que ya
 *   existían, en el orden de la tienda. Los carritos guardados en el navegador,
 *   los favoritos y los pedidos usan ese `id`, así que se conserva. Los productos
 *   nuevos no van aquí: su id es el item_code.
 * categorias.json: código, orden, foto y textos SEO de cada categoría, por título.
 */
import products from "./productos.json";
import categories from "./categorias.json";
import type { OldSlugs } from "../types";

export interface LegacyProduct {
  id: string;
  createdAt: string;
  updatedAt: string;
  order: number;
}

/** ERPNext no distingue mayúsculas en los códigos, pero sí los devuelve tal cual. */
export const legacyProducts = new Map<string, LegacyProduct>(
  (products as string[][]).map(([code, id, createdAt, updatedAt], order) => [
    code,
    { id, createdAt, updatedAt, order },
  ])
);

export const legacyCategories = categories;

/**
 * Direcciones /producto/<slug> que dejaron de existir antes de que la
 * sincronización llevara la cuenta (20-dic-2026). Las demás se anotan solas.
 */
export const legacySlugs: OldSlugs = {
  nombres: { id: "nmre1", categoryId: "cme28frn40008q60mtudos7jg" },
  "letrero-de-nombre-personalizado-para-puerta-infantil": { id: "nmre1", categoryId: "cme28frn40008q60mtudos7jg" },
  "cajas-de-navidenas": { id: "cna001", categoryId: "cme28fs07000dq60m3sijvpy2" },
  "souvenir-de-quinceanera": { id: "sou001", categoryId: "cme28fr9c0003q60mucebslg9" },
  "creacion-de-ceramicas-personalizadas": { id: "", categoryId: "cme28fs5l000fq60mds49lkmr" },
};

/**
 * Los productos se cargaron en ERPNext el 19-dic-2026 hasta las 11:42 (Quito).
 * Un `modified` anterior a este corte es la carga, no un cambio del producto.
 */
export const IMPORT_CUTOFF = "2026-12-19T17:00:00.000Z";
