import { Context, Hono } from "hono";
import { Bindings } from "../types/types";
import { getCatalog } from "../src/erp/sync";
import { managedInErp, paginate, sortProducts, toCategoryItem, withCutout } from "../src/erp/queries";
import { Product } from "../src/erp/types";

/**
 * Categorías = Item Group de la empresa en ERPNext. Los textos SEO, el orden y
 * la foto que no estén allá salen de src/erp/legacy/categorias.json.
 */
const newRouterCategories = new Hono<{ Bindings: Bindings }>();

const readOnly = managedInErp("Item Group");
newRouterCategories.post("/create", readOnly);
newRouterCategories.put("/update/:categoryId", readOnly);

newRouterCategories.get("/", async (c) => c.json((await getCatalog(c.env)).categories));

// La categoría por su id.
newRouterCategories.get("/producto/:id", async (c) => {
  const { categories } = await getCatalog(c.env);
  return c.json(categories.find((x) => x.id === c.req.param("id")) ?? null);
});
// La categoría por su código corto ("5a").
newRouterCategories.get("/producto/old/:id", async (c) => {
  const { categories } = await getCatalog(c.env);
  return c.json(categories.find((x) => x.categoryId === c.req.param("id")) ?? null);
});

// Fotos del producto más reciente.
newRouterCategories.get("/img/from/producto/:id", async (c) => {
  const { products } = await getCatalog(c.env);
  const [latest] = sortProducts(products, [{ field: "createdAt", direction: "desc" }]);
  return c.json(latest ? withCutout(latest.variants[0]).slice(0, 3) : []);
});

const sorted = (c: Context, list: Product[]) =>
  sortProducts(list, [
    { field: "price", direction: c.req.query("sortByPrice") },
    { field: "createdAt", direction: c.req.query("sortByDate") },
  ]);

const withoutVariants = ({ variants: _v, topicTags: _t, ...p }: Product) => p;

newRouterCategories.get("/products/by-category/:categoryId", async (c) => {
  const { byCategory } = await getCatalog(c.env);
  const list = sorted(c, byCategory.get(c.req.param("categoryId")) ?? []);
  if (c.req.query("all")) return c.json({ productos: list.map(withoutVariants), hasNextPage: false });
  const { items, hasNextPage } = paginate(list, c.req.query("page"), c.req.query("limit"), 5);
  return c.json({ productos: items.map(toCategoryItem), hasNextPage });
});

newRouterCategories.get("/products/by-category/:categoryId/all", async (c) => {
  const { byCategory } = await getCatalog(c.env);
  const list = sorted(c, byCategory.get(c.req.param("categoryId")) ?? []);
  return c.json({ productos: list.map(withoutVariants), hasNextPage: false });
});

newRouterCategories.get("/products/by-category-code/:categoryId", async (c) => {
  const { categories, byCategory } = await getCatalog(c.env);
  const categoria = categories.find((x) => x.categoryId === c.req.param("categoryId"));
  if (!categoria) return c.json({ error: "Categoría no encontrada" }, 404);
  const { items, hasNextPage } = paginate(
    sorted(c, byCategory.get(categoria.id) ?? []),
    c.req.query("page"),
    c.req.query("limit"),
    5
  );
  return c.json({
    productos: items.map((p) => ({
      title: p.title,
      price: p.price,
      description: p.description,
      identificador: p.identificador,
      variants: p.variants.slice(0, 1).map((v) => ({
        price: v.price,
        images: v.images.slice(0, 1).map(({ src }) => ({ src })),
      })),
    })),
    hasNextPage,
  });
});

export default newRouterCategories;
