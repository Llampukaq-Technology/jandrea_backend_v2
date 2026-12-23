import { Hono } from "hono";
import { Bindings } from "../types/types";
import { productRedirects } from "../src/erp/redirects";
import { getCatalog } from "../src/erp/sync";
import {
  hasTag,
  managedInErp,
  paginate,
  sortProducts,
  toCard,
  toCategoryItem,
  toFull,
} from "../src/erp/queries";
import { Product } from "../src/erp/types";

/**
 * Productos de la tienda. Salen de ERPNext (src/erp); crear, editar, cambiar
 * precios y eliminar se hace allá, en el doctype Item.
 */
const newRouterProducts = new Hono<{ Bindings: Bindings }>();

const readOnly = managedInErp("Item");
newRouterProducts.post("/create", readOnly);
newRouterProducts.patch("/:id/price", readOnly);
newRouterProducts.patch("/edit/:id", readOnly);
newRouterProducts.delete("/:id", readOnly);

/** Listados de tarjetas: ?page, ?limit, ?sortByUpdate y ?sortByCreated (asc | desc). */
const cardList = (
  query: (name: string) => string | undefined,
  products: Product[],
  defaultCreated?: "desc"
) => {
  const updated = query("sortByUpdate");
  const created = query("sortByCreated") ?? (updated ? undefined : defaultCreated);
  const sorted = sortProducts(products, [
    { field: "updatedAt", direction: updated },
    { field: "createdAt", direction: created },
  ]);
  const { items, hasNextPage } = paginate(sorted, query("page"), query("limit"), 5);
  return { productos: items.map(toCard), hasNextPage };
};

newRouterProducts.get("/recomendados", async (c) => {
  const { products } = await getCatalog(c.env);
  const list = products.filter((p) => hasTag(p, ["recomendado", "recommended"]));
  return c.json(cardList((q) => c.req.query(q), list));
});

newRouterProducts.get("/nuevos", async (c) => {
  const { products } = await getCatalog(c.env);
  const list = products.filter((p) => hasTag(p, ["nuevo", "new"]));
  return c.json(cardList((q) => c.req.query(q), list));
});

newRouterProducts.get("/recientes", async (c) => {
  const { products } = await getCatalog(c.env);
  return c.json(cardList((q) => c.req.query(q), products, "desc"));
});

newRouterProducts.post("/similares", async (c) => {
  const body = await c.req.json().catch(() => null);
  const producto = body?.producto || body;
  if (!producto?.id || !producto?.categoryId) {
    return c.json(
      { error: "Producto inválido o faltan campos requeridos (id, categoryId)" },
      400
    );
  }
  const limitOf = (name: string) => {
    const n = parseInt(c.req.query(name) || "4", 10);
    return n >= 0 ? n : 4;
  };
  const tags: string[] = Array.isArray(producto.topicTags)
    ? producto.topicTags.map((t: any) => t?.tag).filter((t: unknown) => typeof t === "string" && t)
    : [];

  const catalog = await getCatalog(c.env);
  const others = catalog.products.filter((p) => p.id !== producto.id);
  const sameCategory = others.filter((p) => p.categoryId === producto.categoryId);
  const sameTags = tags.length
    ? others.filter((p) => p.categoryId !== producto.categoryId && hasTag(p, tags))
    : [];

  const pick = (list: Product[], limit: number) => {
    const copy = [...list];
    for (let i = copy.length - 1; i > 0; i--) {
      const j = Math.floor(Math.random() * (i + 1));
      [copy[i], copy[j]] = [copy[j], copy[i]];
    }
    return copy.slice(0, limit).map(toCard);
  };
  return c.json({
    fromCategories: pick(sameCategory, limitOf("limitCategories")),
    fromTags: pick(sameTags, limitOf("limitTags")),
  });
});

newRouterProducts.get("/preview", async (c) => {
  const { products } = await getCatalog(c.env);
  const all = c.req.query("all") === "true";
  const { items, page, limit } = paginate(products, c.req.query("page"), c.req.query("limit"), 10);
  const list = all ? products : items;

  const productos = list.map((p) => ({
    id: p.id,
    title: p.title,
    ...(all ? { description: p.description, ...(p.ficha ? { ficha: p.ficha } : {}) } : {}),
    identificador: p.identificador,
    inStock: p.inStock,
    categoryId: p.categoryId,
    tipo: p.tipo,
    idealPara: p.idealPara,
    colores: p.colores,
    variants: (all ? p.variants : p.variants.slice(0, 1)).map((v) => ({
      ...(all
        ? {
            description: v.description,
            sizes_x: v.sizes_x,
            sizes_y: v.sizes_y,
            sizes_z: v.sizes_z,
            colors: v.colors,
          }
        : {}),
      price: v.price,
      priceWithoutOff: v.priceWithoutOff,
      images: (all ? v.images : v.images.slice(0, 1)).map(({ src }) => ({ src })),
    })),
  }));

  return c.json({
    page: all ? 1 : page,
    limit: all ? productos.length : limit,
    total: productos.length,
    productos,
  });
});

/** Direcciones antiguas de productos → la actual. Las publica el build del sitio. */
newRouterProducts.get("/redirects", async (c) =>
  c.json({ redirects: productRedirects(await getCatalog(c.env)) })
);

newRouterProducts.get("/:categoryId", async (c) => {
  const { byCategory } = await getCatalog(c.env);
  const { items, page, limit, total, totalPages } = paginate(
    byCategory.get(c.req.param("categoryId")) ?? [],
    c.req.query("page"),
    c.req.query("pageSize"),
    10
  );
  return c.json({
    productos: items.map((p) => ({
      ...toCategoryItem(p),
      topicTags: p.topicTags,
      variants: p.variants
        .slice(0, 1)
        .map((v) => ({ price: v.price, priceWithoutOff: v.priceWithoutOff, images: [] })),
    })),
    page,
    pageSize: limit,
    total,
    totalPages,
  });
});

/** Ficha por id o por código (item_code): /custom/:id y /custom/old/:id. */
for (const path of ["/custom/:id", "/custom/old/:id"]) {
  newRouterProducts.get(path, async (c) => {
    const { byId } = await getCatalog(c.env);
    const producto = byId.get(c.req.param("id") ?? "");
    const skip = Math.max(0, Number(c.req.query("variantSkip")) || 0);
    return c.json({ producto: producto ? toFull(producto, skip) : null });
  });
}

newRouterProducts.get("/all/names", async (c) => {
  const { products } = await getCatalog(c.env);
  return c.json({
    productos: products.map(({ id, title, topicTags }) => ({ id, title, topicTags })),
  });
});

newRouterProducts.get("/all/length", async (c) => {
  const { products } = await getCatalog(c.env);
  return c.json({ length: products.length });
});

export default newRouterProducts;
