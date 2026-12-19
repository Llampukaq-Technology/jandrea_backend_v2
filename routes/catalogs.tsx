import { Hono } from "hono";
import { Bindings } from "../types/types";
import { getCatalog, isLive } from "../src/erp/sync";

/**
 * Catálogos PDF. Se gestionan en ERPNext → Web Catalog (src/erp).
 *
 *   GET /catalogs             los publicados, en orden
 *   GET /catalogs/<slug>.pdf  el archivo. La web lo muestra en
 *                             jandrea.art/catalogos/<slug>.pdf (Pages Function)
 */
const catalogsRouter = new Hono<{ Bindings: Bindings }>();

catalogsRouter.get("/", async (c) => {
  const { catalogs } = await getCatalog(c.env);
  const now = new Date().toISOString();
  const site = (c.env.SITE_URL || "https://jandrea.art").replace(/\/+$/, "");
  return c.json({
    success: true,
    catalogs: catalogs
      .filter((x) => isLive(x, now))
      .map(({ id, title, description, slug, icon, coverImage, position }) => ({
        id, title, description, slug, icon, coverImage, position,
        url: `${site}/catalogos/${slug}.pdf`,
      })),
  });
});

catalogsRouter.get("/:file", async (c) => {
  const slug = /^([a-z0-9-]+)\.pdf$/.exec(c.req.param("file"))?.[1];
  const { catalogs } = await getCatalog(c.env);
  const now = new Date().toISOString();
  const entry = slug ? catalogs.find((x) => x.slug === slug && isLive(x, now)) : undefined;
  if (!entry) return c.json({ success: false, message: "Catálogo no encontrado" }, 404);

  const upstream = await fetch(entry.source).catch(() => null);
  if (!upstream?.ok || !upstream.body) {
    console.error("[catalogs] no se pudo descargar", entry.id, entry.source, upstream?.status);
    return c.json({ success: false, message: "Catálogo no disponible en este momento" }, 502);
  }
  const headers = new Headers({
    "Content-Type": "application/pdf",
    "Content-Disposition": `inline; filename="catalogo-${slug}-jandrea-art.pdf"`,
    "Cache-Control": "public, max-age=3600",
    "X-Content-Type-Options": "nosniff",
  });
  const length = upstream.headers.get("Content-Length");
  if (length) headers.set("Content-Length", length);
  return new Response(upstream.body, { headers });
});

export default catalogsRouter;
