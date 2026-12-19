import { Hono } from "hono";
import { Bindings } from "../types/types";
import { fold } from "../src/blog/markdown";
import { getCatalog } from "../src/erp/sync";
import { paginate, toCard } from "../src/erp/queries";

const searchRouter = new Hono<{ Bindings: Bindings }>();

// Productos cuyo título o descripción contiene cualquiera de los términos (sin tildes ni mayúsculas).
searchRouter.post("/", async (c) => {
  const body = await c.req.json().catch(() => null);
  const terms: string[] = (Array.isArray(body?.search) ? body.search : [])
    .filter((t: unknown): t is string => typeof t === "string")
    .map((t: string) => fold(t).trim())
    .filter(Boolean);
  if (!terms.length) {
    return c.json({ error: "Se requiere un array de términos en 'search'" }, 400);
  }
  const { products } = await getCatalog(c.env);
  const found = products.filter((p) => {
    const text = fold(`${p.title}\n${p.description}`);
    return terms.some((t) => text.includes(t));
  });
  const { items, total, page, limit, hasNextPage } = paginate(found, body.page, body.limit, 20);
  return c.json({ productos: items.map(toCard), total, page, limit, hasNextPage });
});

export default searchRouter;
