/**
 * Lectura de ERPNext (Frappe). Es el ÚNICO archivo que habla con ERPNext y solo
 * lee: el frontend siempre pasa por esta API.
 *
 * ERP_ENDPOINT  https://sistema.llampukaq.com
 * ERP_KEY       "api_key:api_secret" (secreto)
 */
import { Bindings } from "../../types/types";
import {
  ErpBanner,
  ErpCatalog,
  ErpData,
  ErpItem,
  ErpItemAttribute,
  ErpItemFile,
  ErpItemGroup,
  ErpItemPrice,
} from "./types";

const TIMEOUT_MS = 20_000;
const ATTEMPTS = 3;

export class ErpError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "ErpError";
  }
}

export const empresa = (env: Bindings) => env.ERP_EMPRESA || "Jandrea";
export const erpOrigin = (env: Bindings) => (env.ERP_ENDPOINT || "").replace(/\/+$/, "");

type Filters = Record<string, unknown> | unknown[][];

/**
 * frappe.client.get_list sin paginar. Va por POST porque el filtro de precios
 * lleva cientos de códigos. Acepta campos de tablas hijas ("attributes.attribute"):
 * devuelve una fila por cada fila hija y evita una petición por producto.
 */
async function getList<T>(
  env: Bindings,
  doctype: string,
  fields: string[],
  filters: Filters,
  page: { limit_page_length: number; order_by?: string } = { limit_page_length: 0 }
): Promise<T[]> {
  if (!env.ERP_ENDPOINT || !env.ERP_KEY) throw new ErpError("Faltan ERP_ENDPOINT o ERP_KEY");
  const key = env.ERP_KEY.trim();
  let last = "";
  for (let attempt = 0; attempt < ATTEMPTS; attempt++) {
    if (attempt) await new Promise((r) => setTimeout(r, 500 * 2 ** attempt));
    let res: Response;
    try {
      res = await fetch(`${erpOrigin(env)}/api/method/frappe.client.get_list`, {
        method: "POST",
        headers: {
          Authorization: /^(token|basic|bearer)\s/i.test(key) ? key : `token ${key}`,
          "Content-Type": "application/json",
          Accept: "application/json",
        },
        body: JSON.stringify({ doctype, fields, filters, ...page }),
        signal: AbortSignal.timeout(TIMEOUT_MS),
      });
    } catch (err) {
      last = err instanceof Error ? err.message : String(err);
      continue;
    }
    if (res.ok) {
      const json = (await res.json()) as { message?: T[] };
      return json.message ?? [];
    }
    last = `HTTP ${res.status}`;
    await res.body?.cancel();
    // Permisos, filtros o campos mal puestos: reintentar no lo arregla.
    if (res.status < 500 && res.status !== 429) break;
  }
  throw new ErpError(`ERPNext no respondió bien al leer ${doctype}: ${last}`);
}

/**
 * Marca de la última modificación de lo que usa la tienda: cinco consultas de una
 * fila. Guardar un Item la cambia, también si solo cambian sus atributos. Un
 * borrado no deja marca: lo recoge la sincronización completa diaria.
 */
export async function erpStamp(env: Bindings): Promise<string> {
  const own = { custom_empresa: empresa(env) };
  const sources: [string, Filters][] = [
    ["Item", own], // sin filtrar por visible: ocultar un producto también cuenta
    ["Item Group", own],
    ["Web Banner", own],
    ["Web Catalog", own],
    ["Item Price", { price_list: env.ERP_PRICE_LIST || "B2C" }],
  ];
  const last = await Promise.all(
    sources.map(([doctype, filters]) =>
      getList<{ modified: string }>(env, doctype, ["modified"], filters, {
        limit_page_length: 1,
        order_by: "modified desc",
      })
    )
  );
  return last.map((rows) => rows[0]?.modified ?? "").join("|");
}

/** Todo lo que la tienda necesita de la empresa configurada. */
export async function readErp(env: Bindings): Promise<ErpData> {
  const company = empresa(env);
  // Solo lo publicado: un Item deshabilitado o sin "mostrar en ecommerce" no existe para la web.
  const visible = { custom_empresa: company, disabled: 0, custom_mostrar_ecommerce: 1 };

  const [items, files, attributes, groups, banners, catalogs] = await Promise.all([
    getList<ErpItem>(
      env,
      "Item",
      [
        "name", "item_name", "item_group", "variant_of", "has_variants", "description",
        "custom_ficha_ecommerce",
        "standard_rate", "custom_precio_base", "creation", "modified", "_user_tags",
        "image", "custom_imagen_2", "custom_imagen_3", "custom_imagen_4",
      ],
      visible
    ),
    getList<ErpItemFile>(
      env,
      "Item",
      [
        "name",
        "custom_archivos.archivo as archivo",
        "custom_archivos.tipo as tipo",
        "custom_archivos.mostrar as mostrar",
        "custom_archivos.idx as fila",
      ],
      visible
    ),
    getList<ErpItemAttribute>(
      env,
      "Item",
      [
        "name",
        "attributes.attribute as attribute",
        "attributes.attribute_value as value",
        "attributes.idx as fila",
      ],
      visible
    ),
    getList<ErpItemGroup>(
      env,
      "Item Group",
      ["name", "is_group", "image", "website_title", "description", "weightage"],
      { custom_empresa: company }
    ),
    getList<ErpBanner>(
      env,
      "Web Banner",
      [
        "name", "title", "enabled", "sort_order", "image", "mobile_image", "alt_text", "link_url",
        "open_in_new_tab", "publish_from", "publish_to", "creation", "modified",
      ],
      { custom_empresa: company }
    ),
    getList<ErpCatalog>(
      env,
      "Web Catalog",
      [
        "name", "title", "description", "enabled", "sort_order", "file", "cover_image", "icon",
        "publish_from", "publish_to", "creation", "modified",
      ],
      { custom_empresa: company }
    ),
  ]);

  // La lista de precios es común a todas las empresas: se piden solo estos códigos.
  const codes = items.filter((i) => !i.has_variants).map((i) => i.name);
  const prices = codes.length
    ? await getList<ErpItemPrice>(
        env,
        "Item Price",
        ["item_code", "price_list_rate", "customer", "valid_from", "valid_upto", "modified"],
        [
          ["price_list", "=", env.ERP_PRICE_LIST || "B2C"],
          ["item_code", "in", codes],
        ]
      )
    : [];

  return { items, files, attributes, prices, groups, banners, catalogs };
}
